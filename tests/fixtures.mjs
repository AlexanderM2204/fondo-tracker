// Helpers for the unit tests: made-up tokens at made-up prices, and short ways to write a trade.
import { reg, PX, TOK, useHistoryCache, useLiveCache } from '../collector/lib/tokens.mjs';

const T0 = Date.parse('2026-12-10T12:00:00Z');
export const at = (h) => T0 + h * 3600e3;
let H = {};
// prices({ X: [[hour, px], …] }): the token exists on networks A and B with the same history; its last price is the live one
export function prices(o) {
  for (const k of Object.keys(TOK)) delete TOK[k];
  for (const k of Object.keys(PX)) delete PX[k];
  H = {}; useLiveCache({});
  for (const n of ['A', 'B']) {
    for (const s of ['USDC', 'USDT']) { reg(`${n}|${s}`, { net: n, addr: s, sym: s, group: s }); PX[`${n}|${s}`] = { px: 1 }; }
    for (const [s, pts] of Object.entries(o)) {
      reg(`${n}|${s}`, { net: n, addr: s, sym: s, group: s.replace(/^W/, ''), listed: !!pts });
      if (pts) { H[`${n}|${s}`] = pts.map(([h, p]) => [at(h), p]); PX[`${n}|${s}`] = { px: pts[pts.length - 1][1] }; }
    }
  }
  useHistoryCache(H);
}
const legs = (net, s) => (s ? s.split('+').map((x) => { const [q, sym] = x.trim().split(' '); return [`${net}|${sym}`, +q]; }) : []);
const usd = (l, t) => l.reduce((a, [k, q]) => { const p = H[k]; let v = p ? p[0][1] : PX[k]?.px || 0; for (const [x, y] of p || []) if (x <= t) v = y; return a + q * v; }, 0);
const ev = (net, h, type, ins, outs, o) => { const t = at(h), i = legs(net, ins), u = legs(net, outs); return { t, net, wallet: 'w', type, ins: i, outs: u, usd: usd(i.length ? i : u, t), ...o }; };
export const swap = (net, h, outs, ins, o = {}) => ev(net, h, 'swap', ins, outs, o);
export const move = { in: (net, h, ins, o = {}) => ev(net, h, 'in', ins, null, o), out: (net, h, outs, o = {}) => ev(net, h, 'out', null, outs, o) };
export const hold = (net, s) => legs(net, s).map(([key, qty]) => ({ key, net, wallet: 'w', qty, val: qty * (PX[key]?.px || 0), unpriced: !(PX[key]?.px > 0) }));
export const fill = (h, side, sz, px, start, cpnl, fee, o = {}) => ({ t: at(h), coin: 'BTC', wallet: 'w', side, sz, px, start, cpnl, fee, ...o });
