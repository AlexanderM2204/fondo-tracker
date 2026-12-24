// EVM networks. Balances: native via RPC + ERC-20 via Multicall3 over a token universe (CoinGecko token list,
// tokens seen in the wallet's transfers, curated extras). History: Blockscout when reachable, otherwise
// Transfer logs scanned incrementally by RPC, plus a native-balance "walk" on archive RPCs (finds the wallet's own
// transactions by nonce and native inflows by balance changes, which logs cannot see).
import { rpc, getJSON, warn, log, sleep, historyTimeLeft } from './http.mjs';
import { reg, groupOf, PX, dexscreener, geckoterminalPrices, hlPerpPx, hlSpotPx } from './tokens.mjs';

export const CHAINS = [
  { net: 'Ethereum', id: 1, native: 'ETH', rpc: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'], bs: 'https://eth.blockscout.com', archive: ['https://eth.drpc.org', 'https://mainnet.gateway.tenderly.co'], cg: 'ethereum', ds: 'ethereum', gt: 'eth', expl: 'https://etherscan.io' },
  { net: 'Base', id: 8453, native: 'ETH', rpc: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'], bs: 'https://base.blockscout.com', archive: ['https://mainnet.base.org', 'https://base.gateway.tenderly.co', 'https://base-rpc.publicnode.com'], cg: 'base', ds: 'base', gt: 'base', expl: 'https://basescan.org' },
  { net: 'Arbitrum', id: 42161, native: 'ETH', rpc: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'], bs: 'https://arbitrum.blockscout.com', logs: { url: 'https://arb1.arbitrum.io/rpc', span: 30000 }, archive: ['https://arbitrum.gateway.tenderly.co', 'https://arbitrum-one.public.blastapi.io'], cg: 'arbitrum-one', ds: 'arbitrum', gt: 'arbitrum', expl: 'https://arbiscan.io' },
  { net: 'BSC', id: 56, native: 'BNB', rpc: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'], archive: ['https://bsc-mainnet.public.blastapi.io'], cg: 'binance-smart-chain', ds: 'bsc', gt: 'bsc', expl: 'https://bscscan.com' },
  { net: 'Robinhood Chain', id: 4663, native: 'ETH', rpc: ['https://rpc.mainnet.chain.robinhood.com'], balRpc: ['https://robinhood-rpc.publicnode.com', 'https://robinhood.drpc.org'], bs: 'https://robinhoodchain.blockscout.com', logs: { url: 'https://rpc.mainnet.chain.robinhood.com', span: 30000, maxCalls: 240 }, archive: ['https://robinhood.drpc.org'], cg: 'robinhood', ds: 'robinhood', gt: 'robinhood', expl: 'https://robinhoodchain.blockscout.com' },
  { net: 'HyperEVM', id: 999, native: 'HYPE', rpc: ['https://rpc.hyperliquid.xyz/evm', 'https://hyperliquid-rpc.publicnode.com'], logs: { url: 'https://hyperliquid-rpc.publicnode.com', span: 50000 }, archive: ['https://hyperliquid-rpc.publicnode.com', 'https://hyperliquid.drpc.org'], cg: 'hyperevm', ds: 'hyperevm', gt: 'hyperevm', expl: 'https://hyperevmscan.io',
    extra: ['0x5555555555555555555555555555555555555555', '0xb88339cb7199b77e23db6e890353e22632ba630f', '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', '0xfd739d4e423301ce9385c1fb8850539d657c296d'] },
  { net: 'Elysium', id: 99901, native: 'HYPE', rpc: ['https://rpc.elysium.kinetiq.xyz'], balRpc: ['https://elysium-rpc.publicnode.com', 'https://elysium.drpc.org'], logs: { url: 'https://rpc.elysium.kinetiq.xyz', span: 5000000 }, archive: ['https://rpc.elysium.kinetiq.xyz', 'https://elysium.drpc.org'], ds: 'elysium', gt: 'elysium', expl: 'https://elysium.kinetiq.xyz' },
];
// Current balances can also come from other public endpoints of the same network (they serve the latest state but
// not long history): when the network's own RPC is saturated (13/12: Robinhood answered "too many requests" for
// 30 minutes and the page was held), the balance reads move to the next one.
const balEnds = (c) => [...c.rpc, ...(c.balRpc || [])];
export const EXPLORERS = Object.fromEntries(CHAINS.map((c) => [c.net, c.expl]));

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11';
const pad = (a) => '0x' + a.toLowerCase().slice(2).padStart(64, '0');
const hex = (n) => '0x' + n.toString(16);
const h64 = (n) => n.toString(16).padStart(64, '0');
const big = (h) => BigInt(h && h !== '0x' ? h : '0x0');
const nativeKey = (c) => `${c.net}|native`;
// One id per transfer whatever the source: Blockscout gives the log index in decimal ("364"), the RPC in hex ("0x16c").
// With two formats the same transfer was stored twice when Ethereum switched source (18/12: WQBT sold for 1.546,80
// USDC read as 3.093,60, and the balance check then invented a 1.546,80 USDC "withdrawal" to make up for it).
const lid = (tx, idx) => `${String(tx).toLowerCase()}|${Number(idx)}`;

function encAggregate3(calls) {
  const n = calls.length; let head = '', off = n * 32;
  const parts = calls.map(([to, data]) => {
    const d = data.slice(2), len = d.length / 2;
    return '0'.repeat(24) + to.slice(2).toLowerCase() + h64(1) + h64(96) + h64(len) + d.padEnd(Math.ceil(len / 32) * 64, '0');
  });
  for (const p of parts) { head += h64(off); off += p.length / 2; }
  return '0x82ad56cb' + h64(32) + h64(n) + head + parts.join('');
}
function decAggregate3(hexStr) {
  const d = hexStr.slice(2), w = (i) => d.slice(i * 64, i * 64 + 64), n = parseInt(w(1), 16), out = [];
  for (let i = 0; i < n; i++) {
    const o = parseInt(w(2 + i), 16) / 32 + 2, ok = parseInt(w(o), 16) === 1, bo = parseInt(w(o + 1), 16) / 32 + o, len = parseInt(w(bo), 16);
    out.push(ok && len >= 32 ? BigInt('0x' + w(bo + 1)) : null);
  }
  return out;
}
const decStr = (h) => {
  if (!h || h === '0x') return null;
  const d = h.slice(2);
  if (d.length === 64) return Buffer.from(d, 'hex').toString().replace(/\0/g, '').trim() || null;
  const len = parseInt(d.slice(64, 128), 16); return Buffer.from(d.slice(128, 128 + len * 2), 'hex').toString().replace(/\0/g, '').trim() || null;
};

async function tokenInfo(c, addr, S) {
  const cache = (S.tok ||= {});
  if (cache[addr]) return cache[addr];
  const call = (data) => rpc(balEnds(c), 'eth_call', [{ to: addr, data }, 'latest']).catch(() => null);
  const [s, n, d] = [await call('0x95d89b41'), await call('0x06fdde03'), await call('0x313ce567')];
  return (cache[addr] = { sym: decStr(s) || '?', name: decStr(n) || decStr(s) || '?', dec: d ? Number(big(d)) : 18 });
}

const blockTs = {};
async function tsOf(url, b) {
  const k = url + b; if (blockTs[k]) return blockTs[k];
  const blk = await rpc(url, 'eth_getBlockByNumber', [hex(b), false]);
  return (blockTs[k] = parseInt(blk.timestamp, 16) * 1000);
}
async function blockAt(url, tMs, head) {
  let lo = 1, hi = head;
  if ((await tsOf(url, hi)) < tMs) return hi;
  while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if ((await tsOf(url, m)) < tMs) lo = m; else hi = m; }
  return hi;
}

const cgLists = {};
async function coingeckoList(c) {
  if (!c.cg) return [];
  if (cgLists[c.cg]) return cgLists[c.cg];
  try {
    const j = await getJSON(`https://tokens.coingecko.com/${c.cg}/all.json`);
    return (cgLists[c.cg] = (j.tokens || []).filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t.address)).map((t) => ({ addr: t.address.toLowerCase(), sym: t.symbol, name: t.name, dec: t.decimals, logo: t.logoURI })));
  } catch (e) { warn(`${c.net}: lista de tokens de CoinGecko no disponible (${e.message})`); return (cgLists[c.cg] = []); }
}

const bsOk = {};
async function blockscoutUsable(c) {
  if (!c.bs) return false;
  if (bsOk[c.net] != null) return bsOk[c.net];
  try { await getJSON(`${c.bs}/api/v2/stats`, {}, 1); bsOk[c.net] = true; } catch { bsOk[c.net] = false; }
  return bsOk[c.net];
}

// ------------------------------------------------------------------ balances
export async function evmBalances(c, wallets, S, nativePxFn) {
  const rows = [];
  const list = await coingeckoList(c);
  const known = new Map(list.map((t) => [t.addr, t]));
  const universe = new Set([...list.map((t) => t.addr), ...(c.extra || []), ...Object.keys(S.tok || {})]);
  const addrs = [...universe];
  const nk = reg(nativeKey(c), { net: c.net, sym: c.native, name: c.native === 'ETH' ? 'Ether' : c.native === 'HYPE' ? 'Hyperliquid' : c.native, group: groupOf(c.native), native: true, dec: 18 });
  if (!PX[nk.key]) { const p = nativePxFn(c.native); if (p) PX[nk.key] = p; }
  // Multicall3 reads every token balance in one call. If the RPC fails to answer whether it exists, the token
  // balances of this network are unknown: reported as a failed read ("<net> tokens: …"), so the run is held,
  // never published with those tokens missing from the NAV.
  let code = null;
  try { code = await rpc(balEnds(c), 'eth_getCode', [MULTICALL, 'latest']); } catch (e) { warn(`${c.net} tokens: no se pudo consultar Multicall3 (${e.message})`); }
  const held = {}; // token addresses with a balance, per wallet (followed by the token walk in the next history read)
  for (const w of wallets) {
    try {
      const wei = big(await rpc(balEnds(c), 'eth_getBalance', [w.address, 'latest']));
      if (wei > 0n) rows.push({ key: nk.key, wallet: w.id, net: c.net, qty: Number(wei) / 1e18 });
    } catch (e) { warn(`${c.net} saldo nativo: ${e.message}`); }
    if (code == null) continue; // already reported above
    if (code === '0x') { warn(`${c.net} tokens: sin Multicall3, no se leen los tokens`); continue; }
    const data = '0x70a08231' + h64(0).slice(0, 24) + w.address.slice(2).toLowerCase();
    for (let i = 0; i < addrs.length; i += 350) {
      const batch = addrs.slice(i, i + 350);
      try {
        const res = decAggregate3(await rpc(balEnds(c), 'eth_call', [{ to: MULTICALL, data: encAggregate3(batch.map((a) => [a, data])) }, 'latest']));
        for (let k = 0; k < batch.length; k++) {
          const v = res[k]; if (!v || v === 0n) continue;
          const addr = batch[k];
          const meta = known.get(addr) || S.tok?.[addr] || await tokenInfo(c, addr, S);
          const t = reg(`${c.net}|${addr}`, { net: c.net, addr, sym: meta.sym, name: meta.name, dec: meta.dec, group: groupOf(meta.sym), logoList: meta.logo, gtNet: c.gt, listed: known.has(addr) });
          rows.push({ key: t.key, wallet: w.id, net: c.net, qty: Number(v) / 10 ** (meta.dec ?? 18), raw: v.toString() });
          (held[w.id] ||= []).push(addr);
        }
      } catch (e) { warn(`${c.net} tokens: ${e.message}`); }
    }
  }
  if (code) S.held = held; // only when the token balances were actually read
  await priceKeys(c, rows.map((r) => r.key).filter((k) => !k.endsWith('|native')));
  return rows;
}

// Prices for EVM token keys: DexScreener (liquidity >= 5000) then GeckoTerminal; wrapped natives use the native price.
export async function priceKeys(c, keys) {
  const need = [...new Set(keys)].filter((k) => !PX[k]);
  if (!need.length) return;
  const addrs = need.map((k) => k.split('|')[1]);
  const ds = c.ds ? await dexscreener(c.ds, addrs) : {};
  const gtNeed = addrs.filter((a) => !ds[a] || ds[a].liq < 5000);
  const gt = c.gt && gtNeed.length ? await geckoterminalPrices(c.gt, gtNeed) : {};
  for (const k of need) {
    const a = k.split('|')[1], t = reg(k, {});
    const d = ds[a], g = gt[a];
    if (d && d.liq >= 5000) { PX[k] = { px: d.px, ch: d.ch, src: 'dexscreener', liq: d.liq }; reg(k, { pool: d.pair, chartUrl: d.url, dsInfo: d.info, gtNet: c.gt }); }
    else if (g && g.liq >= 5000) PX[k] = { px: g.px, ch: g.ch, src: 'geckoterminal', liq: g.liq };
    else if (['HYPE', 'ETH', 'BNB'].includes(t.group) && t.listed) { const p = hlPerpPx(t.group); if (p) PX[k] = { ...p, src: 'hyperliquid' }; }
    if (PX[k] && t.group && ['USDC', 'USDT', 'USDG', 'DAI', 'USDE', 'USDH', 'PYUSD', 'USD1', 'RLUSD', 'FDUSD', 'USDS'].includes(t.group)) reg(k, { stableOk: Math.abs(PX[k].px - 1) < 0.03 });
  }
}

// The archive node used by this run: the first of the network's list that answers an old balance. 2026-12-23: the only
// one of Arbitrum (Tenderly) answered 429 to everything for hours, so its native movements were not read. One node is
// chosen for the whole walk (not one per call: each call would first wait on the node that is down). Only nodes checked
// to serve old state belong in the list: rpc.hyperliquid.xyz answers an old block with the current balance.
async function pickArchive(c, head) {
  for (const url of c.archive.length > 1 ? c.archive : []) {
    try { await rpc(url, 'eth_getBalance', [MULTICALL, hex(Math.floor(head * 0.95))], 1); return url; } catch { /* next one */ }
  }
  return c.archive[0]; // none answered: the walk retries on the first and reports the failure
}

// ------------------------------------------------------------------ history
// S (per chain state): { tok:{}, cursor, txs:{hash:{t,from,to,value,fee,block}}, logs:{id:{...}}, walk:{wallet:{block,nonce,bal}}, inflows:{id:{...}} }
export async function evmHistory(c, wallets, S, opts) {
  const me = new Set(wallets.map((w) => w.address.toLowerCase()));
  S.logs ||= {}; S.txs ||= {}; S.walk ||= {}; S.inflows ||= {}; S.tok ||= {};
  // state saved before ids were unified: merge copies of the same transfer, and drop the balance-only entries that
  // were made up to cancel a copy (same token, same block)
  if (!S.lid) {
    const fixed = {}, dupAt = new Set();
    for (const [id, l] of Object.entries(S.logs)) {
      if (id.startsWith('bal|')) { fixed[id] = l; continue; }
      const k = lid(l.tx, id.split('|')[1]);
      if (fixed[k]) { dupAt.add(l.token + '|' + l.block); fixed[k] = { ...l, ...fixed[k], t: fixed[k].t || l.t }; } else fixed[k] = l;
    }
    for (const [id, l] of Object.entries(fixed)) if (l.byBalance && dupAt.has(l.token + '|' + l.block)) delete fixed[id];
    if (dupAt.size) log(`${c.net}: ${dupAt.size} transferencia(s) leída(s) dos veces, unificadas`);
    S.logs = fixed; S.lid = 1;
  }
  let complete = true, source = 'none';
  const head = parseInt(await rpc(c.rpc, 'eth_blockNumber', []), 16);

  if (await blockscoutUsable(c)) {
    source = 'blockscout';
    for (const w of wallets) await blockscoutHistory(c, w, S);
  } else if (c.logs) {
    source = 'logs';
    const url = c.logs.url;
    const lhead = parseInt(await rpc(url, 'eth_blockNumber', []), 16);
    if (S.cursor == null) S.cursor = await blockAt(url, opts.startMs, lhead) - 1;
    const topicsSet = [wallets.map((w) => pad(w.address))];
    let calls = 0; const maxCalls = parseInt(process.env.LOG_CALLS_PER_CHAIN || '0', 10) || c.logs.maxCalls || 400;
    while (S.cursor < lhead && calls < maxCalls && historyTimeLeft()) {
      const from = S.cursor + 1, to = Math.min(lhead, from + c.logs.span - 1);
      try {
        const got = [];
        got.push(...await rpc(url, 'eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), topics: [TRANSFER, topicsSet[0]] }]));
        got.push(...await rpc(url, 'eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), topics: [TRANSFER, null, topicsSet[0]] }]));
        calls += 2;
        for (const l of got) {
          if (l.topics.length !== 3) continue; // ERC-721 has 4 topics
          const id = lid(l.transactionHash, l.logIndex);
          S.logs[id] = { tx: l.transactionHash, block: parseInt(l.blockNumber, 16), token: l.address.toLowerCase(), from: '0x' + l.topics[1].slice(26), to: '0x' + l.topics[2].slice(26), raw: big(l.data === '0x' ? '0x0' : l.data.slice(0, 66)).toString() };
        }
        S.cursor = to;
      } catch (e) { warn(`${c.net} historial (logs): ${e.message}`); complete = false; break; }
    }
    if (S.cursor < lhead) { complete = false; warn(`${c.net}: historial en progreso (bloques pendientes: ${(lhead - S.cursor).toLocaleString('es-AR')}); se completa en las próximas horas`); }
  }

  // Native coin that arrives inside a contract call (a swap paid in ETH, a bridge) leaves no Transfer log: only
  // Blockscout (internal transactions) or the balance walk see it. A network with neither is marked incomplete, so
  // an exit it cannot pair is an aviso and never a silent "withdrawal" (17/12, Robinhood Chain: AI sold for ETH).
  if (!c.archive && source !== 'blockscout') { complete = false; warn(`${c.net}: sin fuente para movimientos nativos (ni Blockscout ni nodo de archivo)`); }
  if (c.archive && source !== 'blockscout') {
    source += '+walk';
    c = { ...c, archive: await pickArchive(c, head) };
    for (const w of wallets) { try { await nativeWalk(c, w, S, opts); } catch (e) { warn(`${c.net} movimientos nativos: ${e.message}`); complete = false; } }
  }

  // Networks read only by the walk (no Blockscout, no Transfer-log source, e.g. Base): the walk finds every own
  // transaction, but the tokens it moved are in its receipt. Without this, a swap ETH→token on Base showed the ETH
  // leaving and never the token arriving (2026-12-09, POD).
  if (c.archive && !c.logs && source !== 'blockscout') {
    for (const [h, tx] of Object.entries(S.txs)) {
      if (tx.rc || !me.has(tx.from)) continue;
      try {
        const rc = await rpc(c.archive, 'eth_getTransactionReceipt', [h]);
        for (const l of rc?.logs || []) {
          if (l.topics?.[0] !== TRANSFER || l.topics.length !== 3) continue;
          const from = '0x' + l.topics[1].slice(26).toLowerCase(), to = '0x' + l.topics[2].slice(26).toLowerCase();
          if (!me.has(from) && !me.has(to)) continue;
          S.logs[lid(h, l.logIndex)] ||= { tx: h, block: parseInt(l.blockNumber, 16), t: tx.t, token: l.address.toLowerCase(), from, to, raw: big(l.data === '0x' ? '0x0' : l.data.slice(0, 66)).toString() };
        }
        tx.rc = true;
      } catch (e) { warn(`${c.net} tokens de una transacción propia: ${e.message}`); complete = false; }
    }
    // Tokens that arrive (or leave) without a transaction signed by the wallet, e.g. a bridge or an intent filled by a
    // solver (2026-12-09, DRV bridged from Elysium): each token the wallet holds (or held last run) is followed by its
    // balance on the archive RPC. A change not explained by the transfers already read is located by binary search
    // (the block where it happened), then that block's Transfer logs of the token give the transaction.
    try { await tokenWalk(c, wallets, S, opts); } catch (e) { warn(`${c.net} saldos de tokens (historial): ${e.message}`); complete = false; }
  }

  // timestamps and tx context for log-based transfers
  for (const l of Object.values(S.logs)) {
    if (!l.t) { try { l.t = await tsOf(c.logs?.url || c.rpc[0], l.block); } catch { continue; } }
    if (!S.txs[l.tx]) {
      try {
        const tx = await rpc(c.logs?.url || c.rpc, 'eth_getTransactionByHash', [l.tx]);
        let fee = 0;
        if (me.has(tx.from.toLowerCase())) { const rc = await rpc(c.logs?.url || c.rpc, 'eth_getTransactionReceipt', [l.tx]); fee = Number(big(rc.gasUsed) * big(rc.effectiveGasPrice || tx.gasPrice)) / 1e18; }
        S.txs[l.tx] = { t: l.t, block: l.block, from: tx.from.toLowerCase(), to: (tx.to || '').toLowerCase(), value: Number(big(tx.value)) / 1e18, fee };
      } catch {}
    }
    if (!S.tok[l.token]) await tokenInfo(c, l.token, S);
  }
  return { complete, source, events: buildEvents(c, wallets, S) };
}

async function blockscoutHistory(c, w, S) {
  const me = w.address.toLowerCase();
  const crawl = async (path, handle) => {
    let params = '';
    for (let page = 0; page < 30; page++) {
      const r = await getJSON(`${c.bs}/api/v2/addresses/${w.address}/${path}${params}`);
      let stop = false;
      for (const it of r.items || []) { if (handle(it) === 'known') stop = true; }
      if (stop || !r.next_page_params) break;
      params = (path.includes('?') ? '&' : '?') + new URLSearchParams(r.next_page_params).toString();
    }
  };
  try {
    await crawl('token-transfers?type=ERC-20', (it) => {
      const id = lid(it.transaction_hash, it.log_index);
      if (S.logs[id]?.bs) return 'known';
      const tk = it.token || {}, addr = (tk.address_hash || tk.address || '').toLowerCase();
      S.tok[addr] ||= { sym: tk.symbol || '?', name: tk.name || tk.symbol || '?', dec: parseInt(tk.decimals || '18', 10), logo: tk.icon_url };
      S.logs[id] = { bs: true, tx: it.transaction_hash, block: it.block_number, t: Date.parse(it.timestamp), token: addr, from: it.from?.hash?.toLowerCase(), to: it.to?.hash?.toLowerCase(), raw: it.total?.value || '0' };
    });
    // failed transactions were skipped until 2026-12-24 and their gas went missing: the list is read whole once more
    const again = !S.failRound?.[w.id];
    await crawl('transactions', (it) => {
      if (S.txs[it.hash]?.bs) return again ? undefined : 'known';
      const ok = !it.status || it.status === 'ok'; // a failed transaction moves nothing but its gas is paid
      if (!ok && it.from?.hash?.toLowerCase() !== me) return;
      const v = ok ? Number(BigInt(it.value || '0')) / 1e18 : 0;
      if (it.to?.hash?.toLowerCase() === me && it.from?.hash?.toLowerCase() !== me && v > 0) S.inflows[`${it.hash}|direct`] = { wallet: w.id, t: Date.parse(it.timestamp), block: it.block_number, value: v, from: it.from?.hash?.toLowerCase(), tx: it.hash };
      S.txs[it.hash] = { bs: true, ok, t: Date.parse(it.timestamp), block: it.block_number, from: it.from?.hash?.toLowerCase(), to: it.to?.hash?.toLowerCase(), value: v, fee: it.from?.hash?.toLowerCase() === me ? Number(BigInt(it.fee?.value || '0')) / 1e18 : 0 };
    });
    (S.failRound ||= {})[w.id] = 1;
    await crawl('internal-transactions', (it) => {
      const id = `${it.transaction_hash}|i${it.index}`;
      if (S.inflows[id]) return 'known';
      if (it.to?.hash?.toLowerCase() !== me || !it.success) return;
      const v = Number(BigInt(it.value || '0')) / 1e18; if (!v) return;
      S.inflows[id] = { wallet: w.id, t: Date.parse(it.timestamp), block: it.block_number, value: v, from: it.from?.hash?.toLowerCase(), tx: it.transaction_hash };
    });
  } catch (e) { warn(`${c.net} historial (Blockscout): ${e.message}`); }
}

async function tokenWalk(c, wallets, S, opts) {
  const url = c.archive, ends = [...new Set([...(c.rpc || []), url])]; // getLogs with an address works on any of them
  const mine = new Set(wallets.map((w) => w.address.toLowerCase()));
  S.tokWalk ||= {};
  const head = parseInt(await rpc(url, 'eth_blockNumber', []), 16);
  let start = null;
  const addLog = (l, block) => {
    if (l.topics?.[0] !== TRANSFER || l.topics.length !== 3) return false;
    const from = '0x' + l.topics[1].slice(26).toLowerCase(), to = '0x' + l.topics[2].slice(26).toLowerCase();
    if (!mine.has(from) && !mine.has(to)) return false;
    S.logs[lid(l.transactionHash, l.logIndex)] ||= { tx: l.transactionHash, block, token: l.address.toLowerCase(), from, to, raw: big(l.data === '0x' ? '0x0' : l.data.slice(0, 66)).toString() };
    return true;
  };
  for (const w of wallets) {
    const me = w.address.toLowerCase();
    // tokens it holds (last balance read), held at the last walk, or that any transfer already read moved to it
    const addrs = new Set([
      ...(S.held?.[w.id] || []),
      ...Object.entries(S.tokWalk).filter(([k, v]) => k.startsWith(w.id + '|') && v.raw !== '0').map(([k]) => k.split('|')[1]),
      ...Object.values(S.logs).filter((l) => l.to === me && !l.byBalance).map((l) => l.token),
    ]);
    for (const addr of addrs) {
      if (!historyTimeLeft()) return;
      const id = `${w.id}|${addr}`;
      const balOf = async (b) => big(await rpc(url, 'eth_call', [{ to: addr, data: '0x70a08231' + pad(me).slice(2) }, hex(b)]));
      let st = S.tokWalk[id];
      if (!st) { start ??= await blockAt(url, opts.startMs, head) - 1; st = { block: start, raw: (await balOf(start)).toString() }; }
      const explained = (b) => Object.values(S.logs).reduce((a, l) => (l.token !== addr || l.block <= st.block || l.block > b ? a : a + (l.to === me ? BigInt(l.raw) : 0n) - (l.from === me ? BigInt(l.raw) : 0n)), 0n);
      const gap = async (b) => (await balOf(b)) - BigInt(st.raw) - explained(b);
      let lo = st.block, guard = 0, ok = true;
      while ((await gap(head)) !== 0n && guard++ < 10) {
        let hi = head; // gap(lo) == 0, gap(hi) != 0
        while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if ((await gap(m)) !== 0n) hi = m; else lo = m; }
        // the transfer of this token in that block, then every transfer of that transaction touching the fund (the
        // other side of a swap filled by a solver: the token that left)
        let logs;
        try { logs = await rpc(ends, 'eth_getLogs', [{ address: addr, fromBlock: hex(hi), toBlock: hex(hi), topics: [TRANSFER] }]); }
        catch (e) { warn(`${c.net} movimiento de un token (bloque ${hi}): ${e.message}`); ok = false; break; } // retried next run
        const txs = new Set();
        for (const l of logs || []) if (addLog(l, hi)) txs.add(l.transactionHash);
        for (const h of txs) {
          try { const rc = await rpc(ends, 'eth_getTransactionReceipt', [h]); for (const l of rc?.logs || []) addLog(l, hi); } catch {}
        }
        const left = await gap(hi);
        // a balance change without any Transfer (rebasing tokens, odd contracts): recorded by its block alone
        if (left !== 0n) S.logs[`bal|${id}|${hi}`] = { tx: `bal-${c.net}-${hi}-${addr}`, block: hi, token: addr, from: left > 0n ? null : me, to: left > 0n ? me : null, raw: (left > 0n ? left : -left).toString(), byBalance: true };
        lo = hi;
      }
      if (ok) S.tokWalk[id] = { block: head, raw: (await balOf(head)).toString() };
      if (!S.tok[addr]) await tokenInfo(c, addr, S);
    }
  }
}

// Native-balance walk on an archive RPC. Finds every own transaction by nonce and every native inflow by balance.
async function nativeWalk(c, w, S, opts) {
  const url = c.archive, me = w.address.toLowerCase();
  const head = parseInt(await rpc(url, 'eth_blockNumber', []), 16);
  const bal = async (b) => big(await rpc(url, 'eth_getBalance', [w.address, hex(b)]));
  const nonce = async (b) => parseInt(await rpc(url, 'eth_getTransactionCount', [w.address, hex(b)]), 16);
  let st = S.walk[w.id];
  if (!st) {
    const b0 = await blockAt(url, opts.startMs, head) - 1;
    st = S.walk[w.id] = { block: b0, nonce: await nonce(b0), bal: (await bal(b0)).toString() };
    if (BigInt(st.bal) > 0n) S.inflows[`${w.id}|start`] = { wallet: w.id, t: opts.startMs, block: b0, value: Number(BigInt(st.bal)) / 1e18, from: null, initial: true };
  }
  const nHead = await nonce(head), bHead = await bal(head);
  if (nHead === st.nonce && bHead.toString() === st.bal) { st.block = head; return; }
  // native inflows in (from, to]: the balance only goes up between own transactions, so binary search works
  const findInflows = async (from, to, base) => {
    let b = from, cur = base, guard = 0;
    const end = await bal(to);
    while (end > cur && guard++ < 20) {
      let lo = b, hi = to; // bal(lo) == cur, bal(hi) > cur
      while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if ((await bal(m)) > cur) hi = m; else lo = m; }
      const nb = await bal(hi), v = Number(nb - cur) / 1e18;
      const blk = await rpc(url, 'eth_getBlockByNumber', [hex(hi), true]);
      const direct = (blk.transactions || []).find((x) => (x.to || '').toLowerCase() === me && big(x.value) > 0n);
      S.inflows[`${w.id}|${hi}`] = { wallet: w.id, t: parseInt(blk.timestamp, 16) * 1000, block: hi, value: v, from: direct ? direct.from.toLowerCase() : null, tx: direct?.hash || null };
      b = hi; cur = nb;
    }
    return end;
  };
  // one own transaction at a time; progress is saved after each, so an interrupted walk resumes next run
  while (st.nonce < nHead) {
    if (!historyTimeLeft()) { warn(`${c.net}: movimientos nativos en progreso; se completan en la próxima corrida`); return; }
    const n = st.nonce;
    let lo = st.block, hi = head; // nonce(lo) <= n < nonce(hi)
    while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if ((await nonce(m)) > n) hi = m; else lo = m; }
    const prevBal = hi - 1 > st.block ? await findInflows(st.block, hi - 1, BigInt(st.bal)) : BigInt(st.bal);
    const blk = await rpc(url, 'eth_getBlockByNumber', [hex(hi), true]);
    const mine = (blk.transactions || []).filter((x) => x.from.toLowerCase() === me);
    let spent = 0n, lastHash = null;
    for (const tx of mine) {
      const rc = await rpc(url, 'eth_getTransactionReceipt', [tx.hash]);
      const feeWei = big(rc.gasUsed) * big(rc.effectiveGasPrice || tx.gasPrice), ok = rc.status === '0x1';
      S.txs[tx.hash] = { ...(S.txs[tx.hash] || {}), t: parseInt(blk.timestamp, 16) * 1000, block: hi, from: me, to: (tx.to || '').toLowerCase(), value: ok ? Number(big(tx.value)) / 1e18 : 0, fee: Number(feeWei) / 1e18, ok };
      spent += (ok ? big(tx.value) : 0n) + feeWei; lastHash = tx.hash;
    }
    const after = await bal(hi);
    const inBlock = after - (prevBal - spent); // native received inside the same block (swap output, refunds)
    if (inBlock > 10n ** 12n && lastHash) S.txs[lastHash].nativeIn = Number(inBlock) / 1e18;
    st.block = hi; st.bal = after.toString(); st.nonce = await nonce(hi);
    if (st.nonce <= n) st.nonce = n + 1;
  }
  if (head > st.block) await findInflows(st.block, head, BigInt(st.bal));
  S.walk[w.id] = { block: head, nonce: nHead, bal: bHead.toString() };
}

function buildEvents(c, wallets, S) {
  const byAddr = new Map(wallets.map((w) => [w.address.toLowerCase(), w]));
  const nk = nativeKey(c);
  const perTx = new Map();
  const get = (tx, w) => { const k = tx + '|' + w.id; if (!perTx.has(k)) perTx.set(k, { tx, wallet: w, ins: {}, outs: {}, cps: new Set(), t: 0 }); return perTx.get(k); };
  // Address poisoning: a fake contract copying a symbol (USDG, ETH…) emits Transfer events "from" a fund wallet
  // to a look-alike address. A real token can only leave a wallet that received it first, so an outgoing
  // transfer of a contract the wallet never received, in a transaction no fund wallet signed, is fake and does not count (9/12: fake USDG 3.000 and
  // fake ETH 1,98 on Robinhood Chain were being read as withdrawals).
  const received = new Set(Object.values(S.logs).filter((l) => byAddr.has(l.to) && BigInt(l.raw || 0) > 0n).map((l) => l.to + '|' + l.token));
  S.fakeOut ||= {};
  for (const l of Object.values(S.logs)) {
    const meta = S.tok[l.token]; if (!meta || !l.t) continue;
    const key = `${c.net}|${l.token}`;
    reg(key, { net: c.net, addr: l.token, sym: meta.sym, name: meta.name, dec: meta.dec, group: groupOf(meta.sym), gtNet: c.gt, logoList: meta.logo });
    const amt = Number(BigInt(l.raw)) / 10 ** (meta.dec ?? 18);
    if (!amt) continue;
    for (const [addr, sign, cp] of [[l.to, 1, l.from], [l.from, -1, l.to]]) {
      const w = byAddr.get(addr); if (!w) continue;
      // fake = a token the wallet never received, moved in a transaction the fund did NOT sign. A transaction signed
      // by a fund wallet is always real (25/11: 2.800 real USDC left HyperEVM whose arrival had no Transfer log);
      // if the sender is unknown it counts (a real exit is never dropped on a guess).
      const sender = S.txs[l.tx]?.from;
      if (sign < 0 && !l.byBalance && !received.has(addr + '|' + l.token) && sender && !byAddr.has(sender)) {
        if (S.fakeOut[l.tx] !== 2) { S.fakeOut[l.tx] = 2; log(`${c.net}: se ignora una transferencia falsa de ${meta.sym} (token que la billetera nunca recibió, transacción que el fondo no firmó)`); }
        continue;
      }
      const g = get(l.tx, w); g.t = l.t;
      const side = sign > 0 ? g.ins : g.outs; side[key] = (side[key] || 0) + amt; g.cps.add(cp);
    }
  }
  for (const [hash, tx] of Object.entries(S.txs)) {
    const w = byAddr.get(tx.from); if (!w) continue;
    const g = get(hash, w); g.t ||= tx.t; g.fee = tx.fee;
    if (tx.ok === false) continue; // only its gas
    if (tx.value > 0) { g.outs[nk] = (g.outs[nk] || 0) + tx.value; g.cps.add(tx.to); }
    if (tx.nativeIn > 0) g.ins[nk] = (g.ins[nk] || 0) + tx.nativeIn;
  }
  // Native coin that arrives in the same block where a token left the wallet, in a transaction the fund did not sign:
  // the other side of a swap filled by a solver (an intent / limit order). The walk finds the coin by balance, without
  // its transaction, so it is joined to the token's exit. (16/12 and 17/12 on Base: USDC 1.000 → 0,74 ETH and USDC
  // 400 → 0,29 ETH were read as a withdrawal plus an entry from an unknown address.)
  const outAtBlock = new Map();
  for (const l of Object.values(S.logs)) { const w = byAddr.get(l.from); const g = w && perTx.get(l.tx + '|' + w.id); if (g && !byAddr.has(S.txs[l.tx]?.from)) outAtBlock.set(w.id + '|' + l.block, g); }
  const joined = new Set();
  for (const [id, f] of Object.entries(S.inflows)) {
    if (f.initial || (f.tx && !f.tx.startsWith('0x'))) continue;
    const g = outAtBlock.get(f.wallet + '|' + f.block);
    if (!g || (f.tx && f.tx !== g.tx) || Object.keys(g.ins).length || !Object.keys(g.outs).length) continue;
    g.ins[nk] = (g.ins[nk] || 0) + f.value; if (f.from) g.cps.add(f.from); joined.add(id);
  }
  const events = [];
  for (const g of perTx.values()) {
    // net out tokens that went both ways in the same tx (routers returning dust)
    for (const k of Object.keys(g.ins)) if (g.outs[k]) { const d = g.ins[k] - g.outs[k]; delete g.ins[k]; delete g.outs[k]; if (d > 0) g.ins[k] = d; else if (d < 0) g.outs[k] = -d; }
    const ins = Object.entries(g.ins), outs = Object.entries(g.outs);
    if (!ins.length && !outs.length) { // approval, contract call or failed transaction: only its gas (unread, it became a "withdrawal")
      if (g.fee > 0) events.push({ t: g.t, net: c.net, wallet: g.wallet.id, type: 'fee', ins, outs, tx: g.tx, cp: null, feeNative: g.fee, feeKey: nk, label: 'Comisión de red' });
      continue;
    }
    const type = ins.length && outs.length ? 'swap' : ins.length ? 'in' : 'out';
    const cp = [...g.cps].find(Boolean) || null;
    events.push({ t: g.t, net: c.net, wallet: g.wallet.id, type, ins, outs, tx: g.tx, cp, feeNative: g.fee || 0, feeKey: nk, label: type === 'swap' ? 'Swap' : type === 'in' ? 'Recibido' : 'Enviado' });
  }
  // The same coin can be found twice when a network changes source (Blockscout one run, the walk the next): the walk
  // finds it by block (id "wallet|block"), Blockscout by transaction. The one with the transaction wins.
  const byTxSource = new Set(Object.entries(S.inflows).filter(([id, f]) => !/^[^|]+\|\d+$/.test(id) && !f.initial).map(([, f]) => f.wallet + '|' + f.block));
  for (const [id, f] of Object.entries(S.inflows)) {
    const w = wallets.find((x) => x.id === f.wallet); if (!w || joined.has(id)) continue;
    if (/^[^|]+\|\d+$/.test(id) && !f.initial && byTxSource.has(f.wallet + '|' + f.block)) continue;
    // native coin paid back inside the wallet's own transaction (a token sold for ETH through a router, a bridge
    // refund) is the other side of that transaction, not a separate entry. The walk already adds it as nativeIn.
    if (f.tx && perTx.has(f.tx + '|' + w.id) && S.txs[f.tx]?.from === w.address.toLowerCase()) {
      const g = perTx.get(f.tx + '|' + w.id);
      if (!(S.txs[f.tx].nativeIn > 0)) { const ev = events.find((e) => e.tx === f.tx && e.wallet === w.id); if (ev) {
        ev.cp ||= f.from;
        let q = f.value; const o = ev.outs.find(([x]) => x === nk); // a router returning part of the ETH sent
        if (o) { const d = Math.min(o[1], q); o[1] -= d; q -= d; if (o[1] <= 0) ev.outs.splice(ev.outs.indexOf(o), 1); }
        if (q > 0) { const k = ev.ins.find(([x]) => x === nk); if (k) k[1] += q; else ev.ins.push([nk, q]); }
        ev.type = ev.ins.length && ev.outs.length ? 'swap' : ev.ins.length ? 'in' : 'out'; ev.label = ev.type === 'swap' ? 'Swap' : ev.type === 'in' ? 'Recibido' : 'Enviado';
      } else if (g) events.push({ t: g.t, net: c.net, wallet: w.id, type: 'in', ins: [[nk, f.value]], outs: [], tx: f.tx, cp: f.from, feeNative: 0, feeKey: nk, label: 'Recibido' }); }
      continue;
    }
    events.push({ t: f.t, net: c.net, wallet: w.id, type: 'in', ins: [[nk, f.value]], outs: [], tx: f.tx || null, block: f.block, cp: f.from, label: f.initial ? 'Saldo inicial' : 'Recibido', initial: !!f.initial, id });
  }
  return events;
}
