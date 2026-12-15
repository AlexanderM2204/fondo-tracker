// Tron: TRX and TRC-20 balances and history, from TronGrid's public API (rate-limited: requests are spaced).
import crypto from 'node:crypto';
import { getJSON, warn, log, historyTimeLeft } from './http.mjs';
import { reg, groupOf, PX, dexscreener, hlPerpPx } from './tokens.mjs';

const API = 'https://api.trongrid.io';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// TronGrid returns raw addresses as hex ("41…"); convert to the usual base58 "T…" form.
export function hexToTron(hex) {
  if (!hex) return null;
  if (hex.startsWith('T')) return hex;
  const h = hex.startsWith('41') ? hex : '41' + hex.replace(/^0x/, '');
  const raw = Buffer.from(h, 'hex');
  const sum = crypto.createHash('sha256').update(crypto.createHash('sha256').update(raw).digest()).digest().subarray(0, 4);
  let n = BigInt('0x' + Buffer.concat([raw, sum]).toString('hex')), s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  return s;
}
export const tronKey = (id) => 'Tron|' + id; // id = 'native' or TRC-20 contract
const KNOWN = { TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: { sym: 'USDT', name: 'Tether USD', dec: 6 }, TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8: { sym: 'USDC', name: 'USD Coin', dec: 6 } };

