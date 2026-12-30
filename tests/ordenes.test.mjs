// Jupiter limit orders on Solana, end to end: placing or cancelling one is not a movement, what is in it still counts, and
// a fill is a sale (29/12: an order was read as a withdrawal). tests/fake/orders.mjs has the story and the sums.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCollector } from './fake/run.mjs';
import { EXPECT, PASSWORD, WALLETS, NOW } from './fake/story.mjs';
import { SOLW, VAULT } from './fake/orders.mjs';
import { encryptJSON, decryptJSON } from '../collector/crypto.mjs';

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.02, `${msg}: esperado ${b}, dio ${a}`);
const WALLETS_JSON = JSON.stringify([...WALLETS, { id: 'sol', label: 'Solana', address: SOLW, type: 'solana' }]);
const inDir = (f) => async () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-')); try { await f((n, env = {}) => runCollector(d, { WALLETS_JSON, FAKE_SOL: String(n), ...env }), path.join(d, 'state.enc.json')); } finally { fs.rmSync(d, { recursive: true, force: true }); } };
// qty of IMG, realized, dollars on Solana
const check = (r, { qty, realized, usdc }, msg) => {
  assert.equal(r.code, 0, r.log); const d = r.data, p = d.positions.find((x) => x.g === 'IMG'), sol = usdc + qty * 6;
  near(d.nav, EXPECT.nav + sol, msg + ' NAV'); near(d.aportes, EXPECT.aportes + 1000, msg + ' aportes');
  near(p.qty, qty, msg + ' cantidad'); near(p.avgCost, 5, msg + ' costo promedio'); near(p.realized, realized, msg + ' realizado'); near(p.unreal, qty, msg + ' sin realizar');
  near(d.pnlSplit.sinExplicar, 0, msg + ' sin explicar'); near(sol - 1000, realized + qty, msg + ' suma a mano');
  assert.doesNotMatch(r.log, /CONTROL \w+ \[(retiro|entrada-no-rastreada|salida-no-rastreada|ajuste-dia|protocolo)/, msg);
  assert.deepEqual(d.txs.filter((x) => x.net === 'Solana' && x.kind !== 'swap').map((x) => x.label), ['Entrada de capital · Tramo 2'], msg + ': la orden no es un movimiento');
  assert.ok(!r.log.includes(VAULT) && !r.log.includes(SOLW), 'direcciones en el log público');
};

test('orden limit: ponerla, sacarla y que se ejecute una parte', inDir(async (run) => {
  check(await run(5, { FRESH_START: '1' }), { qty: 50, realized: 50, usdc: 800 }, 'sacada');
  check(await run(6), { qty: 50, realized: 50, usdc: 800 }, 'puesta de nuevo');
  check(await run(7), { qty: 30, realized: 80, usdc: 930 }, 'ejecutada en parte, dólares en la bóveda');
  check(await run(8), { qty: 30, realized: 80, usdc: 930 }, 'dólares de vuelta');
  check(await run(9), { qty: 30, realized: 80, usdc: 930 }, 'resto sacado');
  check(await run(9), { qty: 30, realized: 80, usdc: 930 }, 'otra corrida');
}));

test('orden leída como retiro por la versión anterior: se repara sola, también el gráfico', inDir(async (run, file) => {
  const read = async () => decryptJSON(JSON.parse(fs.readFileSync(file, 'utf8')), PASSWORD), save = async (S) => fs.writeFileSync(file, JSON.stringify(await encryptJSON(S, PASSWORD)));
  assert.match((await run(4, { FRESH_START: '1' })).log, /retiro:Solana|CONTROL|Listo/); // the first order ever: its vault is not known yet
  let S = await read(); for (const g of Object.values(S.sol.sol.sigs)) delete g.back; delete S.sol.sol.vaults;
  const low = Date.parse('2026-12-18T12:10:00Z'), ok = Date.parse('2026-12-18T11:50:00Z');
  S.hourly.unshift([ok, 14900], [low, 14600]); await save(S);
  check(await run(5), { qty: 50, realized: 50, usdc: 800 }, 'reparada');
  S = await read(); assert.deepEqual(S.hourly.filter(([t]) => t < NOW - 864e5).map(([t]) => t), [ok]);
}));

test('tokens enviados a otra persona: siguen siendo un retiro, y lo que tenga esa persona no es del fondo', inDir(async (run, file) => {
  const r = await run(6, { FRESH_START: '1', FAKE_FRIEND: '1' }), S = await decryptJSON(JSON.parse(fs.readFileSync(file, 'utf8')), PASSWORD);
  assert.deepEqual(S.sol.sol.vaults, {}); near(r.data.nav, EXPECT.nav + 800, 'NAV'); assert.ok(r.data.flows.some((f) => f.usd < 0));
}));

test('token nuevo de Solana sin resumen en español: muestra la descripción automática', inDir(async (run) => {
  const r = await run(3, { FRESH_START: '1' }), t = r.data.tokens.find((x) => x.sym === 'IMG');
  assert.equal(t.desc, 'Make a game without coding.'); assert.equal(t.descAuto, true);
}));
