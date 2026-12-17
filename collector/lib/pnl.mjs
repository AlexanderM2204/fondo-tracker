// PnL attribution: per token (open and closed spot positions, all networks) and per day (perps + each token + other).
import { TOK, PX, pxAt, hasHistory, isStableGroup } from './tokens.mjs';
import { dayKey } from './http.mjs';

const grp = (k) => TOK[k]?.group;
const isSpotGroup = (g) => g && !isStableGroup(g) && !g.startsWith('VAULT');

// Book value (USD) of each leg. Swaps: one trade value split across the legs of each side, so what is paid for
// one token is exactly what the other one "sold" for. Transfers: market value at the time; a cross-asset bridge
// (USDC out on one chain, HYPE in on another) carries the exit's value into the entry.
export function legValues(e) {
  const mk = (legs) => legs.map(([k, q]) => [k, q, q * (pxAt(k, e.t) || 0)]);
  const ins = mk(e.ins), outs = mk(e.outs);
  const sum = (l) => l.reduce((a, x) => a + x[2], 0);
  const split = (l, V) => { const m = sum(l); return l.map(([k, q, v]) => [k, q, m > 0 ? V * v / m : V / l.length]); };
  if (e.type === 'swap') {
    const stable = (l) => l.filter(([k]) => isStableGroup(grp(k)));
    const known = (l) => l.length && l.every(([k]) => hasHistory(k));
    let V;
    if (stable(e.outs).length) V = sum(stable(outs)) + sum(outs.filter(([k]) => !isStableGroup(grp(k))));
    else if (stable(e.ins).length) V = sum(ins);
    else if (known(e.outs)) V = sum(outs);
    else if (known(e.ins)) V = sum(ins);
    else V = Math.max(sum(ins), sum(outs));
    return { ins: split(ins, V), outs: split(outs, V), V };
  }
  if (e.type === 'in' && e.pairOut && e.pairOut.outs.length && grp(e.pairOut.outs[0][0]) !== grp(e.ins[0]?.[0])) return { ins: split(ins, (e.pairUsd ?? e.pairOut.usd) || sum(ins)), outs: [], V: e.pairUsd ?? e.pairOut.usd };
  return { ins, outs, V: sum(ins) + sum(outs) };
}

// Legs that are moves between the fund's own wallets/networks of the same token: not trades.
function isMove(e) {
  if (e.type !== 'in' && e.type !== 'out') return false;
  if (!e.internal) return false;
  if (e.capital) return false; // capital entering the fund (tranche, gas from BloFin): an acquisition at market value
  const p = e.pairOut || e.pairIn;
  if (!p) return true; // internal without visible counterpart (e.g. Hyperliquid → HyperEVM system transfer)
  const mine = grp((e.ins[0] || e.outs[0])?.[0]), theirs = grp((p.ins[0] || p.outs[0])?.[0]);
  return mine === theirs;
}

export function tokenPositions(events, holdingsNow) {
  const pos = {};
  const byDay = {}; // realized PnL of spot sales per day and token (for the calendar's "realized only" view)
  const addDay = (t, g, v) => { const d = dayKey(t); ((byDay[d] ||= {})[g] = (byDay[d][g] || 0) + v); };
  const P = (g) => (pos[g] ||= { g, qty: 0, cost: 0, boughtQty: 0, spent: 0, soldQty: 0, received: 0, realized: 0, gas: 0, buys: 0, sells: 0, first: null, last: null });
  for (const e of events.filter((x) => !x.ignored && x.type !== 'perp').sort((a, b) => a.t - b.t)) {
    if (isMove(e)) continue;
    const { ins, outs } = legValues(e);
    const trade = e.type === 'swap';
    for (const [k, q, bv] of ins) {
      const g = grp(k); if (!isSpotGroup(g)) continue;
      const p = P(g); p.qty += q; p.cost += bv; p.boughtQty += q; p.spent += bv; if (trade) p.buys++;
      p.first ??= e.t; p.last = e.t;
    }
    for (const [k, q, bv] of outs) {
      const g = grp(k); if (!isSpotGroup(g)) continue;
      const p = P(g); const avg = p.qty > 0 ? p.cost / p.qty : 0, n = Math.min(q, p.qty);
      if (trade) { p.soldQty += q; p.received += bv; p.realized += bv - avg * n; p.sells++; addDay(e.t, g, bv - avg * n); }
      p.qty -= n; p.cost -= avg * n; p.last = e.t;
    }
    if (e.feeNative && e.feeKey && isSpotGroup(grp(e.feeKey))) { // gas paid in the native token: a small realized cost
      const p = P(grp(e.feeKey)); const avg = p.qty > 0 ? p.cost / p.qty : pxAt(e.feeKey, e.t) || 0, n = Math.min(e.feeNative, Math.max(p.qty, 0));
      p.gas += e.feeNative * (pxAt(e.feeKey, e.t) || 0); p.realized -= avg * n; p.qty -= n; p.cost -= avg * n; addDay(e.t, grp(e.feeKey), -avg * n);
    }
  }
  const out = [];
  for (const p of Object.values(pos)) {
    const now = holdingsNow.filter((h) => grp(h.key) === p.g);
    const qtyNow = now.reduce((a, h) => a + h.qty, 0), valNow = now.reduce((a, h) => a + h.val, 0);
    const avg = p.qty > 1e-12 ? p.cost / p.qty : p.boughtQty ? p.spent / p.boughtQty : null;
    const unreal = qtyNow > 0 && avg != null ? valNow - avg * qtyNow : 0;
    const total = p.realized + unreal;
    if (p.spent < 1 && p.received < 1 && valNow < 1) continue; // airdrops / dust
    out.push({
      g: p.g, status: valNow >= 1 ? 'abierta' : 'cerrada', qty: qtyNow, val: valNow,
      avgEntry: p.boughtQty ? p.spent / p.boughtQty : null, spent: p.spent, boughtQty: p.boughtQty,
      avgExit: p.soldQty ? p.received / p.soldQty : null, received: p.received, soldQty: p.soldQty,
      avgCost: avg, realized: p.realized, unreal, total, pct: p.spent > 0 ? total / p.spent * 100 : null,
      buys: p.buys, sells: p.sells, gas: p.gas, first: p.first, last: p.last,
    });
  }
  const sorted = out.sort((a, b) => b.total - a.total);
  sorted.byDay = byDay;
  return sorted;
}

