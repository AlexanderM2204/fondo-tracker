// Solana: balances (SOL, SPL Token and Token-2022) and history parsed from each transaction's balance changes.
import { rpc, getJSON, warn, log, historyTimeLeft, outOfTime } from './http.mjs';
import { reg, groupOf, PX, jupiterPrices } from './tokens.mjs';

const RPC = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
export const solKey = (mint) => 'Solana|' + mint;
// Transactions read even when the time for history is over: without the newest ones the balances do not add up and the page
// is held (29/12: the public RPC took 11 s per request, and two new transactions were left unread run after run).
const TX_ALWAYS = 20;
const TX_PER_RUN = parseInt(process.env.SOL_TX_PER_RUN || '250', 10);

export async function jupiterMeta(mints, cache) {
  for (const m of mints) {
    if (cache[m] && cache[m].at > Date.now() - 7 * 864e5) continue;
    try {
      const r = await getJSON(`https://lite-api.jup.ag/tokens/v2/search?query=${m}`);
      const t = (r || []).find((x) => x.id === m);
      cache[m] = t ? { sym: t.symbol, name: t.name, dec: t.decimals, logo: t.icon, tags: t.tags || [], verified: !!t.isVerified, web: t.website, x: t.twitter, at: Date.now() } : { sym: m.slice(0, 4) + '…', name: 'Token desconocido', tags: [], verified: false, at: Date.now() };
    } catch (e) { cache[m] ||= { sym: m.slice(0, 4) + '…', name: 'Token desconocido', tags: [], verified: false }; }
  }
}
function regMint(m, meta) {
  return reg(solKey(m), { native: m === SOL_MINT || undefined, net: 'Solana', mint: m, sym: meta?.sym || m.slice(0, 4) + '…', name: meta?.name || 'Token', group: groupOf(meta?.sym || m), logo: meta?.logo, jupTags: meta?.tags, verified: meta?.verified, web: meta?.web, xUrl: meta?.x, gtNet: 'solana' });
}