export async function tronWallet(w, S) {
  const out = { holdings: [], events: [] };
  S.tok ||= {}; S.txs ||= {}; S.seen ||= {};
  const me = w.address;
  const nk = reg(tronKey('native'), { net: 'Tron', sym: 'TRX', name: 'TRON', group: 'TRX', native: true, dec: 6 });
  if (!PX[nk.key]) { const p = hlPerpPx('TRX'); if (p) PX[nk.key] = p; }

  // ---- balances
  try {
    const a = (await getJSON(`${API}/v1/accounts/${me}`))?.data?.[0] || {};
    if (a.balance) out.holdings.push({ key: nk.key, wallet: w.id, net: 'Tron', qty: a.balance / 1e6 });
    for (const t of a.trc20 || []) {
      for (const [contract, raw] of Object.entries(t)) {
        const meta = S.tok[contract] || KNOWN[contract]; if (!meta) continue; // unknown TRC-20 never transferred by us: airdrop spam
        const k = reg(tronKey(contract), { net: 'Tron', addr: contract, sym: meta.sym, name: meta.name, dec: meta.dec, group: groupOf(meta.sym) });
        const q = Number(BigInt(raw)) / 10 ** meta.dec; if (q > 0) out.holdings.push({ key: k.key, wallet: w.id, net: 'Tron', qty: q });
      }
    }
  } catch (e) { warn('Tron saldos: ' + e.message); }

  // ---- history (newest first; stop at the first transaction already seen)
  const crawl = async (path, handle) => {
    let url = `${API}/v1/accounts/${me}/${path}?limit=200&only_confirmed=true`;
    for (let page = 0; page < 20 && historyTimeLeft(); page++) {
      const r = await getJSON(url);
      let stop = false;
      for (const x of r?.data || []) if (handle(x) === 'known') stop = true;
      if (stop || !r?.meta?.fingerprint) break;
      url = `${API}/v1/accounts/${me}/${path}?limit=200&only_confirmed=true&fingerprint=${encodeURIComponent(r.meta.fingerprint)}`;
    }
  };
  try {
    await crawl('transactions/trc20', (x) => {
      if (x.type && x.type !== 'Transfer') return; // approvals (e.g. to a bridge) are not transfers; their fee is read below
      const id = x.transaction_id + '|' + x.token_info.address + '|' + x.from + '|' + x.to + '|' + x.value;
      if (S.seen[id]) return 'known';
      S.seen[id] = 1;
      const c = x.token_info.address;
      S.tok[c] ||= { sym: x.token_info.symbol, name: x.token_info.name, dec: x.token_info.decimals };
      const tx = (S.txs[x.transaction_id] ||= { t: x.block_timestamp, legs: [] });
      tx.legs.push([c, x.from === me ? -1 : 1, Number(BigInt(x.value)) / 10 ** x.token_info.decimals, x.from === me ? x.to : x.from]);
    });
    // TRX that moves inside a contract call (a swap that pays out TRX, TRX sent into a swap) is not a transfer of its
    // own: it is the call's value or one of its internal transactions. (14/12: a 50 USDT → 179 TRX swap on SunSwap was
    // read as a 50 USDT withdrawal, and the TRX as an opening balance.) Transactions read before this are read once more.
    const fullPass = !S.intRound;
    await crawl('transactions', (x) => {
      const known = S.seen[x.txID];
      if (known && !fullPass) return 'known';
      S.seen[x.txID] = 1;
      const c = x.raw_data?.contract?.[0]; const v = c?.parameter?.value || {};
      if (x.ret?.[0]?.contractRet && x.ret[0].contractRet !== 'SUCCESS') return;
      const owner = hexToTron(v.owner_address);
      const tx = (S.txs[x.txID] ||= { t: x.block_timestamp, legs: [] });
      if (!known) {
        if (owner === me) tx.fee = (x.ret?.[0]?.fee ?? ((x.energy_fee || 0) + (x.net_fee || 0))) / 1e6; // ret.fee is the total TRX burned
        if (c?.type === 'TransferContract' && v.amount) {
          const to = hexToTron(v.to_address);
          if (owner === me) tx.legs.push(['native', -1, v.amount / 1e6, to]);
          else if (to === me) tx.legs.push(['native', 1, v.amount / 1e6, owner]);
        }
      }
      if (!tx.int) {
        tx.int = 1;
        if (c?.type === 'TriggerSmartContract' && owner === me && v.call_value > 0) tx.legs.push(['native', -1, v.call_value / 1e6, hexToTron(v.contract_address)]);
        for (const it of x.internal_transactions || []) {
          const q = +it.data?.call_value?._ || 0; if (!q || it.data?.rejected) continue;
          const from = hexToTron(it.from_address), to = hexToTron(it.to_address);
          if (to === me && from !== me) tx.legs.push(['native', 1, q / 1e6, from]);
          else if (from === me && to !== me) tx.legs.push(['native', -1, q / 1e6, to]);
        }
      }
    });
    S.intRound = 1;
  } catch (e) { warn('Tron historial: ' + e.message); }
  log(`Tron ${w.id}: ${Object.keys(S.txs).length} transacciones`);

  // prices for TRC-20 tokens that are not stablecoins (DexScreener, liquidity >= 5.000)
  const others = Object.entries(S.tok).filter(([, m]) => !/^USD/.test(m.sym)).map(([c]) => c);
  if (others.length) { const px = await dexscreener('tron', others); for (const [c, p] of Object.entries(px)) if (p.liq >= 5000) PX[tronKey(c)] ||= { px: p.px, ch: p.ch, src: 'dexscreener', liq: p.liq }; }
  for (const [c, m] of Object.entries(S.tok)) { const k = reg(tronKey(c), { net: 'Tron', addr: c, sym: m.sym, name: m.name, dec: m.dec, group: groupOf(m.sym) }); if (!PX[k.key] && /^USD[TC]$/.test(m.sym)) PX[k.key] = { px: 1, ch: 0, src: 'stable' }; }

  for (const [id, tx] of Object.entries(S.txs)) {
    const ins = {}, outs = {}; let cp = null;
    for (const [c, sign, q, other] of tx.legs) { const k = tronKey(c); (sign > 0 ? ins : outs)[k] = ((sign > 0 ? ins : outs)[k] || 0) + q; cp ||= other; }
    const I = Object.entries(ins), O = Object.entries(outs);
    if (!I.length && !O.length) { // fee-only transaction (approval, contract call): keeps the TRX balance right
      if (tx.fee > 0) out.events.push({ t: tx.t, net: 'Tron', wallet: w.id, type: 'fee', ins: [], outs: [], tx: id, cp: null, feeNative: tx.fee, feeKey: nk.key, label: 'Comisión de red' });
      continue;
    }
    // airdrops of tokens nobody can price are spam
    if (!O.length && I.every(([k]) => !PX[k] && !k.endsWith('|native'))) continue;
    const type = I.length && O.length ? 'swap' : I.length ? 'in' : 'out';
    out.events.push({ t: tx.t, net: 'Tron', wallet: w.id, type, ins: I, outs: O, tx: id, cp, feeNative: tx.fee || 0, feeKey: nk.key, label: type === 'swap' ? 'Swap' : type === 'in' ? 'Recibido' : 'Enviado' });
  }
  return out;
}
