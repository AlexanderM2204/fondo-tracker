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
  // a token that leaves through a bridge and arrives as another one was sold: for the dollars that arrived, or (when it
  // arrives as another token) for its value when it left, which is what the entry above takes as its cost
  // Only the share that arrived as something else was sold (a bridge can deliver part in the token and part in dollars).
  if (e.type === 'out' && e.pairIns && !isMove(e)) {
    const share = (l) => l.reduce((a, i) => a + ((i.pairUsd ?? e.usd) || 0), 0), other = e.pairIns.filter((i) => grp(i.ins[0]?.[0]) !== grp(e.outs[0]?.[0]));
    const f = share(e.pairIns) > 0 ? share(other) / share(e.pairIns) : 1;
    const V = other.reduce((a, i) => a + (isStableGroup(grp(i.ins[0]?.[0])) ? i.usd : i.pairUsd ?? e.usd), 0);
    return { ins: [], outs: split(outs.map(([k, q, v]) => [k, q * f, v * f]), V), V };
  }
  return { ins, outs, V: sum(ins) + sum(outs) };
}

// Same token on both sides of a trade (ETH → WETH, HYPE → WHYPE, a router's change): only the difference was traded.
// Counting both sides sold the position at market and bought it back, which reset its average cost.
function netSides({ ins, outs }) {
  const tot = (l) => l.reduce((a, [k, q, v]) => { const x = (a[grp(k)] ||= [k, 0, 0]); x[1] += q; x[2] += v; return a; }, {});
  const I = tot(ins), O = tot(outs);
  for (const g of Object.keys(I)) {
    if (!O[g]) continue;
    const q = I[g][1] - O[g][1], v = I[g][2] - O[g][2];
    delete I[g]; delete O[g];
    if (q > 0) I[g] = [ins.find(([k]) => grp(k) === g)[0], q, Math.max(0, v)]; else if (q < 0) O[g] = [outs.find(([k]) => grp(k) === g)[0], -q, Math.max(0, -v)];
  }
  return { ins: Object.values(I), outs: Object.values(O) };
}

// Result of a bridge of the same token (or dollars to dollars), seen from its arrival: { qty lost, usd (negative = cost) }.
// Tokens: the units lost at the price on arrival, so a price change while crossing is not a bridge cost. null when it
// is not such a bridge.
export function bridgeResult(e) {
  const o = e.pairOut; if (!o || e.type !== 'in') return null;
  const a = grp(o.outs[0]?.[0]), b = grp(e.ins[0]?.[0]), exitUsd = (e.pairUsd ?? o.usd) || 0;
  if (isStableGroup(a) && isStableGroup(b)) return { g: b, lost: 0, usd: (e.usd || 0) - exitUsd }; // USDT on Solana → USDC on Arbitrum is still a dollar bridge
  if (a !== b) return null;
  const qty = (legs) => legs.filter(([k]) => grp(k) === a).reduce((s, [, q]) => s + q, 0);
  const got = qty(e.ins), lost = qty(o.outs) * (e.pairUsd != null && o.usd ? e.pairUsd / o.usd : 1) - got;
  return { g: a, lost, usd: got > 0 ? -lost * (e.usd || 0) / got : 0 };
}

