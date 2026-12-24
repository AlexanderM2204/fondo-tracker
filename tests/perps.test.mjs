// Perps rebuilt from fills, and the Hyperliquid account walked back. Expected numbers worked out by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { at, fill, prices } from './fixtures.mjs';
import { closedPositions, hyperliquidBack, hyperliquidWallet } from '../collector/lib/hyperliquid.mjs';
import { dailyBreakdown } from '../collector/lib/pnl.mjs';

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ''} esperado ${b}, dio ${a}`);
const check = (p, want) => { for (const [k, v] of Object.entries(want)) typeof v === 'number' ? near(p[k], v, k + ':') : assert.equal(p[k], v, k); };
const pay = (h, usdc, o = {}) => ({ t: at(h), coin: 'BTC', wallet: 'w', usdc, ...o });

test('long con dos cierres: salida promedio, fees y funding', () => {
  // 2 at 100; closes 1 at 120 (+20) and 1 at 90 (−10); fees 3; funding −3 → net 4
  const { closed, openSince } = closedPositions([fill(0, 'B', 2, 100, 0, 0, 1), fill(1, 'A', 1, 120, 2, 20, 1), fill(2, 'A', 1, 90, 1, -10, 1)], [pay(0.5, -3)], {});
  assert.equal(closed.length, 1); assert.deepEqual(openSince, {});
  check(closed[0], { side: 'long', size: 2, entry: 100, exit: 105, gross: 10, fees: 3, funding: -3, net: 4 });
});

test('short ganador: la entrada es el promedio de las dos ventas', () => {
  // sells 1 at 100 and 1 at 110 → entry 105; buys 2 at 95 → +20
  const { closed } = closedPositions([fill(0, 'A', 1, 100, 0, 0, 1), fill(1, 'A', 1, 110, -1, 0, 1), fill(2, 'B', 2, 95, -2, 20, 2)], [pay(1.5, 5)], {});
  check(closed[0], { side: 'short', entry: 105, exit: 95, gross: 20, fees: 4, funding: 5, net: 21 });
});

test('dar vuelta de long a short: dos posiciones, y la comisión se reparte', () => {
  // the fill of 5 closes 2 and opens a short of 3: its fee of 5 is split 2 and 3
  const { closed } = closedPositions([fill(0, 'B', 2, 100, 0, 0, 1), fill(1, 'A', 5, 120, 2, 40, 5), fill(2, 'B', 3, 110, -3, 30, 3)], [pay(0.5, -3), pay(1.5, 2)], {});
  check(closed.find((p) => p.side === 'long'), { size: 2, gross: 40, fees: 3, funding: -3, net: 34 });
  check(closed.find((p) => p.side === 'short'), { size: 3, entry: 120, exit: 110, gross: 30, fees: 6, funding: 2, net: 26 });
});

test('cierre parcial: fila propia, y las filas suman lo realizado', () => {
  const F = [fill(0, 'B', 2, 100, 0, 0, 1), fill(1, 'A', 1, 120, 2, 20, 1), fill(0, 'B', 1, 10, 0, 0, 2, { coin: 'ETH' })], U = [pay(0.5, -3)];
  const { closed, openSince } = closedPositions(F, U, {});
  check(closed[0], { partial: true, size: 1, net: 15 });
  const rows = closed.reduce((a, p) => a + p.net, 0) + Object.values(openSince).reduce((a, o) => a + o.notInRows, 0);
  near(rows, 20 - 4 - 3); // closed result − every fee (1 + 1 + 2) − funding; ETH, still open, has only paid its fee
});

test('dos wallets en el mismo mercado: dos posiciones, cada una con lo suyo', () => {
  const v = { wallet: 'v' };
  const F = [fill(0, 'B', 2, 100, 0, 0, 1), fill(0.5, 'B', 3, 100, 0, 0, 1, v), fill(1, 'A', 2, 120, 2, 40, 1), fill(2, 'A', 3, 90, 3, -30, 1, v)];
  const { closed } = closedPositions(F, [pay(0.7, -1), pay(0.7, -2, v)], {});
  check(closed.find((p) => p.size === 2), { gross: 40, fees: 2, funding: -1, net: 37 });
  check(closed.find((p) => p.size === 3), { gross: -30, fees: 2, funding: -2, net: -34 });
});

test('por día: lo realizado más el cambio de lo abierto da el resultado', () => {
  prices({});
  // day 1 buys 2 at 100, ends at 110 (+20 open, −1 fee); day 2 closes 1 at 120 (+20, −1), ends at 130 (+30 open); funding −4
  const mark = (t) => (t < at(20) ? 110 : 130), F = [fill(0, 'B', 2, 100, 0, 0, 1), fill(24, 'A', 1, 120, 2, 20, 1)];
  const d = Object.values(dailyBreakdown({ events: [], holdings: [], day0: at(0), now: at(26), perpFills: F, funding: [pay(25, -4)], perpMarks: (_c, t) => mark(t), openPerps: [{ coin: 'BTC', pnl: 30 }], pnlTotal: null }));
  near(d[0].total, 19); near(d[1].total, 20 - 1 - 4 + 10); near(d[0].total + d[1].total, 44);
});

test('cuenta hacia atrás: antes del primer movimiento da cero', () => {
  // deposits 1.000, buys 2 at 100 (fee 1), sells 1 at 120 (fee 1), funding −4; BTC now at 130: 1.000 − 2 − 4 + 20 + 30 = 1.044
  const F = [fill(1, 'B', 2, 100, 0, 0, 1), fill(2, 'A', 1, 120, 2, 20, 1)], mark = (_c, t) => (t < at(2) ? 110 : 130);
  const back = hyperliquidBack({ usdNow: 1044, open: [{ coin: 'BTC', side: 'long', size: 1, mark: 130 }], fills: F, funding: [pay(3, -4)], usdcMoves: [[at(0), 1000]] }, mark);
  near(back(at(4)), 1044); near(back(at(1.5)), 1000 - 1 + 20); near(back(at(0.5)), 1000); near(back(at(-1)), 0);
});

test('lectura por páginas: no pierde pagos ni operaciones del mismo instante', async () => {
  // 3 markets pay funding at the same moment and a page holds 500: the page ends in the middle of one of those moments
  const all = Array.from({ length: 1100 }, (_, i) => ({ time: at(Math.floor(i / 3)), hash: '0x', delta: { type: 'funding', coin: 'C' + (i % 3), usdc: '-1', szi: '1' } }));
  // and one order that fills 2.500 times, 7 fills per millisecond
  const fills = Array.from({ length: 2500 }, (_, i) => ({ time: at(0) + Math.floor(i / 7), coin: 'BTC', px: '1', sz: '1', side: 'B', startPosition: String(i), dir: 'Open Long', closedPnl: '0', fee: '0', feeToken: 'USDC', tid: i + 1, oid: 1, hash: '0x' }));
  const real = globalThis.fetch, realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (f, _ms, ...a) => realTimeout(f, 0, ...a);
  globalThis.fetch = async (_u, o) => {
    const b = JSON.parse(o.body), from = (l, n) => l.filter((x) => x.time >= b.startTime).slice(0, n);
    const r = { userFunding: () => from(all, 500), userFillsByTime: () => from(fills, 2000), perpDexs: () => [null], clearinghouseState: () => ({}), spotClearinghouseState: () => ({}), delegatorSummary: () => ({}), userAbstraction: () => 'default' }[b.type];
    return new Response(JSON.stringify(r ? r() : []));
  };
  try {
    const out = await hyperliquidWallet({ id: 'w', address: '0x' + 'a'.repeat(40) }, {}, new Set());
    assert.equal(out.funding.length, 1100); assert.equal(out.fills.length, 2500);
  } finally { globalThis.fetch = real; globalThis.setTimeout = realTimeout; }
});

test('funding viejo agrupado por día: no se suma encima de los pagos por hora que ya estaban', async () => {
  // Hyperliquid returns the payments of the last days one by one and the older ones as one row per day and market, dated
  // at 00:00 UTC of that day. A long held for 14 days, from day 0 at 05:00; −1 every hour; the first 10 days come grouped.
  const D = 864e5, H = 3600e3, d0 = Date.parse('2026-12-01T00:00:00Z'), open = d0 + 5 * H - 30 * 60e3, cut = d0 + 10 * D;
  const hours = Array.from({ length: 14 * 24 - 5 }, (_, i) => d0 + (5 + i) * H + 40), total = -hours.length;
  const row = (time, usdc, nSamples) => ({ time, hash: '0x', delta: { type: 'funding', coin: 'BTC', usdc: String(usdc), szi: '1', nSamples } });
  const grouped = Array.from({ length: 10 }, (_, i) => { const n = hours.filter((t) => Math.floor((t - d0) / D) === i).length; return row(d0 + i * D, -n, n); });
  const all = [...grouped, ...hours.filter((t) => t >= cut).map((t) => row(t, -1, null))];
  const fills = [{ time: open, coin: 'BTC', px: '100', sz: '1', side: 'B', startPosition: '0', dir: 'Open Long', closedPnl: '0', fee: '0', feeToken: 'USDC', tid: 1, oid: 1, hash: '0x' }, { time: d0 + 14 * D, coin: 'BTC', px: '100', sz: '1', side: 'A', startPosition: '1', dir: 'Close Long', closedPnl: '0', fee: '0', feeToken: 'USDC', tid: 2, oid: 2, hash: '0x' }];
  const saved = (ts) => Object.fromEntries(ts.map((t) => [`${t}|BTC`, { t, coin: 'BTC', usdc: -1, szi: 1 }]));
  const state = (funding, whole) => ({ w: { fills: {}, funding, ledger: {}, lastFill: 0, lastFunding: Math.max(...hours), lastLedger: 0, lev: {}, ...(whole ? { whole } : {}) } });
  const doubled = Object.fromEntries(grouped.map((x) => [`${x.time}|BTC`, { t: x.time, coin: 'BTC', usdc: +x.delta.usdc, szi: 1 }]));
  const cases = {
    'primera lectura': {},
    'estado de la versión vieja': state(saved(hours)),
    'estado del 24/12, ya sumado dos veces': state({ ...saved(hours), ...doubled }, { fills: 1, funding: 1, ledger: 1 }),
    'faltaban dos pagos viejos': state(saved(hours.filter((_, i) => i !== 30 && i !== 100))),
  };
  const real = globalThis.fetch, realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (f, _ms, ...a) => realTimeout(f, 0, ...a);
  globalThis.fetch = async (_u, o) => {
    const b = JSON.parse(o.body), from = (l) => l.filter((x) => x.time >= b.startTime).slice(0, 500);
    const r = { userFunding: () => from(all), userFillsByTime: () => from(fills), perpDexs: () => [null], clearinghouseState: () => ({}), spotClearinghouseState: () => ({}), delegatorSummary: () => ({}), userAbstraction: () => 'default' }[b.type];
    return new Response(JSON.stringify(r ? r() : []));
  };
  try {
    for (const [name, st] of Object.entries(cases)) for (const run of [1, 2]) {
      const out = await hyperliquidWallet({ id: 'w', address: '0x' + 'a'.repeat(40) }, st, new Set());
      near(out.funding.reduce((a, f) => a + f.usdc, 0), total, `${name}, corrida ${run}: funding total`);
      near(closedPositions(out.fills, out.funding, {}).closed[0].net, total, `${name}, corrida ${run}: fila cerrada`);
    }
  } finally { globalThis.fetch = real; globalThis.setTimeout = realTimeout; }
});
