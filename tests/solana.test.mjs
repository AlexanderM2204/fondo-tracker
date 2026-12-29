// Solana when its public RPC is slow (29/12: 11 s per request, the time ran out and two new transactions were left unread,
// so the page was held and Alex emailed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ME, T0, clock, finish, slowSolana, solanaWallet, state } from './fake/solana.mjs';
import { settleAlerts, waitForReading } from '../collector/lib/checks.mjs';

test('RPC de Solana lento: las transacciones nuevas se leen igual en la misma corrida', async () => {
  clock.set(T0 + 105e3); // when that run got to Solana
  const S = state(), seen = slowSolana(11e3), t0 = clock.now;
  const r = await finish(solanaWallet({ id: 'sol', address: ME }, S, {}));
  assert.equal(S.pending.length, 0, 'quedaron sin leer'); assert.deepEqual(Object.keys(S.sigs).sort(), ['sig1', 'sig2']);
  assert.equal(r.unread, false); assert.equal(r.events.filter((e) => e.type === 'swap').length, 2);
  assert.ok(clock.now - t0 < 5 * 60e3, `tardó ${(clock.now - t0) / 1000} s`); assert.ok(seen.max <= 4, `${seen.max} pedidos a la vez`);
});

test('RPC de Solana caído: la corrida sabe que le falta leer', async () => {
  slowSolana(30e3, { dead: true });
  const r = await finish(solanaWallet({ id: 'sol', address: ME }, state(), {}));
  assert.equal(r.unread, true);
});

test('si falta leer una red, la página se frena igual pero el email espera una hora', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-')), 'alertas.json');
  const found = () => [{ id: 'salida-no-rastreada:Solana', level: 'grave', notifyAfter: 2, msg: '' }, { id: 'retiro:Solana', level: 'aviso', msg: '' }, { id: 'ajuste-dia', level: 'aviso', msg: '' }];
  let t = clock.now;
  const runs = (unread) => { let prev = { checks: {} }; return Array.from({ length: 7 }, () => { const v = settleAlerts(file, prev, waitForReading(found(), new Set(unread)), t += 600e3); prev = JSON.parse(fs.readFileSync(file, 'utf8')); assert.equal(v.grave, true); return v.notify; }); };
  assert.deepEqual(runs(['Solana']), [false, false, false, false, false, true, false]); // one email, on the 6th run
  assert.equal(runs([]).indexOf(true), 1); // everything was read: a real problem, emailed on the 2nd run as always
  assert.equal(runs(['Tron']).indexOf(true), 1); // what is missing is on another network
});