// Legs that are moves between the fund's own wallets/networks of the same token: not trades.
function isMove(e) {
  if (e.type !== 'in' && e.type !== 'out') return false;
  if (!e.internal) return false;
  if (e.capital) return false; // capital entering the fund (tranche, gas from BloFin): an acquisition at market value
  if (e.proto) return false; // into or out of a protocol: it leaves the NAV and comes back at its value of each moment
  if (e.pairIns) return e.pairIns.every((i) => grp(i.ins[0]?.[0]) === grp(e.outs[0]?.[0]));
  const p = e.pairOut;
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
    const move = isMove(e);
    if (move) { // units a bridge kept: they leave the position at market value (the bridge's cost is counted apart)
      const r = bridgeResult(e);
      if (r?.lost && isSpotGroup(r.g)) {
        const p = P(r.g), avg = p.qty > 0 ? p.cost / p.qty : 0, n = Math.min(r.lost, p.qty), gain = -r.usd - avg * n;
        p.realized += gain; p.qty -= n; p.cost -= avg * n; addDay(e.t, r.g, gain);
      }
    }
    const { ins, outs } = move ? { ins: [], outs: [] } : netSides(legValues(e));
    const trade = e.type === 'swap' || (e.type === 'out' && !!e.pairIns); // a bridge into another token is a sale
    for (const [k, q, bv] of ins) {
      const g = grp(k); if (!isSpotGroup(g)) continue;
      const p = P(g); p.qty += q; p.cost += bv; p.boughtQty += q; p.spent += bv; if (trade || e.pairOut) p.buys++;
      p.first ??= e.t; p.last = e.t;
    }
    for (const [k, q, bv] of outs) {
      const g = grp(k); if (!isSpotGroup(g)) continue;
      const p = P(g); const avg = p.qty > 0 ? p.cost / p.qty : 0, n = Math.min(q, p.qty);
      // whatever leaves for good realizes its result: a sale at what was paid for it, a withdrawal or a deposit in a
      // protocol at its value that moment (the same value those are counted at in the contributions and in "otros")
      p.realized += bv - avg * n; addDay(e.t, g, bv - avg * n);
      if (bv > 0) { p.soldQty += q; p.received += bv; if (trade) p.sells++; }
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
    const total = p.realized + unreal, left = avg != null ? avg * qtyNow : 0, unpriced = left >= 1 && now.some((h) => h.unpriced);
    if (p.spent < 1 && p.received < 1 && valNow < 1) continue; // airdrops / dust
    out.push({
      g: p.g, status: valNow >= 1 ? 'abierta' : unpriced ? 'sin precio' : left >= 1 ? 'abierta' : 'cerrada', unpriced, qty: qtyNow, val: valNow,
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
  const cur = {}, noPrice = new Set(holdings.filter((h) => h.unpriced).map((h) => h.key));
  for (const h of holdings) { const g = grp(h.key); if (isSpotGroup(g)) cur[h.key] = (cur[h.key] || 0) + h.qty; }
  const deltas = [];
  const flows = {}; // day -> group -> net book value added (buys/entries minus sells/exits)
  for (const e of events) {
    if (e.ignored || e.type === 'perp') continue;
    for (const [k, q] of e.ins) if (isSpotGroup(grp(k))) deltas.push([e.t, k, q]);
    for (const [k, q] of e.outs) if (isSpotGroup(grp(k))) deltas.push([e.t, k, -q]);
    if (e.feeNative && e.feeKey && isSpotGroup(grp(e.feeKey))) deltas.push([e.t, e.feeKey, -e.feeNative]);
    const d = dayKey(e.t);
    // same-token moves: no value enters or leaves the position, except the units a bridge kept, counted in bridgeBy
    if (isMove(e)) { const r = bridgeResult(e); if (r?.lost && isSpotGroup(r.g)) (flows[d] ||= {})[r.g] = (flows[d][r.g] || 0) + r.usd; continue; }
    const { ins, outs } = legValues(e);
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
      const px = i === ends.length - 1 ? PX[k]?.px : noPrice.has(k) && !hasHistory(k) ? 0 : pxAt(k, T);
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
      const s = (byCoin[`${f.wallet || ''}|${f.coin}`] ||= { coin: f.coin, size: 0, entry: 0 });
      const signed = f.side === 'B' ? f.sz : -f.sz, after = s.size + signed;
      if (s.size === 0 || Math.sign(after) === Math.sign(s.size) && Math.abs(after) > Math.abs(s.size)) s.entry = (s.entry * Math.abs(s.size) + f.px * f.sz) / Math.abs(after);
      else if (after !== 0 && Math.sign(after) !== Math.sign(s.size)) s.entry = f.px;
      s.size = Math.abs(after) < 1e-9 ? 0 : after;
    }
    for (const s of Object.values(byCoin)) { const { coin } = s; if (!s.size) continue; const m = perpMarks(coin, T); if (m) per[name(coin)] = (per[name(coin)] || 0) + s.size * (m - s.entry); }
    return per;
  };
  const unrealPer = ends.map((T, i) => unrealAt(T, i === ends.length - 1));
  const sumv = (o) => Object.values(o).reduce((a, x) => a + x, 0);
  const unreal = unrealPer.map(sumv);
  days.forEach((d, i) => { for (const c of new Set([...Object.keys(unrealPer[i]), ...Object.keys(i ? unrealPer[i - 1] : {})])) addCoin(d, c, (unrealPer[i][c] || 0) - ((i ? unrealPer[i - 1][c] : 0) || 0)); });

  // bridge costs: what was lost between leaving one wallet/network and arriving at another (same token or dollars)
  const bridgeBy = {}, variosBy = {};
  for (const e of events) {
    const d = dayKey(e.t), stable = (l) => l.reduce((a, [k, x]) => a + (isStableGroup(grp(k)) ? x : 0), 0);
    // in the NAV and not a contribution: rewards, and dollars from an unknown address
    if (e.type === 'in' && (e.income || e.unknown)) variosBy[d] = (variosBy[d] || 0) + (e.income ? e.usd || 0 : stable(e.ins));
    if (e.ignored) continue;
    const r = bridgeResult(e); if (r) bridgeBy[d] = (bridgeBy[d] || 0) + r.usd;
    if (e.type === 'swap' && [...e.ins, ...e.outs].every(([k]) => isStableGroup(grp(k)))) bridgeBy[d] = (bridgeBy[d] || 0) + stable(e.ins) - stable(e.outs); // USDC → USDT: what the exchange kept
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
    let otros = (bridgeBy[d] || 0) + (protoBy[d] || 0) + (variosBy[d] || 0);
    const ingreso = entryCosts[d] || 0; // on-ramp fee of a tranche and what stayed in BloFin
    const total = perps.total + tok + otros + ingreso;
    acc += total;
    // the last day absorbs the remainder so the days add up to the total PnL. A small one (gas paid in stablecoins,
    // rounding) goes to "otros"; a larger one is kept apart as "ajuste" so it never passes for a bridge or fee cost.
    let ajuste = 0;
    if (i === days.length - 1 && pnlTotal != null) { const rem = pnlTotal - acc; if (Math.abs(rem) <= 25) otros += rem; else ajuste = rem; }
    const byMarket = Object.fromEntries(Object.entries(coinBy[d] || {}).filter(([, v]) => Math.abs(v) >= 0.5).map(([c, v]) => [c, r2(v)]));
    out[d] = { total: r2(perps.total + tok + otros + ingreso + ajuste), ingreso: r2(ingreso), ajuste: r2(ajuste), perps: { realized: r2(perps.realized), funding: r2(perps.funding), unrealized: r2(perps.unrealized), total: r2(perps.total), byMarket }, tokens, otros: r2(otros), puentes: r2(bridgeBy[d] || 0), proto: r2(protoBy[d] || 0), varios: r2(variosBy[d] || 0) };
  });
  return out;
}
