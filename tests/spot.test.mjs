// Average cost, sales, bridges and missing prices. Every expected number is worked out by hand in the comment above it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { prices, at, swap, move, hold } from './fixtures.mjs';
import { tokenPositions, dailyBreakdown } from '../collector/lib/pnl.mjs';
import { pairMoves } from '../collector/lib/pairs.mjs';

const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} esperado ${b}, dio ${a}`);
const check = (p, want) => { assert.ok(p, 'falta la posición'); for (const [k, v] of Object.entries(want)) typeof v === 'number' ? near(p[k], v, k + ':') : assert.equal(p[k], v, k); };
const pos = (events, held, g = 'X') => tokenPositions(events, held).find((p) => p.g === g);
// the days of a story and their parts, the way the collector asks for them
const days = (events, holdings, now) => dailyBreakdown({ events, holdings, day0: at(0), now, perpFills: [], funding: [], perpMarks: () => null, openPerps: [], pnlTotal: null });
const sum = (o, f) => Object.values(o).reduce((a, b) => a + f(b), 0);

test('costo promedio: dos compras a distinto precio', () => {
  prices({ X: [[-1, 100], [1, 200], [5, 250]] });
  // 10 at 100 + 30 at 200 = 7.000 / 40 = 175; at 250 the gain is 75 × 40
  check(pos([swap('A', 0, '1000 USDC', '10 X'), swap('A', 1, '6000 USDC', '30 X')], hold('A', '40 X')), { avgCost: 175, spent: 7000, realized: 0, unreal: 3000, total: 3000, buys: 2 });
});

test('venta parcial: realiza contra el promedio y no cambia el costo', () => {
  prices({ X: [[-1, 100], [1, 200], [2, 300], [5, 250]] });
  // average 150; sells 5 at 300 → 5 × 150 = 750; the 15 left still cost 150 → 1.500 open
  check(pos([swap('A', 0, '1000 USDC', '10 X'), swap('A', 1, '2000 USDC', '10 X'), swap('A', 2, '5 X', '1500 USDC')], hold('A', '15 X')), { avgCost: 150, realized: 750, unreal: 1500, total: 2250, avgExit: 300, sells: 1 });
});

test('vender todo a pérdida y volver a entrar: el costo empieza de cero', () => {
  prices({ X: [[-1, 100], [2, 80], [5, 50]] });
  // −20 × 10 = −200 realized; then 4 at 50
  check(pos([swap('A', 0, '1000 USDC', '10 X'), swap('A', 2, '10 X', '800 USDC'), swap('A', 5, '200 USDC', '4 X')], hold('A', '4 X')), { avgCost: 50, realized: -200, unreal: 0, total: -200 });
});

test('cambiar un token por otro: el resultado del primero queda en el primero', () => {
  prices({ X: [[-1, 20], [5, 30]], Y: [[-1, 50], [8, 60]] });
  const ev = [swap('A', 0, '200 USDC', '10 X'), swap('A', 6, '10 X', '6 Y')], h = hold('A', '6 Y');
  check(pos(ev, h), { realized: 100, status: 'cerrada' }); // 10 × (30 − 20)
  check(pos(ev, h, 'Y'), { avgCost: 50, unreal: 60 }); // paid 300 for 6; now 60 each
});

test('envolver un token (WX ↔ X) no es una venta ni cambia el costo', () => {
  prices({ X: [[-1, 20], [5, 30]], WX: [[-1, 20], [5, 30]] });
  check(pos([swap('A', 0, '200 USDC', '10 X'), swap('A', 6, '10 X', '10 WX')], hold('A', '10 WX')), { avgCost: 20, realized: 0, unreal: 100, total: 100, buys: 1, sells: 0, spent: 200 });
});

test('gas pagado en el token: sale de la posición a su costo, también en un puente', () => {
  prices({ X: [[-1, 20]] });
  const gas = { feeNative: 0.5, feeKey: 'A|X' };
  const ev = [swap('A', 0, '200 USDC', '10 X'), { ...move.out('A', 1, '100 USDC'), ...gas }, move.in('B', 1.1, '100 USDC')];
  pairMoves(ev);
  check(pos(ev, hold('A', '9.5 X')), { avgCost: 20, realized: -10, unreal: 0, total: -10 });
});

test('puente del mismo token: no es una venta; lo que se queda el puente es costo de puente', () => {
  prices({ X: [[-1, 20], [5, 30]] });
  // 10 at 20; the bridge keeps 0,2 when X is worth 30 (cost 6); sells the 9,8 left at 30 for 294. Result: 294 − 200 = 94
  const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '10 X'), move.in('B', 6.1, '9.8 X'), swap('B', 7, '9.8 X', '294 USDC')];
  pairMoves(ev);
  assert.ok(ev[1].internal && ev[2].internal);
  const p = pos(ev, []), d = days(ev, [], at(8));
  check(p, { realized: 100, status: 'cerrada', sells: 1 });
  near(sum(d, (b) => b.puentes), -6, 'puentes');
  near(p.total + sum(d, (b) => b.puentes), 94, 'total');
  near(sum(d, (b) => b.total), 94, 'días'); // the bridge's cost is counted once, not in the token and again in bridges
});

test('después de un puente que se quedó con unidades, una compra nueva tiene su propio costo', () => {
  prices({ X: [[-1, 20], [7, 100]] });
  const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 1, '10 X'), move.in('B', 1.1, '9.8 X'), swap('B', 2, '9.8 X', '196 USDC'), swap('A', 7, '100 USDC', '1 X')];
  pairMoves(ev);
  check(pos(ev, hold('A', '1 X')), { avgCost: 100, unreal: 0 });
});

test('puente que cambia el activo: es una venta por lo que llegó', () => {
  prices({ X: [[-1, 20], [5, 30]] });
  // 10 X bought for 200, worth 300 when they leave, arrive as 298 USDC → +98
  const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '10 X'), move.in('B', 6.1, '298 USDC')];
  pairMoves(ev);
  check(pos(ev, []), { realized: 98, total: 98, received: 298, sells: 1, status: 'cerrada' });
  near(sum(days(ev, [], at(8)), (b) => b.total), 98, 'días');
});

test('puente que llega como otro token: ese token cuesta lo que salió', () => {
  prices({ X: [[-1, 20]] });
  const ev = [move.out('A', 0, '200 USDC'), move.in('B', 0.1, '9.9 X')];
  pairMoves(ev);
  check(pos(ev, hold('B', '9.9 X')), { spent: 200, avgCost: 200 / 9.9, unreal: -2 });
});

test('puente entre dos tokens: la ganancia queda en el que salió y el costo en el que llegó', () => {
  prices({ X: [[-1, 20], [5, 30]], Y: [[-1, 50]] });
  const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '10 X'), move.in('B', 6.1, '5.9 Y')];
  pairMoves(ev);
  const h = hold('B', '5.9 Y');
  check(pos(ev, h), { realized: 100 });
  check(pos(ev, h, 'Y'), { spent: 300, unreal: -5 }); // worth 295
});

test('puente que llega en partes: suma lo mismo que salió, y una sola salida', () => {
  prices({ X: [[-1, 20], [5, 30]] });
  const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '10 X'), move.in('B', 6.1, '100 USDC'), move.in('B', 6.3, '196 USDC')];
  pairMoves(ev);
  near(ev[2].pairUsd + ev[3].pairUsd, 300, 'partes');
  check(pos(ev, []), { realized: 96, received: 296, sells: 1 });
});

test('puentes: dos de valor parecido van cada uno con el suyo, y un aporte o un retiro no se toman por puente', () => {
  prices({});
  const [o1, i1, o2, i2] = [move.out('A', 0, '1000 USDC'), move.in('B', 0.1, '995 USDC'), move.out('A', 2, '1002 USDC'), move.in('B', 2.1, '1000 USDC')];
  const late = move.out('A', 10, '500 USDC'), far = move.in('B', 70, '500 USDC'), other = move.in('B', 11, '450 USDC'), same = move.in('A', 10.5, '500 USDC');
  pairMoves([o1, i1, o2, i2, late, far, other, same]);
  assert.equal(i1.pairOut, o1); assert.equal(i2.pairOut, o2);
  for (const e of [late, far, other, same]) assert.ok(!e.internal); // 60 h later, 10% less, or back on the same wallet
});

test('retiro de tokens: la ganancia de lo que salió queda realizada', () => {
  prices({ X: [[-1, 20], [5, 30]] });
  // NAV 150, contributions 200 − 150 = 50 → result 100, all of it from X
  check(pos([swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '5 X')], hold('A', '5 X')), { avgCost: 20, realized: 50, unreal: 50, total: 100, sells: 0 });
});

test('token sin precio: cuenta como 0, se ve como "sin precio" y muestra la pérdida que ya descontó el NAV', () => {
  prices({ Z: null });
  const ev = [swap('A', 0, '500 USDC', '5 Z')], h = hold('A', '5 Z');
  check(pos(ev, h, 'Z'), { status: 'sin precio', unpriced: true, qty: 5, val: 0, avgCost: 100, unreal: -500, total: -500 });
  near(sum(days(ev, h, at(30)), (b) => b.total), -500, 'días');
});

test('token que se fue a casi cero: sigue abierto y muestra la pérdida', () => {
  prices({ X: [[-1, 100], [5, 0.01]] });
  check(pos([swap('A', 0, '1000 USDC', '10 X')], hold('A', '10 X')), { status: 'abierta', unreal: -999.9, unpriced: false });
});

test('centavos que quedan de una venta: posición cerrada', () => {
  prices({ X: [[-1, 100]] });
  check(pos([swap('A', 0, '1000 USDC', '10 X'), swap('A', 1, '9.999 X', '999.9 USDC')], hold('A', '0.001 X')), { status: 'cerrada', realized: 0 });
});

test('los días suman el resultado total', () => {
  prices({ X: [[-1, 100], [20, 130], [44, 90], [70, 120]] });
  const ev = [swap('A', 0, '1000 USDC', '10 X'), swap('A', 21, '4 X', '520 USDC'), swap('A', 45, '180 USDC', '2 X')], h = hold('A', '8 X');
  const p = pos(ev, h); // cost 600 + 180 = 780 for 8; realized 4 × 30; open 8 × 120 − 780
  check(p, { avgCost: 97.5, realized: 120, unreal: 180, total: 300 });
  near(sum(days(ev, h, at(71)), (b) => b.total), 300, 'días');
});

test('puente que llega parte como el mismo token y parte en dólares, en cualquier orden', () => {
  prices({ X: [[-1, 20], [5, 30]] });
  // 10 X (300) arrive as 5 X (150) and 148 USDC. Result: 5 × 30 + 148 − 200 = 98
  for (const [a, b] of [[6.1, 6.2], [6.2, 6.1]]) {
    const ev = [swap('A', 0, '200 USDC', '10 X'), move.out('A', 6, '10 X'), move.in('B', a, '5 X'), move.in('B', b, '148 USDC')], h = hold('B', '5 X');
    pairMoves(ev);
    const d = days(ev, h, at(8));
    near(pos(ev, h).total + sum(d, (x) => x.puentes), 98, 'total', 0.01); near(sum(d, (x) => x.total), 98, 'días', 0.01); near(pos(ev, h).avgCost, 20, 'costo');
  }
});

test('token depositado en un protocolo y devuelto: se cuenta una vez, y las partes suman', () => {
  prices({ X: [[-1, 20], [5, 30], [9, 40]] });
  const P = { internal: true, proto: true }, buy = swap('A', 0, '200 USDC', '10 X'), dep = move.out('A', 6, '10 X', P);
  let d = days([buy, dep], [], at(8)); // inside the protocol it is not in the NAV: −200 until it comes back
  check(pos([buy, dep], []), { realized: 100, status: 'cerrada', sells: 0 });
  near(sum(d, (b) => b.proto), -300, 'protocolo'); near(sum(d, (b) => b.total), -200, 'días');
  const ev = [buy, dep, move.in('A', 10, '10 X', P)], h = hold('A', '10 X'); d = days(ev, h, at(12)); // back, worth 400: +200
  near(pos(ev, h).total + sum(d, (b) => b.proto), 200, 'total'); near(sum(d, (b) => b.total), 200, 'días');
});

test('recompensas y cambios entre stables: tienen nombre, no quedan sin explicar', () => {
  prices({ X: [[-1, 20]] });
  const d = days([move.in('A', 0, '300 USDC', { income: true }), move.in('A', 0.5, '2 X', { income: true }), swap('A', 1, '100 USDC', '99.5 USDT')], hold('A', '2 X'), at(8));
  near(sum(d, (b) => b.varios), 340, 'recompensas'); near(sum(d, (b) => b.puentes), -0.5, 'cambio entre stables'); near(sum(d, (b) => b.total), 339.5, 'días');
});

// Random stories against an independent count: what the fund holds at the end × price − what was put in. Whatever happened
// in between, the parts (tokens, bridges, protocols) and the days have to add up to that.
test('300 historias al azar: las partes y los días suman NAV − aportes', () => {
  let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, pick = (l) => l[Math.floor(rnd() * l.length)];
  for (let n = 0; n < 300; n++) {
    const walk = (p) => Array.from({ length: 12 }, (_, i) => [i * 10 - 1, (p *= 0.8 + 0.45 * rnd())]), X = walk(20);
    const PXS = { X, WX: X, Y: walk(50) }; prices(PXS);
    const px = (s, h) => (s === 'USDC' ? 1 : PXS[s].filter(([t]) => t <= h).pop()[1]);
    const bal = { 'A USDC': 10000 }, ev = [move.in('A', 0, '10000 USDC', { internal: true, capital: 'x' })]; let put = 10000;
    const add = (net, s, q) => { bal[`${net} ${s}`] = (bal[`${net} ${s}`] || 0) + q; }, story = [];
    for (let i = 1; i <= 14; i++) {
      const own = Object.entries(bal).filter(([, q]) => q > 0.01); if (!own.length) break;
      const h = i * 8, [from, have] = pick(own), [net, s] = from.split(' '), q = have * pick([0.25, 0.5, 1]), usd = q * px(s, h), k = pick(['swap', 'swap', 'bridge', 'bridge', 'pieces', 'withdraw', 'protocol', 'wrap']);
      const other = net === 'A' ? 'B' : 'A', to = pick(['USDC', 'X', 'Y']); story.push(`${h}h ${k} ${q} ${s} ${net} → ${to}`);
      if (usd < 60) continue;
      if (k === 'swap' && to !== s && !(s === 'WX' && to === 'X')) { const g = usd * 0.997 / px(to, h); ev.push(swap(net, h, `${q} ${s}`, `${g} ${to}`)); add(net, s, -q); add(net, to, g); }
      if (k === 'wrap' && s === 'X') { ev.push(swap(net, h, `${q} X`, `${q} WX`)); add(net, 'X', -q); add(net, 'WX', q); }
      if (k === 'bridge' || k === 'pieces') { // up to 1% stays in the bridge; it may deliver another token, or two different ones
        const got = k === 'pieces' ? [[to, 0.5], [pick(['USDC', s]), 0.49]] : [[pick([s, to]), 0.99]];
        const group = [move.out(net, h, `${q} ${s}`), ...got.map(([t, f], j) => move.in(other, h + 0.1 * (j + 1), `${usd * f / px(t, h)} ${t}`))];
        pairMoves(group); assert.ok(group.every((e) => e.internal), 'puente sin emparejar'); ev.push(...group); add(net, s, -q); for (const [t, f] of got) add(other, t, usd * f / px(t, h));
      }
      if (k === 'withdraw') { ev.push(move.out(net, h, `${q} ${s}`)); add(net, s, -q); put -= usd; }
      if (k === 'protocol') { const P = { internal: true, proto: true }; ev.push(move.out(net, h, `${q} ${s}`, P), move.in(net, h + 3, `${q * 1.02} ${s}`, P)); add(net, s, q * 0.02); }
      const gas = Object.entries(bal).find(([a, b]) => /X|Y/.test(a) && b > 0.1); // any transaction may pay gas in a token
      if (gas && rnd() < 0.5) { const [gn, gs] = gas[0].split(' '); ev.push({ t: at(h + 4), net: gn, wallet: 'w', type: 'fee', ins: [], outs: [], usd: 0, feeNative: 0.01, feeKey: `${gn}|${gs}` }); add(gn, gs, -0.01); }
    }
    const H = Object.entries(bal).filter(([, q]) => q > 1e-9), nav = H.reduce((a, [k, q]) => a + q * px(k.split(' ')[1], 130), 0), h = H.flatMap(([k, q]) => { const [net, s] = k.split(' '); return hold(net, `${q} ${s}`); });
    const d = days(ev, h, at(130)), parts = tokenPositions(ev, h).reduce((a, p) => a + p.total, 0) + sum(d, (b) => b.puentes + b.proto + b.varios), msg = `historia ${n}:\n${story.join('\n')}\n`;
    near(parts, nav - put, msg + 'partes', 0.2); near(sum(d, (b) => b.total), nav - put, msg + 'días', 0.2); // each day is rounded to cents
  }
});