// ---------------------------------------------------------------- daily attribution
const dayEnd = (d) => Date.parse(d + 'T03:00:00Z') + 864e5; // end of a Buenos Aires day (UTC-3)

export function dailyBreakdown({ events, holdings, day0, now, perpFills, funding, perpMarks, openPerps, pnlTotal, entryCosts = {} }) {
  const days = [];
  for (let d = dayKey(day0); ; d = new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10)) { days.push(d); if (d >= dayKey(now)) break; }
  const ends = days.map((d, i) => (i === days.length - 1 ? now : dayEnd(d)));

  // token quantities at each day end, replaying moves backwards from today's balances (all venues)
  const cur = {};
  for (const h of holdings) { const g = grp(h.key); if (isSpotGroup(g)) cur[h.key] = (cur[h.key] || 0) + h.qty; }
  const deltas = [];
  const flows = {}; // day -> group -> net book value added (buys/entries minus sells/exits)
  for (const e of events) {
    if (e.ignored || e.type === 'perp') continue;
    for (const [k, q] of e.ins) if (isSpotGroup(grp(k))) deltas.push([e.t, k, q]);
    for (const [k, q] of e.outs) if (isSpotGroup(grp(k))) deltas.push([e.t, k, -q]);
    if (e.feeNative && e.feeKey && isSpotGroup(grp(e.feeKey))) deltas.push([e.t, e.feeKey, -e.feeNative]);
    if (isMove(e)) continue; // same-token moves: no value enters or leaves the position
    const d = dayKey(e.t), { ins, outs } = legValues(e);
    for (const [k, , bv] of ins) { const g = grp(k); if (isSpotGroup(g)) ((flows[d] ||= {})[g] = (flows[d][g] || 0) + bv); }
    for (const [k, , bv] of outs) { const g = grp(k); if (isSpotGroup(g)) ((flows[d] ||= {})[g] = (flows[d][g] || 0) - bv); }
  }
  deltas.sort((a, b) => b[0] - a[0]);
  const vals = []; // per day end: group -> value
  const q = { ...cur }; let di = 0;
  for (let i = ends.length - 1; i >= 0; i--) {
    const T = ends[i];
    while (di < deltas.length && deltas[di][0] > T) { const [, k, x] = deltas[di++]; q[k] = (q[k] || 0) - x; }
    const v = {};
    for (const [k, x] of Object.entries(q)) {
      if (x <= 1e-12) continue;
      const px = i === ends.length - 1 ? PX[k]?.px ?? pxAt(k, T) : pxAt(k, T);
      v[grp(k)] = (v[grp(k)] || 0) + x * (px || 0);
    }
    vals[i] = v;
  }

  // perps: realized and funding by day and market, plus the change in unrealized PnL of open positions
  const name = (c) => (c.includes(':') ? c.split(':')[1] : c);
  const realizedBy = {}, fundingBy = {}, coinBy = {}; // coinBy[d][coin] = realized + funding (+ unrealized change below)
  const addCoin = (d, c, v) => { ((coinBy[d] ||= {})[name(c)] = (coinBy[d][name(c)] || 0) + v); };
  for (const f of perpFills) { const d = dayKey(f.t); realizedBy[d] = (realizedBy[d] || 0) + f.cpnl - f.fee; addCoin(d, f.coin, f.cpnl - f.fee); }
  for (const f of funding) { const d = dayKey(f.t); fundingBy[d] = (fundingBy[d] || 0) + f.usdc; addCoin(d, f.coin, f.usdc); }
  const unrealAt = (T, last) => {
    const per = {};
    if (last) { for (const p of openPerps) per[name(p.coin)] = (per[name(p.coin)] || 0) + p.pnl; return per; }
    const byCoin = {};
    for (const f of perpFills) {
      if (f.t > T) break;
      const s = (byCoin[f.coin] ||= { size: 0, entry: 0 });
      const signed = f.side === 'B' ? f.sz : -f.sz, after = s.size + signed;
      if (s.size === 0 || Math.sign(after) === Math.sign(s.size) && Math.abs(after) > Math.abs(s.size)) s.entry = (s.entry * Math.abs(s.size) + f.px * f.sz) / Math.abs(after);
      else if (after !== 0 && Math.sign(after) !== Math.sign(s.size)) s.entry = f.px;
      s.size = Math.abs(after) < 1e-9 ? 0 : after;
    }
    for (const [coin, s] of Object.entries(byCoin)) { if (!s.size) continue; const m = perpMarks(coin, T); if (m) per[name(coin)] = (per[name(coin)] || 0) + s.size * (m - s.entry); }
    return per;
  };
  const unrealPer = ends.map((T, i) => unrealAt(T, i === ends.length - 1));
  const sumv = (o) => Object.values(o).reduce((a, x) => a + x, 0);
  const unreal = unrealPer.map(sumv);
  days.forEach((d, i) => { for (const c of new Set([...Object.keys(unrealPer[i]), ...Object.keys(i ? unrealPer[i - 1] : {})])) addCoin(d, c, (unrealPer[i][c] || 0) - ((i ? unrealPer[i - 1][c] : 0) || 0)); });

  // bridge costs: what was lost (pairUsd: a piece's share of an exit that arrived in several pieces) between leaving one wallet/network and arriving at another (same token)
  const bridgeBy = {};
  for (const e of events) {
    if (!e.pairOut || e.ignored) continue;
    const a = grp(e.pairOut.outs[0]?.[0]), b = grp(e.ins[0]?.[0]);
    const same = a === b || (isStableGroup(a) && isStableGroup(b)); // USDT on Solana → USDC on Arbitrum is still a dollar bridge
    if (same) { const d = dayKey(e.t); bridgeBy[d] = (bridgeBy[d] || 0) + (e.usd || 0) - ((e.pairUsd ?? e.pairOut.usd) || 0); }
  }
  // protocol positions: what went in (−) and came back (+) each day
  const protoBy = {};
  for (const e of events) if (e.proto && !e.ignored) { const d = dayKey(e.t); protoBy[d] = (protoBy[d] || 0) + (e.type === 'in' ? 1 : -1) * (e.usd || 0); }
  const r2 = (x) => Math.round(x * 100) / 100;
  const out = {};
  let acc = 0;
  days.forEach((d, i) => {
    const prev = i ? vals[i - 1] : {};
    const groups = new Set([...Object.keys(vals[i]), ...Object.keys(prev), ...Object.keys(flows[d] || {})]);
    const tokens = {};
    let tok = 0;
    for (const g of groups) {
      const pnl = (vals[i][g] || 0) - (prev[g] || 0) - (flows[d]?.[g] || 0);
      tok += pnl;
      if (Math.abs(pnl) >= 0.5) tokens[g] = r2(pnl);
    }
    const perps = { realized: realizedBy[d] || 0, funding: fundingBy[d] || 0, unrealized: unreal[i] - (i ? unreal[i - 1] : 0) };
    perps.total = perps.realized + perps.funding + perps.unrealized;
    let otros = (bridgeBy[d] || 0) + (protoBy[d] || 0);
    const ingreso = entryCosts[d] || 0; // on-ramp fee of a tranche and what stayed in BloFin
    const total = perps.total + tok + otros + ingreso;
    acc += total;
    // the last day absorbs the remainder so the days add up to the total PnL. A small one (gas paid in stablecoins,
    // rounding) goes to "otros"; a larger one is kept apart as "ajuste" so it never passes for a bridge or fee cost.
    let ajuste = 0;
    if (i === days.length - 1 && pnlTotal != null) { const rem = pnlTotal - acc; if (Math.abs(rem) <= 25) otros += rem; else ajuste = rem; }
    const byMarket = Object.fromEntries(Object.entries(coinBy[d] || {}).filter(([, v]) => Math.abs(v) >= 0.5).map(([c, v]) => [c, r2(v)]));
    out[d] = { total: r2(perps.total + tok + otros + ingreso + ajuste), ingreso: r2(ingreso), ajuste: r2(ajuste), perps: { realized: r2(perps.realized), funding: r2(perps.funding), unrealized: r2(perps.unrealized), total: r2(perps.total), byMarket }, tokens, otros: r2(otros), puentes: r2(bridgeBy[d] || 0) };
  });
  return out;
}