// Solana adds transaction versions over time (v1 arrived in late 2026). Ask for the newest we know and,
// if the RPC reports an even newer one, retry with that version instead of dropping the transaction.
let MAX_TX_VERSION = 1;
async function getTx(sig) {
  for (let i = 0; i < 3; i++) {
    try { return await rpc(RPC, 'getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: 'confirmed' }]); }
    catch (e) { const v = /Transaction version \((\d+)\)/.exec(e.message); if (v && +v[1] > MAX_TX_VERSION) { MAX_TX_VERSION = +v[1]; continue; } throw e; }
  }
}

// Jupiter limit orders (and DCA): placing one moves the tokens to a vault that Jupiter keeps for this wallet alone, always
// the same one, and cancelling brings them back in a transaction signed by both. They are still the fund's: the vault is read
// as one more account of the wallet, so placing or cancelling is not a move, what is inside counts, and a fill is a sale.
// (29/12: an order was read as a withdrawal and its return as tokens from nowhere.) The vault is known from the first
// return on: tokens this wallet had sent there, coming back with both signatures. Nobody else signs like that.
// `own`: the fund's addresses, never taken for a vault (they would be counted twice).
export async function solanaWallet(w, S, metaCache, own = new Set()) {
  const out = { holdings: [], events: [], hidden: [] };
  const bal = {}, tokenAccounts = [];
  S.vaults ||= {};
  const isOurs = (a) => a === w.address || !!S.vaults[a];
  try { bal[SOL_MINT] = (await rpc(RPC, 'getBalance', [w.address]))?.value / 1e9; } catch (e) { warn('Solana saldo SOL: ' + e.message); }
  const readTokens = async (owner) => { for (const p of PROGRAMS) {
    try {
      const r = await rpc(RPC, 'getTokenAccountsByOwner', [owner, { programId: p }, { encoding: 'jsonParsed' }]);
      for (const a of r?.value || []) { tokenAccounts.push(a.pubkey); const i = a.account.data.parsed.info; const q = parseFloat(i.tokenAmount.uiAmountString || '0'); if (q > 0) bal[i.mint] = (bal[i.mint] || 0) + q; }
    } catch (e) { warn('Solana tokens: ' + e.message); }
  } };
  await readTokens(w.address);
  for (const v of Object.keys(S.vaults)) await readTokens(v);
  metaCache[SOL_MINT] ||= { sym: 'SOL', name: 'Solana', dec: 9, tags: ['verified'], verified: true };
  const setHoldings = async () => {
    out.holdings = [];
    const mints = Object.keys(bal);
    const prices = await jupiterPrices(mints);
    await jupiterMeta(mints.filter((m) => prices[m]), metaCache);
    for (const m of mints) {
      const t = regMint(m, metaCache[m]);
      const p = prices[m];
      // spam filter: Jupiter price and (verified token or >= 5.000 USD liquidity)
      if (p && (metaCache[m]?.verified || (p.liq ?? 0) >= 5000)) PX[t.key] = { px: p.px, ch: p.ch, src: 'jupiter', liq: p.liq };
      out.holdings.push({ key: t.key, wallet: w.id, net: 'Solana', qty: bal[m] });
    }
  };
  await setHoldings();

  // ---- history (incremental). Deposits that go straight to a token account do not list the wallet itself,
  // so signatures are read for the wallet AND every token account it owns or owned. Discovery is cheap
  // (1.000 signatures per call); parsing is one call per transaction, so it runs in batches: each run parses at
  // most SOL_TX_PER_RUN pending transactions and saves the rest for the next run.
  S.sigs ||= {}; S.pending ||= []; S.accounts ||= {};
  S.accounts[w.address] ||= {};
  for (const a of [...tokenAccounts, ...Object.keys(S.vaults)]) S.accounts[a] ||= {};
  const pendingSet = new Set(S.pending);
  const add = (sig) => { if (!S.sigs[sig] && !pendingSet.has(sig)) { pendingSet.add(sig); S.pending.push(sig); } };
  // transactions given up as unreadable (e.g. a new transaction version the collector did not ask for yet) are retried once per fix
  // once: re-read the transactions of the last days to learn which ones were signed by the fund and the program
  // they called (protocol positions, 11/12)
  if (!S.protoRound) {
    for (const [sig, g] of Object.entries(S.sigs)) if (g.t > Date.parse('2026-12-05T00:00:00Z')) { delete S.sigs[sig]; if (!pendingSet.has(sig)) { pendingSet.add(sig); S.pending.unshift(sig); } }
    S.protoRound = 1;
  }
  if ((S.retryRound || 0) < 1) {
    for (const [sig, g] of Object.entries(S.sigs)) if (g.unreadable) { delete S.sigs[sig]; if (S.tries) delete S.tries[sig]; if (!pendingSet.has(sig)) { pendingSet.add(sig); S.pending.unshift(sig); } }
    S.retryRound = 1;
  }
  // tokens that came back from where they had been sent, read before 29/12 without looking at who signed: read again once
  const sentTo = (g) => g.cp && g.ins.length === 1 && !g.outs.length && Object.values(S.sigs).some((o) => o.cp === g.cp && o.t <= g.t && o.outs.some(([m]) => m === g.ins[0][0]));
  const again = (sig) => { delete S.sigs[sig]; if (!pendingSet.has(sig)) { pendingSet.add(sig); S.pending.unshift(sig); } };
  for (const [sig, g] of Object.entries(S.sigs)) if (g.back === undefined && sentTo(g)) again(sig);
  let failed = false; // some signatures could not be asked for: there may be transactions nobody knows about yet
  const readSigs = async ([acct, st], reread) => {
    try {
      // newer than what we already know
      let before, newest = null;
      for (let page = 0; page < 10; page++) {
        const r = await rpc(RPC, 'getSignaturesForAddress', [acct, { limit: 1000, ...(before ? { before } : {}), ...(st.head ? { until: st.head } : {}) }]);
        if (!r?.length) { if (!st.head) st.done = true; break; }
        newest ||= r[0].signature;
        for (const x of r) if (!x.err) { if (reread && S.sigs[x.signature]) again(x.signature); else add(x.signature); }
        before = r[r.length - 1].signature;
        if (!st.head) st.oldest = before;
        if (r.length < 1000) { if (!st.head) st.done = true; break; }
      }
      if (newest) st.head = newest;
      // older history not reached yet (only for accounts with very long histories)
      while (!st.done && st.oldest && S.pending.length < 2 * TX_PER_RUN && historyTimeLeft()) {
        const r = await rpc(RPC, 'getSignaturesForAddress', [acct, { limit: 1000, before: st.oldest }]);
        for (const x of r || []) if (!x.err) add(x.signature);
        if (!r?.length || r.length < 1000) st.done = true; else st.oldest = r[r.length - 1].signature;
      }
    } catch (e) { failed = true; warn('Solana firmas: ' + e.message); }
  };
  let parsed = 0;
  const seen = new Set();
  const parsePending = async () => { const later = new Set(); while (parsed < TX_PER_RUN && (historyTimeLeft() || (parsed < TX_ALWAYS && !outOfTime(60e3)))) {
    const sig = S.pending.find((x) => !later.has(x)); if (!sig) break;
    const drop = () => S.pending.splice(S.pending.indexOf(sig), 1);
    try {
      const tx = await getTx(sig);
      parsed++;
      // the server does not have it yet (it is seconds old, or another node answered): asked again later, up to 6 times
      if (!tx && ((S.tries ||= {})[sig] = (S.tries[sig] || 0) + 1) < 6) { later.add(sig); continue; }
      drop();
      if (!tx) { S.sigs[sig] = { t: 0, ins: [], outs: [], fee: 0, unreadable: true }; warn('Solana: no se pudo leer una transacción (el servidor no la tiene)'); continue; }
      if (tx.meta?.err) { S.sigs[sig] = { t: (tx.blockTime || 0) * 1000, ins: [], outs: [], fee: 0 }; continue; }
      const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey || k);
      const deltas = {}, others = {}; let order = false;
      for (const [list, sign] of [[tx.meta.postTokenBalances, 1], [tx.meta.preTokenBalances, -1]]) {
        for (const b of list || []) {
          const q = sign * parseFloat(b.uiTokenAmount.uiAmountString || '0');
          if (isOurs(b.owner)) { if (b.owner !== w.address) order = true; deltas[b.mint] = (deltas[b.mint] || 0) + q; const acct = keys[b.accountIndex]; if (acct && !S.accounts[acct]) S.accounts[acct] = {}; }
          else { const k = b.mint + '|' + b.owner; others[k] = (others[k] || 0) + q; }
        }
      }
      const idx = keys.indexOf(w.address);
      let fee = 0, cpSol = null;
      if (idx >= 0) {
        let d = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) / 1e9;
        if (idx === 0) { fee = tx.meta.fee / 1e9; d += fee; }
        if (order && Math.abs(d + (deltas[SOL_MINT] || 0)) < 0.01) { fee -= d + (deltas[SOL_MINT] || 0); delete deltas[SOL_MINT]; } // what opening the vault's account cost
        else if (Math.abs(d) > 0.003) {
          deltas[SOL_MINT] = (deltas[SOL_MINT] || 0) + d;
          let best = 0; keys.forEach((k, i) => { if (i === idx) return; const dd = (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / 1e9; if (Math.sign(dd) === -Math.sign(d) && Math.abs(dd) > best) { best = Math.abs(dd); cpSol = k; } });
        }
      }
      const ins = [], outs = []; let cp = cpSol;
      for (const [m, d] of Object.entries(deltas)) {
        if (Math.abs(d) < 1e-9) continue;
        (d > 0 ? ins : outs).push([m, Math.abs(d)]); seen.add(m);
        for (const [k, q] of Object.entries(others)) if (k.startsWith(m + '|') && Math.sign(q) === -Math.sign(d) && Math.abs(Math.abs(q) - Math.abs(d)) / Math.abs(d) < 0.05) cp = k.split('|')[1];
      }
      // signed by the fund and calling a program other than the basic ones: a deposit into / return from a protocol
      // (a position, a bet, a vault) when no bridge explains it (decided in collect.mjs)
      const BASIC = /^(11111111111111111111111111111111|TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA|TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb|ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL|ComputeBudget111111111111111111111111111111|MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr|Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo)$/;
      const prog = keys[0] === w.address ? (tx.transaction.message.instructions || []).map((i) => i.programId || keys[i.programIdIndex]).find((x) => x && !BASIC.test(x)) || null : null;
      const signed = (a) => tx.transaction.message.accountKeys.some((k) => k.signer && k.pubkey === a);
      const back = ins.length === 1 && !outs.length && cp && !own.has(cp) && signed(cp) && signed(w.address) ? cp : null;
      S.sigs[sig] = { t: (tx.blockTime || 0) * 1000, ins, outs, fee, cp, prog, back, ...(order ? { order } : {}) };
    } catch (e) {
      if (/429|rate|too many/i.test(e.message)) { warn('Solana: límite de uso del RPC; el resto se procesa en la próxima corrida'); break; }
      // no answer (cut, timeout, server down) says nothing about the transaction: it stays pending
      if (!e.rpcError) { warn('Solana: el servidor no contesta; las transacciones que faltan se leen en la próxima corrida'); break; }
      // move the failing one to the back; after 3 failed attempts give up on it (pruned or unreadable on the public RPC)
      S.tries ||= {}; S.tries[sig] = (S.tries[sig] || 0) + 1;
      drop();
      if (S.tries[sig] < 3) S.pending.push(sig); else { S.sigs[sig] = { t: 0, ins: [], outs: [], fee: 0, unreadable: true }; warn(`Solana: no se pudo leer una transacción (${e.message.slice(0, 80)})`); }
      parsed++;
    }
  } };
  // the wallet first, which is in almost every transaction, then its token accounts, 4 at a time (one by one, a slow RPC
  // took the whole run)
  const [main, ...rest] = Object.entries(S.accounts);
  await readSigs(main); await parsePending();
  await Promise.all(Array.from({ length: 4 }, async () => { while (rest.length) await readSigs(rest.shift()); }));
  await parsePending();
  for (const v of new Set(Object.values(S.sigs).filter((g) => g.back && !S.vaults[g.back] && sentTo(g)).map((g) => g.back))) {
    // what was in the vault until now was missing from the balances: those readings of the NAV are wrong
    const g = Object.values(S.sigs).filter((x) => x.cp === v), left = {};
    for (const x of g) { for (const [m, q] of x.outs) left[m] = (left[m] || 0) + q; for (const [m, q] of x.ins) left[m] = (left[m] || 0) - q; }
    out.hidden.push([Math.min(...g.map((x) => x.t)), Object.values(left).some((q) => q > 1e-6) ? Date.now() : Math.max(...g.map((x) => x.t))]);
    S.vaults[v] = 1; log('Solana: se reconoció la cuenta de órdenes limit de Jupiter de la wallet');
    for (const [sig, x] of Object.entries(S.sigs)) if (x.cp === v) again(sig);
    await readTokens(v); await setHoldings();
    await readSigs([v, (S.accounts[v] = {})], true); await parsePending();
  }
  out.unread = failed || S.pending.length > 0;
  log(`Solana ${w.id}: ${parsed} transacciones procesadas, ${S.pending.length} pendientes, ${Object.keys(S.accounts).length} cuentas`);
  if (S.pending.length) warn(`Solana: ${S.pending.length} transacciones antiguas pendientes; se completan en las próximas corridas`);
  await jupiterMeta([...seen], metaCache);
  for (const [sig, g] of Object.entries(S.sigs)) {
    if (!g.t) continue;
    const ins = g.ins.map(([m, a]) => [regMint(m, metaCache[m]).key, a]), outs = g.outs.map(([m, a]) => [regMint(m, metaCache[m]).key, a]);
    if (!ins.length && !outs.length) {
      if (g.order && g.fee) out.events.push({ t: g.t, net: 'Solana', wallet: w.id, type: 'fee', ins, outs, tx: sig, cp: null, feeNative: g.fee, feeKey: solKey(SOL_MINT), label: 'Comisión de red' });
      continue;
    }
    // unsolicited airdrops of unverified tokens are spam
    if (!outs.length && g.ins.every(([m]) => m !== SOL_MINT && !metaCache[m]?.verified)) continue;
    const type = ins.length && outs.length ? 'swap' : ins.length ? 'in' : 'out';
    out.events.push({ t: g.t, net: 'Solana', wallet: w.id, type, ins, outs, tx: sig, cp: g.cp, protocol: type !== 'swap' ? g.prog || null : null, feeNative: g.fee, feeKey: solKey(SOL_MINT), label: type === 'swap' ? 'Swap' : type === 'in' ? 'Recibido' : 'Enviado' });
  }
  return out;
}
