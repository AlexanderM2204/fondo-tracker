// End to end: the real collector (collect.mjs, untouched) reads a made-up fund from a fake internet and its published,
// encrypted data is compared with answers worked out by hand (tests/fake/story.mjs explains each one).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCollector } from './fake/run.mjs';
import { EXPECT, EVM, HLW, PASSWORD } from './fake/story.mjs';
import { encryptJSON, decryptJSON } from '../collector/crypto.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.02, `${msg}: esperado ${b}, dio ${a}`);
const check = (o, want, name) => { assert.ok(o, 'falta ' + name); for (const [k, v] of Object.entries(want)) typeof v === 'number' ? near(o[k], v, `${name}.${k}`) : assert.equal(o[k], v, `${name}.${k}`); };
const verify = (d) => {
  for (const k of ['nav', 'aportes', 'pnl', 'capitalBruto', 'costosEntrada']) near(d[k], EXPECT[k], k);
  const P = Object.fromEntries(d.positions.map((p) => [p.g, p]));
  check(P.TOKA, EXPECT.toka, 'TOKA'); check(P.TOKB, EXPECT.tokb, 'TOKB'); near(P.ETH.total, EXPECT.ethTotal, 'ETH');
  const { total, ...perps } = EXPECT.perps; check(d.perpStats, perps, 'perps');
  check(d.pnlSplit, { perps: total, tokens: EXPECT.tokens, otros: EXPECT.otros, puentes: EXPECT.otros, sinExplicar: 0 }, 'partes');
  near(Object.values(d.daily).reduce((a, b) => a + b, 0), EXPECT.pnl, 'suma de los días');
  near(d.nets.reduce((a, n) => a + n.val, 0), EXPECT.nav, 'suma de las redes');
  near(d.wallets.reduce((a, w) => a + w.val, 0), EXPECT.nav, 'suma de las wallets');
};

test('fondo inventado: NAV, capital, PnL y cada parte dan lo calculado a mano', async () => {
  const r = await runCollector(dir, { FRESH_START: '1' });
  assert.equal(r.code, 0, r.log);
  verify(r.data);
  const w = r.data.warnings.join('\n');
  assert.match(w, /TOKB en Base no tiene precio/);
  assert.ok(!r.data.txs.some((x) => /no rastreada/.test(x.label)), 'todo movimiento tiene explicación (gas de aprobaciones y fallidas incluido)');
  for (const secret of [EVM, HLW, '13855', '13.855', '9800']) assert.ok(!r.log.includes(secret), 'el log es público: no puede mostrar ' + secret);
});

test('segunda corrida: los mismos números, sin contar nada dos veces', async () => {
  const r = await runCollector(dir);
  assert.equal(r.code, 0, r.log);
  verify(r.data);
});

for (const [name, env, check] of [
  ['se cae el precio de un token que el fondo tiene', { FAKE_NO_TOKA: '1' }, /CONTROL GRAVE \[sin-precio:Ethereum\]/],
  ['no se puede leer la cuenta de Hyperliquid', { FAKE_FAIL: 'clearinghouseState' }, /CONTROL GRAVE \[lectura-saldos\]/],
]) test(`${name}: no se publica y queda la última página buena`, async () => {
  const files = ['data.json', 'state.enc.json'].map((f) => path.join(dir, f)), before = files.map((f) => fs.readFileSync(f, 'utf8'));
  const r = await runCollector(dir, env);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, check);
  assert.match(r.log, /No se publica esta actualización/);
  assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before);
});

test('estado guardado por la versión anterior: se repara solo, y el gas que faltaba no aparece como un aporte de hoy', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-')), file = path.join(d, 'state.enc.json'), env = { FAKE_OPENING: '0.05' };
  try {
    // 0,05 ETH (150 USD) that were there before the history: a contribution on the first day
    const first = await runCollector(d, { ...env, FRESH_START: '1' });
    near(first.data.aportes, EXPECT.aportes + 150, 'aportes');
    // what the version before 24/12 left: no failed transactions, an opening balance short of the gas it did not read,
    // and a funding payment lost at the end of a page
    const S = await decryptJSON(JSON.parse(fs.readFileSync(file, 'utf8')), PASSWORD);
    delete S.gasRound; for (const c of Object.values(S.evm)) { delete c.failRound; for (const [h, t] of Object.entries(c.txs || {})) if (t.ok === false) delete c.txs[h]; }
    S.inferredIn['Ethereum|evm|Ethereum|native'][0].q -= 0.002;
    S.hl.hl.funding = {}; for (const x of Object.values(S.hl)) delete x.whole;
    fs.writeFileSync(file, JSON.stringify(await encryptJSON(S, PASSWORD)));
    const r = await runCollector(d, env);
    near(r.data.aportes, first.data.aportes, 'aportes'); near(r.data.pnl, first.data.pnl, 'PnL'); near(r.data.perpStats.funding, -4, 'funding');
    assert.deepEqual(r.data.flows.map((f) => [f.t, f.usd]), first.data.flows.map((f) => [f.t, f.usd]));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('funding que Hyperliquid ahora devuelve agrupado por día: se cuenta una vez y ningún control avisa', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-')), file = path.join(d, 'state.enc.json');
  try {
    const first = await runCollector(d, { FRESH_START: '1' });
    // the state of 24/12: the payment by hour, and the same one again as the total of its day
    const S = await decryptJSON(JSON.parse(fs.readFileSync(file, 'utf8')), PASSWORD), [f] = Object.values(S.hl.hl.funding), t = Math.floor(f.t / 864e5) * 864e5;
    S.hl.hl.funding[`${t}|${f.coin}`] = { t, coin: f.coin, usdc: f.usdc, szi: f.szi }; S.hl.hl.whole = { fills: 1, funding: 1, ledger: 1 };
    fs.writeFileSync(file, JSON.stringify(await encryptJSON(S, PASSWORD)));
    const r = await runCollector(d, { FAKE_DAILY: '1' });
    near(r.data.perpStats.funding, -4, 'funding'); assert.deepEqual(r.data.pnlSplit, first.data.pnlSplit); assert.deepEqual(r.data.daily, first.data.daily);
    assert.doesNotMatch(r.log, /perps-filas/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('entrada de una dirección desconocida: no es un aporte, y el monto no sale en el log público', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-'));
  try {
    const r = await runCollector(d, { FRESH_START: '1', FAKE_STRANGER: '1' });
    near(r.data.aportes, EXPECT.aportes, 'aportes'); near(r.data.nav, EXPECT.nav + 257, 'NAV'); near(r.data.pnlSplit.varios, 257, 'entradas'); near(r.data.pnlSplit.sinExplicar, 0, 'sin explicar');
    assert.match(r.data.warnings.join('\n'), /desconocida en Base: 257 USD/); assert.match(r.log, /desconocida en Base/); assert.doesNotMatch(r.log, /257/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('sin el estado anterior la corrida se detiene', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-'));
  try { const r = await runCollector(empty); assert.equal(r.code, 1); assert.ok(!r.data); } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});
