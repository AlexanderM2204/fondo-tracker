// Fondo tracker collector v2. Runs hourly on GitHub Actions.
// Reads public data for the fund's wallets and writes docs/data.json and state.enc.json, both encrypted.
// Logs never print addresses or balances: the repository and its logs are public.
import fs from 'node:fs';
import { encryptJSON, decryptJSON } from './crypto.mjs';
import { log, warn, warnings, dayKey, round, requestCount, timed, timings, rateLimited, outOfTime } from './lib/http.mjs';
import { TOK, PX, HL, reg, loadHyperliquidMarkets, hlPerpPx, hlSpotPx, useHistoryCache, useLiveCache, ensureHistory, keepHistoryNear, pxAt, pxBetween, hasHistory, historyInfo, isStableGroup, jupiterPrices, gtTopPool } from './lib/tokens.mjs';
import { hyperliquidWallet, hyperliquidBack, closedPositions, hlTokenKey } from './lib/hyperliquid.mjs';
import { CHAINS, EXPLORERS, evmBalances, evmHistory } from './lib/evm.mjs';
import { solanaWallet, solKey, SOL_MINT } from './lib/solana.mjs';
import { tronWallet } from './lib/tron.mjs';
import { groupMeta, MANUAL_TOKENS } from './lib/meta.mjs';
import { pairMoves } from './lib/pairs.mjs';
import { tokenPositions, dailyBreakdown, bridgeResult } from './lib/pnl.mjs';
import { hlPost } from './lib/tokens.mjs';
import { loadAlerts, settleAlerts, activeRuns, waitForReading } from './lib/checks.mjs';

const PASSWORD = process.env.TRACKER_PASSWORD;
const WALLETS = JSON.parse(process.env.WALLETS_JSON || '[]');
const OUT_DIR = process.env.OUT_DIR || 'docs';
const STATE_FILE = process.env.STATE_FILE || 'state.enc.json';
if (!PASSWORD || !WALLETS.length) { console.error('Faltan TRACKER_PASSWORD o WALLETS_JSON'); process.exit(1); }
const T0 = Date.now();
const CAPITAL = (() => {
  try {
    if (process.env.CAPITAL_JSON) return JSON.parse(process.env.CAPITAL_JSON);
    const f = new URL('./capital.local.json', import.meta.url);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  } catch (e) { console.error('CAPITAL_JSON inválido'); return null; }
})();
const ALERTS_FILE = process.env.ALERTS_FILE || 'alertas.json';
const prevAlerts = loadAlerts(ALERTS_FILE);
const findings = []; // automatic checks (see lib/checks.mjs)
const AJUSTES = fs.existsSync(new URL('./ajustes.json', import.meta.url)) ? JSON.parse(fs.readFileSync(new URL('./ajustes.json', import.meta.url), 'utf8')) : {};

// ------------------------------------------------------------------ state
// Without the previous state the run would rebuild everything from scratch (histories, tranches, chart) and then
// overwrite the good state with that. So a missing or unreadable state stops the run: nothing is published or saved.
// Starting from zero on purpose (a first install) needs FRESH_START=1.
let state = {};
const fresh = process.env.FRESH_START === '1';
if (fs.existsSync(STATE_FILE)) {
  try { state = await decryptJSON(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')), PASSWORD); }
  catch { if (!fresh) { console.error('ERROR: no se pudo leer el estado anterior; la corrida se detiene para no pisarlo'); process.exit(1); } }
} else if (!fresh) { console.error('ERROR: falta el estado anterior; la corrida se detiene para no pisarlo'); process.exit(1); }
if (state.v !== 2) {
  if (!fresh) { console.error('ERROR: el estado anterior no tiene el formato esperado; la corrida se detiene para no pisarlo'); process.exit(1); }
  state = { v: 2 };
}
state.startMs ||= Date.parse(process.env.HISTORY_START || AJUSTES.inicio || '2026-11-01T00:00:00Z');
state.hourly ||= []; state.dayEnd ||= {}; state.hl ||= {}; state.evm ||= {}; state.sol ||= {}; state.tron ||= {}; state.inferredIn ||= {}; state.meta ||= {}; state.px ||= {}; state.solMeta ||= {}; state.pxLive ||= {}; state.solPool ||= {};
// hourly candles used to be stored at their opening time with their closing price (an hour ahead of the time they
// were stored at); from 2026-12-06 they are stored at their closing time. One-time shift of what is cached.
if (!state.pxCloseTime) { for (const pts of Object.values(state.px)) for (const p of pts) p[0] += 3600e3; state.pxCloseTime = true; }
const firstPxFix = !state.pxFixed; // cached hourly prices still to be read again (see ensureHistory)
useHistoryCache(state.px, (state.pxFixed ||= {}), (state.pxSrc ||= {}));
useLiveCache(state.pxLive);

const fundAddrs = new Set(WALLETS.map((w) => w.address.toLowerCase()));
const evmWallets = WALLETS.filter((w) => w.type === 'evm');
const holdings = [], events = [], perpAccounts = [], openPerps = [], hlSeries = {}, fills = [], funding = [];

// ------------------------------------------------------------------ collect
await timed('Hyperliquid · mercados', () => loadHyperliquidMarkets());
const nativePx = (sym) => hlPerpPx(sym) || hlSpotPx(sym);

for (const w of evmWallets) {
  try {
    const r = await timed(`Hyperliquid · wallet ${w.id}`, () => hyperliquidWallet(w, state.hl, fundAddrs));
    holdings.push(...r.holdings); events.push(...r.events); perpAccounts.push(...r.perpAccounts); openPerps.push(...r.open);
    fills.push(...r.fills); funding.push(...r.funding);
    if (r.series.some(([, v]) => v > 0)) hlSeries[w.id] = r.series;
    if (r.checksum && r.checksum.hl > 1) {
      const diff = Math.abs(r.checksum.ours / r.checksum.hl - 1);
      if (diff > 0.01) warn(`Hyperliquid (${w.label}): la suma de spot y perps difiere ${round(diff * 100, 1)}% del valor de cuenta que informa Hyperliquid`);
    }
    log(`Hyperliquid ${w.id}: ${r.holdings.length} tenencias, ${r.open.length} posiciones abiertas`);
  } catch (e) { warn(`Hyperliquid ${w.label}: ${e.message}`); }
}

const chainSources = {};
for (const c of CHAINS) {
  const S = (state.evm[c.net] ||= {});
  try {
    // history first: it discovers the tokens the wallets touched (needed on chains without a token list)
    const h = await timed(`${c.net} · historial`, () => evmHistory(c, evmWallets, S, { startMs: state.startMs }));
    events.push(...h.events);
    const rows = await timed(`${c.net} · saldos`, () => evmBalances(c, evmWallets, S, nativePx));
    holdings.push(...rows);
    chainSources[c.net] = { source: h.source, complete: h.complete };
    log(`${c.net}: ${rows.length} saldos, ${h.events.length} movimientos (${h.source})`);
  } catch (e) { warn(`${c.net}: ${e.message}`); chainSources[c.net] = { source: 'error', complete: false }; }
}

for (const w of WALLETS.filter((x) => x.type === 'tron')) {
  try {
    const r = await timed(`Tron · wallet ${w.id}`, () => tronWallet(w, (state.tron[w.id] ||= {})));
    holdings.push(...r.holdings); events.push(...r.events);
    chainSources.Tron = { source: 'trongrid', complete: true };
  } catch (e) { warn(`Tron ${w.label}: ${e.message}`); }
}

for (const w of WALLETS.filter((x) => x.type === 'solana')) {
  try {
    const r = await timed(`Solana · wallet ${w.id}`, () => solanaWallet(w, (state.sol[w.id] ||= {}), state.solMeta, new Set(WALLETS.map((x) => x.address))));
    holdings.push(...r.holdings); events.push(...r.events);
    chainSources.Solana = { source: 'rpc', complete: true, unread: r.unread };
    // readings of the NAV taken while a limit order's tokens were not seen (only when its vault is first recognised)
    for (const [a, b] of r.hidden) state.hourly = state.hourly.filter(([t]) => t < a || t > b + 12 * 60e3);
  } catch (e) { warn(`Solana ${w.label}: ${e.message}`); }
}

// prices for any token that appears in history but not in balances (needed to value past moves)
{
  const sol = [...new Set(events.flatMap((e) => [...e.ins, ...e.outs]).map(([k]) => k).filter((k) => k.startsWith('Solana|') && !PX[k]))].map((k) => k.split('|')[1]);
  if (sol.length) { const p = await jupiterPrices(sol); for (const [m, v] of Object.entries(p)) PX[solKey(m)] ||= { px: v.px, ch: v.ch, src: 'jupiter', liq: v.liq }; }
  for (const c of CHAINS) {
    const keys = [...new Set(events.filter((e) => e.net === c.net).flatMap((e) => [...e.ins, ...e.outs]).map(([k]) => k).filter((k) => !PX[k] && !k.endsWith('|native')))];
    if (keys.length) { const { priceKeys } = await import('./lib/evm.mjs'); await priceKeys(c, keys); }
  }
  for (const k of Object.keys(TOK)) if (k.endsWith('|native') && !PX[k]) { const p = nativePx(TOK[k].group); if (p) PX[k] = p; }
  if (TOK[solKey(SOL_MINT)] && !PX[solKey(SOL_MINT)]) { const p = nativePx('SOL'); if (p) PX[solKey(SOL_MINT)] = p; }
}

// Lookalike tokens: when two contracts on the same network share a symbol, only the most liquid one keeps it
// (others show as SYMBOL·addr), so a fake "MONTRA" never merges into the real one.
{
  const bySym = {};
  for (const t of Object.values(TOK)) if (t.addr || t.mint) (bySym[`${t.net}|${t.group}`] ||= []).push(t);
  for (const list of Object.values(bySym)) {
    if (list.length < 2) continue;
    list.sort((a, b) => (b.listed ? 1 : 0) - (a.listed ? 1 : 0) || (PX[b.key]?.liq ?? (PX[b.key] ? 1 : 0)) - (PX[a.key]?.liq ?? (PX[a.key] ? 1 : 0)));
    for (const t of list.slice(1)) { const id = String(t.addr || t.mint); t.group = `${t.group}·${id.replace(/^0x/, '').slice(0, 4)}`; t.lookalike = true; }
  }
}

// Stablecoins with a market price within 3% of 1 are valued at exactly 1 (thin DEX pools drift a few bps).
for (const [k, p] of Object.entries(PX)) { const t = TOK[k]; if (t && isStableGroup(t.group) && !t.lookalike && p?.px && Math.abs(p.px - 1) < 0.03) PX[k] = { ...p, px: 1, ch: 0 }; }

// ------------------------------------------------------------------ holdings (spam filter: price required, value >= 1 USD)
const H = [];
for (const h of holdings) {
  const p = PX[h.key]; if (!p?.px) continue;
  const val = h.qty * p.px; if (!(val >= 1)) continue;
  H.push({ ...h, px: p.px, ch: p.ch, val });
}
const perpTotal = perpAccounts.reduce((a, x) => a + x.accountValue, 0);
let NAV = H.reduce((a, h) => a + h.val, 0) + perpTotal;
log(`Tenencias valuadas: ${H.length}`);

// ------------------------------------------------------------------ historical prices
const firstT = Math.min(Date.now(), ...events.map((e) => e.t).filter(Boolean));
const histFrom = Math.max(state.startMs, firstT) - 6 * 3600e3;
keepHistoryNear([...events.map((e) => e.t), ...fills.map((f) => f.t)]);
const keysNeeded = new Set([...H.map((h) => h.key), ...events.flatMap((e) => [...e.ins, ...e.outs].map(([k]) => k)), ...events.filter((e) => e.feeKey).map((e) => e.feeKey)]);
// Historical prices are the slow part (GeckoTerminal rate limits): refresh them once an hour, or when a token
// appears that has no history yet. In between, the cached series are used (current prices are always live).
{
  // Where each token's price history comes from is remembered for good. A token that was sold has no live price and used
  // to lose its pool with it: its past was then valued at the fund's nearest swap (AI, 18/12: ~1.200 off for hours), and
  // a Solana token never got its pool back, so its history froze (RINGS, 21/12: still at the price of 6/12).
  // Only for tokens with a real price (now, or a history already read) or that the fund swapped: never for airdropped spam.
  state.pools ||= {};
  // what a run could not read (out of time, or the source refused) is read first by the next one, not an hour later
  const pending = new Set((state.histPending || []).filter((k) => keysNeeded.has(k)));
  const swapped = new Set(events.filter((e) => e.type === 'swap').flatMap((e) => [...e.ins, ...e.outs].map(([k]) => k)));
  for (const k of keysNeeded) {
    const t = TOK[k];
    if (!t || t.native || !(t.addr || t.mint) || isStableGroup(t.group)) continue;
    const net = t.gtNet || (t.net === 'Solana' ? 'solana' : null); if (!net) continue;
    const c = state.pools[k];
    if (t.pool) { if (!c?.a) { state.pools[k] = { a: t.pool, net }; pending.add(k); } continue; }
    if (c?.a) { reg(k, { pool: c.a, gtNet: c.net }); continue; }
    const old = t.mint && state.solPool[t.mint]?.a;
    if (old) { state.pools[k] = { a: old, net }; reg(k, { pool: old, gtNet: net }); pending.add(k); continue; }
    if (!(PX[k]?.px > 0) && !state.px[k]?.length && !swapped.has(k)) continue;
    if ((c && Date.now() - c.t < 864e5) || outOfTime(210e3)) continue; // no pool found: looked up again once a day
    try { const a = await gtTopPool(net, t.addr || t.mint); state.pools[k] = { a, net, t: Date.now() }; if (a) { reg(k, { pool: a, gtNet: net }); pending.add(k); } } catch (e) { if (/404/.test(e.message)) state.pools[k] = { a: null, t: Date.now() }; else warn(`Pool de ${t.sym}: ${e.message}`); }
  }
  const stale = firstPxFix || !state.histPending || !state.lastPriceHistory || Date.now() - state.lastPriceHistory > 55 * 60e3 || process.env.FORCE_PRICE_HISTORY;
  // a token the fund no longer holds only needs its history until it left
  const heldNow = new Set(H.map((h) => h.key)), lastMove = {};
  for (const e of events) for (const [k] of [...e.ins, ...e.outs]) lastMove[k] = Math.max(lastMove[k] || 0, e.t || 0);
  const histTo = (k) => (heldNow.has(k) || TOK[k]?.native || !lastMove[k] ? Date.now() : Math.min(Date.now(), lastMove[k] + 2 * 3600e3));
  const tried = (k) => k + '@' + historyInfo(k).src; // no data in that source: asked again at once only if its source changes
  const missing = [...keysNeeded].filter((k) => !hasHistory(k) && TOK[k]);
  const todo = [...new Set([...pending, ...(stale ? keysNeeded : missing.filter((k) => !(state.noHistory || []).includes(tried(k))))])];
  await timed(stale ? 'Precios históricos' : 'Precios históricos (solo nuevos)', async () => { for (const k of todo) { try { if (await ensureHistory(k, histFrom, histTo(k)) === false) pending.add(k); else pending.delete(k); } catch (e) { pending.add(k); warn(`Precio histórico ${TOK[k]?.sym}: ${e.message}`); } } });
  state.histPending = [...pending];
  if (pending.size) log(`Precios históricos: ${pending.size} token(s) sin terminar; sigue la próxima corrida`);
  if (stale) { state.lastPriceHistory = Date.now(); state.noHistory = [...keysNeeded].filter((k) => !hasHistory(k)).map(tried); }
  else state.noHistory = [...new Set([...(state.noHistory || []), ...todo.filter((k) => !hasHistory(k) && !pending.has(k)).map(tried)])];
}

// prices implied by the fund's own swaps, for tokens without a price history source
for (const e of events) {
  if (e.type !== 'swap') continue;
  const known = (legs) => legs.every(([k]) => hasHistory(k));
  const value = (legs) => legs.reduce((a, [k, q]) => a + q * (pxAt(k, e.t) || 0), 0);
  for (const [a, b] of [[e.ins, e.outs], [e.outs, e.ins]]) {
    if (b.length && known(b) && a.length === 1 && !hasHistory(a[0][0])) { const v = value(b); if (v > 0) (TOK[a[0][0]].implied ||= []).push([e.t, v / a[0][1]]); }
  }
}
// Tokens the fund holds that no source prices. They count as 0 in the NAV, so they count as 0 in the reconstruction and in
// the daily split too (never at the price the fund itself paid), and the page names them.
const unpriced = new Set(holdings.filter((h) => !(PX[h.key]?.px > 0)).map((h) => h.key));
const markAt = (k, t) => (unpriced.has(k) && !hasHistory(k) ? 0 : pxAt(k, t) || 0);
const usdOf = (legs, t) => legs.reduce((a, [k, q]) => a + q * (pxAt(k, t) || 0), 0);

// ------------------------------------------------------------------ tokens that are not the fund's
// Alex's rule: only moves among the fund's wallets, BloFin, the financiera and the fund's own bridges count. A token
// that the fund never bought (no swap) and that is not a stablecoin or a native coin only reached the wallets as an
// unsolicited transfer (airdrop / scam): it is dropped from balances, history and PnL.
{
  const bought = new Set();
  const val = (k, q) => q * (PX[k]?.px || 0);
  for (const e of events) {
    if (e.type !== 'swap') continue;
    // only the main token received counts as bought (scam tokens ride along inside launchpad swaps); what the fund
    // sends out in a swap was the fund's too
    const main = e.ins.slice().sort((a, b) => val(b[0], b[1]) - val(a[0], a[1]))[0];
    if (main) bought.add(TOK[main[0]]?.group);
    for (const [k] of e.outs) bought.add(TOK[k]?.group);
  }
  for (const h of holdings) if (h.net === 'Hyperliquid') bought.add(TOK[h.key]?.group); // Hyperliquid spot is bought on the exchange
  const NATIVE = new Set(['ETH', 'HYPE', 'SOL', 'TRX', 'BNB', 'BTC']);
  const ours = (k) => { const t = TOK[k]; return !t || t.native || isStableGroup(t.group) || NATIVE.has(t.group) || bought.has(t.group); };
  const spam = new Set(Object.keys(TOK).filter((k) => !ours(k)));
  // held tokens with real value that get dropped are logged by symbol, so a missed purchase is easy to spot
  for (const h of H) if (spam.has(h.key) && h.val >= 50 && !events.some((e) => e.ins.some(([k]) => k === h.key)))
    // aviso, not grave: an airdropped or scam token whose transfer was not read looks the same and must never stop the
    // page. A real purchase that was missed also leaves an exit nobody explains (salida-no-rastreada), which is grave.
    findings.push({ id: `token-sin-compra:${h.net}`, level: 'aviso', msg: `Hay un token con saldo en ${h.net} sin ninguna transacción que explique cómo llegó (posible compra no leída).` });
  for (const h of H) if (spam.has(h.key) && h.val >= 50) log(`Descartado con saldo (sin compra registrada): ${TOK[h.key]?.sym} en ${h.net}`);
  for (let i = holdings.length - 1; i >= 0; i--) if (spam.has(holdings[i].key)) holdings.splice(i, 1);
  for (let i = H.length - 1; i >= 0; i--) if (spam.has(H[i].key)) H.splice(i, 1); // valued balances were built above
  NAV = H.reduce((a, h) => a + h.val, 0) + perpTotal;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'perp') continue;
    e.ins = e.ins.filter(([k]) => !spam.has(k)); e.outs = e.outs.filter(([k]) => !spam.has(k));
    if (!e.ins.length && !e.outs.length && !(e.feeNative > 0)) events.splice(i, 1);
    else if (e.type === 'swap' && (!e.ins.length || !e.outs.length)) e.type = e.ins.length ? 'in' : 'out';
  }
  if (spam.size) log(`Tokens ajenos descartados: ${spam.size}`);
}

// ------------------------------------------------------------------ unseen moves (balances that history does not explain)
const keyOf = (e, k) => `${e.net}|${e.wallet}|${k}`;
{
  const cur = {};
  for (const h of holdings) if (h.net !== 'Hyperliquid') cur[`${h.net}|${h.wallet}|${h.key}`] = (cur[`${h.net}|${h.wallet}|${h.key}`] || 0) + h.qty;
  const byPos = {};
  for (const e of events) {
    if (e.net === 'Hyperliquid') continue;
    for (const [k, q] of e.ins) (byPos[keyOf(e, k)] ||= []).push([e.t, q, e]);
    for (const [k, q] of e.outs) (byPos[keyOf(e, k)] ||= []).push([e.t, -q, e]);
    if (e.feeNative && e.feeKey) (byPos[keyOf(e, e.feeKey)] ||= []).push([e.t, -e.feeNative, e]);
  }
  for (const pos of new Set([...Object.keys(cur), ...Object.keys(byPos)])) {
    const [net, wallet, ...rest] = pos.split('|'); const key = rest.join('|');
    const px = PX[key]?.px || 0;
    const list = (byPos[pos] || []).sort((a, b) => a[0] - b[0]);
    let bal = 0;
    for (const [t, q, e] of list) {
      if (q < 0 && bal + q < -1e-9 && (-(bal + q)) * px >= 1) {
        const miss = -(bal + q);
        events.push({ t: t - 1000, net, wallet, type: 'in', ins: [[key, miss]], outs: [], tx: null, cp: null, inferred: true, label: 'Entrada no rastreada' });
        bal += miss;
      }
      bal = Math.max(0, bal + q);
    }
    const left = (cur[pos] || 0) - bal;
    // Balance that history does not explain (e.g. native gas bridged to a chain without public history). The first
    // time it is seen it is placed at the wallet's first activity on that chain; later increases at the run that
    // detects them (runs are 10 min apart). Detection times are kept in the state so they do not drift.
    const stored = (state.inferredIn[pos] ||= []);
    const tol = Math.max(1e-9, px > 0 ? 0.5 / px : 1e-9);
    let sum = stored.reduce((a, x) => a + x.q, 0);
    // Opening balances saved before 2026-12-24 are short of the gas of approvals and failed transactions, which was not
    // read. It was there from the start: added to the opening balance once, or it would show up as money that came in today.
    if (chainSources[net]?.source !== 'error' && !state.gasRound?.[pos]) {
      const gas = events.filter((e) => e.type === 'fee' && e.net === net && e.wallet === wallet && e.feeKey === key).reduce((a, e) => a + e.feeNative, 0);
      const add = Math.min(gas, left - sum);
      if (stored[0]?.first && add > 0) { stored[0].q += add; sum += add; }
      (state.gasRound ||= {})[pos] = 1;
    }
    if (left > 0 && left * px >= 1 && left > sum + tol) {
      const firstHere = Math.min(...events.filter((e) => e.net === net && e.wallet === wallet && !e.inferred && e.t > 0).map((e) => e.t));
      const t = stored.length ? Date.now() : Number.isFinite(firstHere) ? firstHere - 1000 : list.length ? list[0][0] - 1000 : state.startMs;
      // an opening balance that shows up only now, on a wallet the tracker has followed for days, is a move it failed to
      // read (14/12: TRX paid out by a Tron swap became an "opening balance" and moved the capital tile, silently)
      const lateFirst = !stored.length && state.hourly.length && Date.now() - state.hourly[0][0] > 2 * 864e5 && Number.isFinite(firstHere) && Date.now() - firstHere > 2 * 864e5;
      stored.push({ t, q: left - sum, first: !stored.length }); if ((stored.length > 1 || lateFirst) && (left - sum) * px >= 50) findings.push({ id: `entrada-no-rastreada:${net}`, level: 'aviso', msg: `Apareció saldo en ${net} que el historial no explica.` }); sum = left;
    }
    while (stored.length && sum > Math.max(0, left) + tol) { const x = stored[stored.length - 1]; const cut = Math.min(x.q, sum - Math.max(0, left)); x.q -= cut; sum -= cut; if (x.q <= tol) stored.pop(); }
    for (const x of stored) events.push({ t: x.t, net, wallet, type: 'in', ins: [[key, x.q]], outs: [], tx: null, inferred: true, initial: !!x.first, label: x.first ? 'Saldo inicial' : 'Entrada no rastreada' });
    if (left < 0 && -left * px >= 1) events.push({ t: Date.now() - 60e3, net, wallet, type: 'out', outs: [[key, -left]], ins: [], tx: null, inferred: true, label: 'Salida no rastreada' });
    // notifyAfter 2: a move made while the run is reading shows in the balances (read later) but not yet in the
    // history (17/12). The run is still held, but Alex is emailed only if the next run sees it too.
    if (left < 0 && -left * px >= 50) { const lv = chainSources[net]?.complete === false || /none/.test(chainSources[net]?.source || '') ? 'aviso' : 'grave'; findings.push({ id: `salida-no-rastreada:${net}`, notifyAfter: lv === 'grave' ? 2 : 3, level: lv, msg: `Bajó un saldo en ${net} sin ninguna transacción que lo explique (posible movimiento no leído).` }); }
  }
}

// Day 0 = first real move into the fund (or first Hyperliquid balance). Inferred opening balances are placed there.
const DAY0 = Math.min(...[...events.filter((e) => !e.inferred && !e.initial && (e.type === 'in' || e.type === 'swap') && e.t > 0 && e.ins.some(([k]) => PX[k])).map((e) => e.t), ...Object.values(hlSeries).map((s) => (s.find(([, v]) => v > 0) || [Date.now()])[0])], Date.now());
for (const e of events) if (e.initial && e.t < DAY0) e.t = DAY0 - 1000;

// ------------------------------------------------------------------ value events, classify flows
for (const e of events) {
  e.usdIn = usdOf(e.ins, e.t); e.usdOut = usdOf(e.outs, e.t);
  if (e.usd == null) e.usd = e.type === 'in' ? e.usdIn : e.type === 'out' ? e.usdOut : Math.max(e.usdIn, e.usdOut);
  if (e.feeNative && e.feeKey) e.feeUsd = (e.feeUsd || 0) + e.feeNative * (pxAt(e.feeKey, e.t) || 0);
  if ((e.type === 'in' || e.type === 'out') && e.cp && fundAddrs.has(String(e.cp).toLowerCase())) e.internal = true;
  const adj = e.tx && AJUSTES.movimientos?.[e.tx];
  if (adj === 'interno') e.internal = true;
  if (adj === 'aporte' || adj === 'retiro') { e.internal = false; e.forced = true; }
  if (adj === 'ignorar') e.ignored = true;
}
// Capital entry: what arrives from the financiera is a tranche (counted at its gross amount, the on-ramp fee
// is a cost); what arrives from BloFin (the fund's exchange account, used for gas) is part of the same tranche.
if (CAPITAL) {
  const set = (l) => new Set((l || []).map((a) => String(a).toLowerCase()));
  const fin = set(CAPITAL.fuentes?.financiera), blo = set(CAPITAL.fuentes?.blofin);
  for (const e of events) {
    if (e.type !== 'in' || e.ignored) continue;
    const cp = String(e.cp || '').toLowerCase();
    if (fin.has(cp)) Object.assign(e, { capital: 'financiera', internal: true, label: 'Entrada de capital' });
    else if (blo.has(cp)) Object.assign(e, { capital: 'blofin', internal: true, label: 'Desde BloFin' });
    else if (CAPITAL.fuentes?.walletEntrada && e.wallet === CAPITAL.fuentes.walletEntrada && !e.inferred && !fundAddrs.has(cp) && e.ins.length && e.ins.every(([k]) => isStableGroup(TOK[k]?.group))) Object.assign(e, { capital: 'financiera', internal: true, label: 'Entrada de capital' });
    else if (CAPITAL.fuentes?.gasInicialDesdeBlofin && e.initial && e.t <= DAY0 + 864e5 && e.ins.every(([k]) => TOK[k]?.native)) Object.assign(e, { capital: 'blofin', internal: true, label: 'Gas desde BloFin' });
  }
}
// Bridges between the fund's own wallets and networks are internal. Unmatched entries/exits are contributions/withdrawals.
pairMoves(events);
// Protocol positions: a transaction the fund signed that sends tokens into a protocol (a position, a bet, a vault),
// or gets them back, with no bridge explaining it, is neither a withdrawal nor an unknown entry. What came back minus
// what went in is the result, counted with "otros" (an open position is not valued until it comes back).
// (11/12: 3 × 50 USDT into a Solana protocol were read as withdrawals and the JupUSD that came back was discarded.)
for (const e of events) {
  if (!e.protocol || e.internal || e.capital || e.ignored || e.forced || (e.type !== 'in' && e.type !== 'out')) continue;
  e.internal = true; e.proto = true; e.label = e.type === 'out' ? 'Depósito en protocolo' : 'Retiro de protocolo';
}
// Inflows from addresses that are not the fund's, BloFin, the financiera nor a matched bridge are not the fund's
// business (dust sent to trick you into copying a lookalike address, unknown deposits). They are left out of
// contributions and history; anything worth more than US$ 5 is listed in the data notes so Alex can say what it was.
let unknownMax = 0; // largest unknown entry (only a sizable one is worth an email)
for (const e of events) {
  if (e.type !== 'in' || e.internal || e.capital || e.ignored || e.forced || e.income || e.inferred || e.net === 'Hyperliquid') continue;
  e.ignored = true; e.unknown = true;
  unknownMax = Math.max(unknownMax, e.usd || 0);
  if ((e.usd || 0) < 5) continue;
  log(`AVISO Entrada desde una dirección desconocida en ${e.net} (detalle en la página)`); // the log is public: no amounts
  warnings.push(`Entrada desde una dirección desconocida en ${e.net}: ${round(e.usd, 2)} USD (${e.ins.map(([k, q]) => `${round(q, 4)} ${TOK[k]?.sym}`).join(', ')}). No se cuenta como aporte; avisá si fue tuya.`);
}
const tranches = [];
const entryCosts = {}; // day -> on-ramp fees and what stayed in BloFin
if (CAPITAL?.tramos?.length) {
  const fin = events.filter((e) => e.capital === 'financiera').sort((a, b) => a.t - b.t);
  const blo = events.filter((e) => e.capital === 'blofin').sort((a, b) => a.t - b.t);
  let fi = 0, lastEnd = 0;
  const configured = CAPITAL.tramos.reduce((a, t) => a + (+t.bruto || 0) * (1 - (+t.comision_pct || 0) / 100), 0);
  const arrived = fin.reduce((a, e) => a + (e.usd || 0), 0);
  const tramosAll = CAPITAL.tramos.slice();
  if (arrived > configured * 1.02 + 50) { // more capital arrived than the configured tranches explain
    const extra = fin.filter((e, i) => fin.slice(0, i + 1).reduce((a, x) => a + (x.usd || 0), 0) > configured + 1);
    if (extra.length) tramosAll.push({ nombre: `Tramo ${CAPITAL.tramos.length + 1}`, bruto: extra.reduce((a, e) => a + (e.usd || 0), 0), comision_pct: 0, nota: 'comisión sin cargar', auto: true });
  }
  tramosAll.forEach((tr, i) => {
    const pct = +tr.comision_pct || 0, gross = +tr.bruto, fee = gross * pct / 100, net = gross - fee;
    const start = tr.fecha ? Date.parse(tr.fecha + 'T00:00:00-03:00') - 2 * 864e5 : lastEnd;
    const got = []; let sum = 0;
    while (fi < fin.length && fin[fi].t < start) fi++;
    while (fi < fin.length && sum < net * 0.9) { got.push(fin[fi]); sum += fin[fi].usd || 0; fi++; }
    // tiny follow-ups within 2 h belong to the same tranche (e.g. a test transfer before the main one)
    while (fi < fin.length && got.length && fin[fi].t - got[got.length - 1].t < 2 * 3600e3) { got.push(fin[fi]); sum += fin[fi].usd || 0; fi++; }
    const t0 = got.length ? got[0].t : null;
    const nextStart = t0 ? t0 + 7 * 864e5 : 0;
    const gas = t0 ? blo.filter((e) => e.t >= t0 - 864e5 && e.t <= nextStart && !e.tranche) : [];
    for (const e of [...got, ...gas]) e.tranche = i + 1;
    const viaBlofin = gas.reduce((a, e) => a + (e.usd || 0), 0);
    // If we know how much of the tranche went to BloFin (from BloFin's own history: not visible on-chain), split the
    // shortfall into "the financiera delivered less" and "BloFin result" (gas bought vs. USDT deposited).
    const toBlofin = tr.blofin != null ? +tr.blofin : null;
    const diffFin = got.length && toBlofin != null ? net - sum - toBlofin : 0;
    const stayed = got.length ? (toBlofin != null ? toBlofin - viaBlofin : net - sum - viaBlofin) : 0;
    tranches.push({
      n: i + 1, nombre: tr.nombre || `Tramo ${i + 1}`, fecha: t0 || (tr.fecha ? Date.parse(tr.fecha + 'T12:00:00-03:00') : null), estado: got.length ? 'recibido' : 'pendiente',
      bruto: gross, pct, comision: fee, neto: net, llegoTron: sum, llegoBlofin: toBlofin, diferencia: diffFin, viaBlofin, enBlofin: stayed, nota: tr.nota || null,
      entradas: got.map((e) => ({ t: e.t, usd: e.usd, net: e.net, tx: e.tx })), gas: gas.map((e) => ({ t: e.t, usd: e.usd, net: e.net, label: e.label, ins: e.ins.map(([k, q]) => [TOK[k]?.group || '?', q]) })),
    });
    if (got.length) { tranches[tranches.length - 1].invertido = sum + viaBlofin; tranches[tranches.length - 1].costosEntrada = fee + diffFin + stayed; lastEnd = got[got.length - 1].t + 1; }
  });
}
// The PnL base is what reached the market (tranche minus on-ramp costs): getting the money in is a cost of doing
// business, shown in the Capital tab but not counted against the fund's performance.
// Everything that comes from the financiera, from BloFin or into the entry wallet (Tron) is capital, never profit:
// if no tranche claimed it (a transfer outside a tranche's window, or below the threshold for an automatic tranche),
// it still counts as a contribution on its own.
const looseCapital = events.filter((e) => e.capital && !e.tranche && !e.ignored && (e.usd || 0) >= 1);
if (looseCapital.length) log(`Capital fuera de un tramo: ${looseCapital.length} entradas (cuentan como aporte)`);
const flows = tranches.filter((t) => t.estado === 'recibido').map((t) => ({ t: t.fecha, usd: t.invertido, net: 'Tron', wallet: null, label: t.nombre, tramo: t.n, inferred: false }))
  .concat(looseCapital.map((e) => ({ t: e.t, usd: e.usd, net: e.net, wallet: e.wallet, label: e.capital === 'blofin' ? 'Aporte desde BloFin' : 'Aporte', inferred: false })))
  .concat(events.filter((e) => (e.type === 'in' || e.type === 'out') && !e.internal && !e.income && !e.ignored && e.usd >= 1)
  .map((e) => ({ t: e.t, usd: e.type === 'in' ? e.usd : -e.usd, net: e.net, wallet: e.wallet, label: e.label, inferred: !!e.inferred }))
  .concat((AJUSTES.aportes || []).map((a) => ({ t: Date.parse(a.fecha), usd: +a.usd, net: a.red || 'Manual', wallet: null, label: a.nota || 'Ajuste manual', inferred: false }))))
  .sort((a, b) => a.t - b.t);
for (const e of events) if ((e.type === 'in' || e.type === 'out') && !e.internal && !e.income && !e.ignored && e.usd >= 1) e.flow = e.type === 'in' ? 'aporte' : 'retiro';
const APORTES = flows.reduce((a, f) => a + f.usd, 0);
// The fund has not paid anything back to investors: a large exit that no bridge explains lowers the capital and
// moves the result, so it must not go by unnoticed (9/12: a fake 3.000 USDG transfer was read as a withdrawal).
// a large amount in a protocol is not in the NAV until it comes back: make sure it is one and not a bridge that was missed
for (const e of events) if (e.proto && e.type === 'out' && e.usd >= 500 && e.t > Date.now() - 7 * 864e5)
  findings.push({ id: `protocolo:${e.net}`, level: 'aviso', msg: `Un depósito grande en un protocolo de ${e.net} no está valuado hasta que vuelva. Confirmar que no es un puente que no se reconoció.` });
for (const e of events) if (e.flow === 'retiro' && !e.forced && e.usd >= 500 && e.t > Date.now() - 7 * 864e5)
  findings.push({ id: `retiro:${e.net}`, level: 'aviso', msg: `Una salida grande en ${e.net} quedó como retiro (no se encontró a qué red o wallet del fondo fue). Confirmar si fue un retiro real.` });
const aportesUntil = (t) => flows.reduce((a, f) => a + (f.t <= t ? f.usd : 0), 0);

// ------------------------------------------------------------------ perps
const levSeen = Object.assign({}, ...Object.values(state.hl).map((s) => s.lev || {}));
{
  // leverage setting per market (for % on margin of closed trades), from Hyperliquid's activeAssetData; cached
  state.levSet ||= {};
  const coins = [...new Set(fills.filter((f) => !(f.coin.startsWith('@') || f.coin.includes('/'))).map((f) => f.coin))];
  for (const c of coins) {
    if (levSeen[c] == null && state.levSet[c] == null) {
      for (const w of evmWallets) { try { const a = await hlPost({ type: 'activeAssetData', user: w.address, coin: c }); if (a?.leverage?.value) { state.levSet[c] = a.leverage.value; break; } } catch {} }
    }
    if (levSeen[c] == null && state.levSet[c] != null) levSeen[c] = state.levSet[c];
  }
}
const { closed, openSince } = closedPositions(fills.sort((a, b) => a.t - b.t), funding, levSeen);
for (const p of openPerps) p.since = openSince[`${p.wallet}|${p.coin}`]?.open || null;
for (const p of closed) { const margin = p.lev ? p.entry * (p.maxSize ?? p.size) / p.lev : null; p.margin = margin; p.pct = margin ? p.net / margin * 100 : p.net / (p.entry * p.size) * 100; p.pctBasis = margin ? 'margen' : 'nocional'; }
const perpFees = fills.filter((f) => !(f.coin.startsWith('@') || f.coin.includes('/'))).reduce((a, f) => a + f.fee, 0);
const perpClosedPnl = fills.filter((f) => !(f.coin.startsWith('@') || f.coin.includes('/'))).reduce((a, f) => a + f.cpnl, 0);
const fundingTotal = funding.reduce((a, f) => a + f.usdc, 0);
const unreal = openPerps.reduce((a, p) => a + p.pnl, 0);
const realized = perpClosedPnl - perpFees + fundingTotal;

// ------------------------------------------------------------------ NAV history
const now = Date.now();
const navNow = round(NAV, 2);
// live prices of this run (the ones this NAV point is made of), so the split of each day by asset uses the same
// prices as the measured NAV. Kept: the last 48 h; older, only points within 15 minutes of a day end (Buenos Aires
// midnight) or of a fund movement, the only times they are looked up.
{
  const rec = (k, px) => { if (px > 0) (state.pxLive[k] ||= []).push([now, px]); };
  for (const k of new Set(H.map((h) => h.key))) if (TOK[k] && !isStableGroup(TOK[k].group)) rec(k, PX[k]?.px);
  for (const p of openPerps) rec('perp|' + p.coin, p.mark);
  const near = 15 * 60e3, D = 864e5;
  const moves = [...events.map((e) => e.t), ...fills.map((f) => f.t)].filter(Boolean).sort((a, b) => a - b);
  const nearMove = (t) => { let lo = 0, hi = moves.length; while (lo < hi) { const m = (lo + hi) >> 1; if (moves[m] < t) lo = m + 1; else hi = m; } return [moves[lo], moves[lo - 1]].some((x) => x != null && Math.abs(x - t) <= near); };
  const nearDayEnd = (t) => { const m = (((t - 3 * 3600e3) % D) + D) % D; return m <= near || m >= D - near; };
  for (const [k, pts] of Object.entries(state.pxLive)) {
    const kept = pts.filter(([t]) => t > now - 48 * 3600e3 || nearDayEnd(t) || nearMove(t));
    if (kept.length) state.pxLive[k] = kept; else delete state.pxLive[k];
  }
}
state.hourly = state.hourly.filter(([t]) => t > state.startMs);
// every run stores its own point at its real time (overwriting an older point's value kept its old timestamp, so a
// tranche could show up in the NAV before it shows up in the contributions); points older than 48 h are thinned
const prevPoint = state.hourly.length ? state.hourly[state.hourly.length - 1].slice() : null;
if (NAV > 0) {
  state.hourly.push([now, navNow]);
  const kept = [];
  for (const p of state.hourly) { const prev = kept[kept.length - 1]; if (!prev || p[0] > now - 48 * 3600e3 || p[0] - prev[0] >= 40 * 60e3) kept.push(p); }
  state.hourly = kept;
}
// Snapshots taken while money is moving between networks: a run reads the networks one after another over a few
// minutes, so money that left one network after it was read and reached another before it was read is counted twice,
// and the other way round it is missing (9/12 16:47 UTC: ~7.000 in bridges made the NAV dip to ~24.500 for one point).
// A point far from both neighbours, which agree with each other, with no contribution or withdrawal in between, is
// such a reading and is dropped. The latest point stays (it has no next neighbour yet; the next run decides).
const despike = (h, maxGap, agree) => {
  const out = [];
  for (let i = 0; i < h.length; i++) {
    const a = out[out.length - 1];
    let skip = 0;
    // up to 3 readings in a row (a run every 10 minutes)
    for (let k = 1; k <= 3 && a && !skip; k++) {
      const b = h[i + k]; if (!b || b[0] - a[0] > maxGap || flows.some((f) => f.t > a[0] && f.t <= b[0])) continue;
      const mid = (a[1] + b[1]) / 2, devs = h.slice(i, i + k).map((p) => p[1] - mid);
      const minDev = Math.min(...devs.map(Math.abs)), sameSign = devs.every((d) => Math.sign(d) === Math.sign(devs[0]));
      if (sameSign && minDev > Math.max(300, 0.03 * mid) && Math.abs(a[1] - b[1]) < agree * minDev) skip = k;
    }
    if (skip) { i += skip - 1; continue; }
    out.push(h[i]);
  }
  return out;
};
{
  const before = state.hourly.length;
  state.hourly = despike(state.hourly, 3 * 3600e3, 0.3);
  if (state.hourly.length < before) log(`Serie del NAV: ${before - state.hourly.length} lectura(s) tomadas con plata en tránsito entre redes, descartadas`);
}
// one-time repair: on 2026-12-03 between 14:30 and 16:00 UTC the Solana reader could not read the new transaction
// version, so UMBRA and RINGS were left out and the stored NAV points dipped by ~4.200 USD that never happened
if (!state.seriesFix2) {
  const a = Date.parse('2026-12-03T14:30:00Z'), b = Date.parse('2026-12-03T16:00:00Z');
  state.hourly = state.hourly.filter(([t]) => t < a || t > b);
  state.seriesFix2 = true;
}
// one-time repair of points stored that way: a point whose value already includes a capital flow that only happened
// after its timestamp is moved to just after that flow
if (!state.seriesFix1) {
  for (let i = 1; i < state.hourly.length; i++) {
    const [t, v] = state.hourly[i], prev = state.hourly[i - 1][1];
    const f = flows.find((x) => x.usd > 1000 && x.t > t && x.t - t <= 45 * 60e3);
    if (f && v - prev > 0.8 * f.usd) state.hourly[i][0] = f.t + 1000;
  }
  state.hourly.sort((a, b) => a[0] - b[0]);
  state.seriesFix1 = true;
}
const perpFills = fills.filter((f) => !(f.coin.startsWith('@') || f.coin.includes('/'))).sort((a, b) => a.t - b.t);
await timed('Precios de perps (desglose diario)', async () => {
  for (const c of new Set(perpFills.map((f) => f.coin))) { const t = reg('perp|' + c, { net: 'Hyperliquid', sym: c, group: 'PERP:' + c, hlPerpCoin: c }); await ensureHistory(t.key, DAY0 - 3600e3); }
});
let hlExact = true; // whether the Hyperliquid account could be walked back exactly (see below)
const filledT = new Set(); // chart points that fill a hole of the measured series (see below)
{
  // reconstruct non-Hyperliquid balances backwards from today's, and value them with historical prices
  const curPos = {};
  const hlUsdc = hlTokenKey('USDC');
  for (const h of holdings) if (h.key !== hlUsdc) curPos[`${h.net}|${h.wallet}|${h.key}`] = (curPos[`${h.net}|${h.wallet}|${h.key}`] || 0) + h.qty;
  const deltas = [];
  for (const e of events) {
    if (e.ignored || e.type === 'perp') continue;
    for (const [k, q] of e.ins) if (k !== hlUsdc) deltas.push([e.t, keyOf(e, k), q]);
    for (const [k, q] of e.outs) if (k !== hlUsdc) deltas.push([e.t, keyOf(e, k), -q]);
    if (e.feeNative && e.feeKey) deltas.push([e.t, keyOf(e, e.feeKey), -e.feeNative]);
  }
  deltas.sort((a, b) => b[0] - a[0]);
  const hlFlows = events.filter((e) => e.net === 'Hyperliquid' && (e.type === 'in' || e.type === 'out') && !e.ignored && !e.income).map((e) => ({ w: e.wallet, t: e.t, usd: (e.type === 'in' ? 1 : -1) * (e.usd || 0) }));
  // Hyperliquid dollars (free USDC and perp accounts), walked back exactly from today's. Before the first movement the
  // account must come out empty: if it does not, something is missing and the coarse account history is used instead.
  const usdcMoves = events.filter((e) => e.net === 'Hyperliquid' && !e.ignored && e.type !== 'perp').flatMap((e) => [...e.ins.filter(([k]) => k === hlUsdc).map(([, q]) => [e.t, q]), ...e.outs.filter(([k]) => k === hlUsdc).map(([, q]) => [e.t, -q])]);
  const hlNowUsd = holdings.filter((h) => h.key === hlUsdc).reduce((a, h) => a + h.qty, 0) + perpTotal;
  const hlBack = () => hyperliquidBack({ usdNow: hlNowUsd, open: openPerps, fills, funding, usdcMoves }, (c, t) => pxAt('perp|' + c, t));
  const hlStart = hlBack()(Math.min(now, ...usdcMoves.map(([t]) => t), ...fills.map((f) => f.t)) - 1);
  hlExact = hlStart != null && Math.abs(hlStart) <= Math.max(100, 0.003 * NAV);
  const hlAt = hlBack();
  const day0 = DAY0;
  const grid = [];
  const fine = now - 45 * 864e5;
  // hourly up to 45 days, daily before
  for (let t = Math.ceil(day0 / 3600e3) * 3600e3; t < now; t += t < fine ? 864e5 : 3600e3) grid.push(t);
  const firstHourly = state.hourly.length > 1 ? state.hourly[0][0] : now;
  const pos = { ...curPos }; let di = 0;
  const recon = [];
  for (let gi = grid.length - 1; gi >= 0; gi--) {
    const t = grid[gi];
    while (di < deltas.length && deltas[di][0] > t) { const [, p, q] = deltas[di++]; pos[p] = (pos[p] || 0) - q; }
    let v = 0;
    for (const [p, q] of Object.entries(pos)) { if (q <= 1e-12) continue; const key = p.split('|').slice(2).join('|'); v += q * markAt(key, t); }
    const hlUsd = hlExact ? hlAt(t) : null;
    if (hlUsd != null) v += hlUsd;
    else for (const [wid, s] of Object.entries(hlSeries)) {
      // Hyperliquid's own account value history is coarse (hours apart): take the last point and add the
      // deposits/withdrawals made since then, so a deposit shows up when it happens.
      let last = 0, lt = 0; for (const [ts, y] of s) { if (ts <= t) { last = y; lt = ts; } else break; }
      const fl = hlFlows.filter((f) => f.w === wid && f.t > lt && f.t <= t).reduce((a, f) => a + f.usd, 0);
      v += Math.max(0, last + fl);
    }
    if (gi === grid.length - 1 && process.env.DEBUG_PLAIN) {
      const parts = {};
      for (const [p, q] of Object.entries(pos)) { if (q <= 1e-12) continue; const key = p.split('|').slice(2).join('|'); parts[p] = [q, pxAt(key, t)]; }
      globalThis.__reconDebug = { t, v, parts };
    }
    recon.push([t, round(v, 2)]);
  }
  recon.reverse();
  recon.push([now, navNow]); // the hour in progress ends at this run's NAV
  // between two grid hours the result (value minus contributions) is interpolated, so a tranche is a step and not a ramp
  const reconAt = (t) => { let a = null; for (const p of recon) { if (p[0] <= t) a = p; else { if (!a) return null; const ra = a[1] - aportesUntil(a[0]), rp = p[1] - aportesUntil(p[0]); return ra + (rp - ra) * (t - a[0]) / (p[0] - a[0]) + aportesUntil(t); } } return a ? a[1] - aportesUntil(a[0]) + aportesUntil(t) : null; };
  // Holes in the measured series: runs that were held by a grave check store no point (15-16/12: 22 h while Elysium
  // was held), and the chart drew a straight line across. They are filled with the reconstruction (balances × prices
  // of each hour), shifted so it meets the measured points at both ends. Only for the chart; nothing is stored.
  const filled = [];
  for (let i = 0; i < state.hourly.length; i++) {
    const a = state.hourly[i], b = state.hourly[i + 1]; filled.push(a);
    if (!b || b[0] - a[0] <= 90 * 60e3) continue;
    const ra = reconAt(a[0]), rb = reconAt(b[0]); if (ra == null || rb == null) continue;
    const oa = a[1] - ra, ob = b[1] - rb;
    for (const [t, v] of recon) if (t > a[0] + 30 * 60e3 && t < b[0] - 30 * 60e3) { filled.push([t, round(v + oa + (ob - oa) * (t - a[0]) / (b[0] - a[0]), 2)]); filledT.add(t); }
  }
  // Audit of the measured points against the reconstruction (last 8 days, hourly grid): a measured point far from it
  // while its neighbours agree is a reading the tracker got wrong. Kept in the (encrypted) data to look at; counted in the log.
  const aud = [];
  for (const [t, v] of state.hourly) {
    if (t < now - 8 * 864e5) continue;
    const r = reconAt(t); if (r == null) continue;
    aud.push([t, round(v, 2), round(r, 2)]);
  }
  state.audit = aud;
  // Now that both are exact, the measured NAV and the reconstruction must agree. A lasting gap (the last 3 hours, all to
  // the same side) means a balance, a price or a movement is wrong in one of them, even if every total adds up.
  if (hlExact) {
    const lastH = aud.filter(([t]) => t > now - 3 * 3600e3), lim = Math.max(500, 0.015 * NAV);
    if (lastH.length >= 6 && Math.abs(lastH.reduce((a, [, v, r]) => a + Math.sign(v - r), 0)) === lastH.length && lastH.every(([, v, r]) => Math.abs(v - r) > lim))
      findings.push({ id: 'grafico-desviado', level: 'aviso', notifyAfter: 6, msg: 'Las lecturas del NAV de las últimas 3 horas no coinciden con la reconstrucción movimiento por movimiento.' });
  } else findings.push({ id: 'hyperliquid-reconstruccion', level: 'aviso', notifyAfter: 6, msg: 'La cuenta de Hyperliquid no se pudo reconstruir movimiento por movimiento (falta alguno); el gráfico usa su historial aproximado.' });
  // a price history that keeps failing run after run (a few minutes behind is normal and fixes itself)
  if (state.histPending?.length) findings.push({ id: 'precios-pendientes', level: 'aviso', notifyAfter: 12, msg: `Hace varias corridas que no se puede leer el historial de precio de ${state.histPending.length} token(s); el gráfico usa el último que tenía.` });
  // the reconstructed part has the same problem where money was crossing a bridge at a grid point (points 4 h apart)
  state.series = despike(recon.filter(([t]) => t < firstHourly - 30 * 60e3), 9 * 3600e3, 0.5).concat(filled).filter(([t]) => t >= day0 - 3600e3);
  state.day0 = day0;
}
// ------------------------------------------------------------------ PnL by token and daily breakdown
// every balance, not only the valued ones (H): a token that lost its price or went to almost zero is still a position,
// with its loss, and not a closed one with a result of 0
const held = holdings.map((h) => ({ ...h, val: h.qty * (PX[h.key]?.px || 0), unpriced: unpriced.has(h.key) }));
const positions = tokenPositions(events, held);
const posOf = Object.fromEntries(positions.map((p) => [p.g, p]));
const dailyBreak = dailyBreakdown({ events, holdings: held, day0: DAY0, now, perpFills, funding, perpMarks: (coin, T) => pxAt('perp|' + coin, T), openPerps, pnlTotal: null, entryCosts });

// ------------------------------------------------------------------ one NAV path for everything
// The day-by-day attribution (token quantities × prices, perps) and the NAV series (a snapshot every run, plus a
// reconstruction for the time before snapshots existed) are two estimates of the same thing. They are reconciled here
// so the chart, the calendar, the weekly summary and every percentage come from the same numbers:
//  - a day ends at the NAV the tracker measured at that moment, when there is a snapshot within 12 minutes on both
//    sides (interpolated) and no capital moved in between; today ends at the NAV of this run. Each day end is decided
//    once, on the first run after midnight, and kept in the state (state.dayEnd): snapshots older than 48 h are
//    thinned out, and re-measuring an old day from sparse points would make it change from run to run;
//  - otherwise it ends at the previous day's end plus that day's attributed PnL and the capital that came in;
//  - the difference between a measured day and its attributed parts is the "ajuste de valuación" (small ones,
//    25 USD or less, are gas and rounding and go with bridges and fees);
//  - the reconstructed part of the series is pinned to those day ends (its Hyperliquid part comes from an account
//    history that is hours apart, so between two points it can lag the real value by a few hundred dollars).
const dayEnds = (() => {
  const days = Object.keys(dailyBreak).sort();
  const T = (i) => (i === days.length - 1 ? now : Date.parse(days[i] + 'T03:00:00Z') + 864e5);
  const snaps = state.hourly;
  const moved = (a, b) => flows.some((f) => f.t > a && f.t <= b);
  const measuredAt = (t) => {
    let a = null, b = null;
    for (const p of snaps) { if (p[0] <= t) a = p; else { b = p; break; } }
    if (!a) return null;
    if (t - a[0] <= 6 * 60e3 && !moved(a[0], t)) return a[1];
    if (!b || t - a[0] > 12 * 60e3 || b[0] - t > 12 * 60e3 || moved(a[0], b[0])) return null;
    return a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]);
  };
  const out = []; let prev = 0;
  days.forEach((d, i) => {
    const b = dailyBreak[d], Te = T(i), T0 = i ? T(i - 1) : -Infinity;
    const fl = flows.filter((f) => f.t > T0 && f.t <= Te).reduce((a, f) => a + f.usd, 0);
    const last = i === days.length - 1;
    let measured = last ? NAV : null;
    if (!last) {
      const kept = state.dayEnd[d];
      if (kept === undefined) { const m = measuredAt(Te); state.dayEnd[d] = m == null ? null : round(m, 2); }
      measured = state.dayEnd[d];
    }
    const parts = b.total;
    const end = measured ?? prev + parts + fl;
    const total = end - prev - fl, adj = total - parts;
    if (Math.abs(adj) <= 25) b.otros = round(b.otros + adj, 2); else b.ajuste = round(adj, 2);
    b.total = round(total, 2);
    out.push({ d, t: Te, start: prev, end, flows: fl, measured: measured != null });
    prev = end;
  });
  return out;
})();
{
  // pin the reconstructed points (before the first snapshot) to the day ends, shifting each one by the offset
  // interpolated between the day ends around it
  const firstReal = state.hourly.length > 1 ? state.hourly[0][0] - 30 * 60e3 : now;
  const raw = state.series.slice();
  const rawAt = (t) => { let a = null; for (const p of raw) { if (p[0] <= t) a = p; else return a ? a[1] + (p[1] - a[1]) * (t - a[0]) / (p[0] - a[0]) : p[1]; } return a?.[1] ?? null; };
  const knots = [[DAY0, 0], ...dayEnds.filter((e) => e.t < firstReal).map((e) => [e.t, e.end - (rawAt(e.t) ?? e.end)]), [firstReal, 0]];
  const offAt = (t) => { for (let i = 1; i < knots.length; i++) if (t <= knots[i][0]) { const [a, oa] = knots[i - 1], [b, ob] = knots[i]; return b > a ? oa + (ob - oa) * (t - a) / (b - a) : ob; } return 0; };
  state.series = state.series.map(([t, v]) => (t < firstReal ? [t, round(v + offAt(t), 2)] : [t, v]));
  // the same for each filled hole: it already meets the measured points at both ends; it is also pinned to the day
  // ends that fall inside it, so the chart and the calendar agree there
  const S2 = state.series;
  for (let i = 1; i < S2.length; i++) {
    if (!filledT.has(S2[i][0])) continue;
    let j = i; while (j + 1 < S2.length && filledT.has(S2[j + 1][0])) j++;
    const a = S2[i - 1], b = S2[j + 1];
    if (b) {
      const seg = S2.slice(i, j + 1);
      const kn = [[a[0], 0], ...dayEnds.filter((e) => e.t > a[0] && e.t < b[0]).map((e) => { const p = seg.find((q) => q[0] === e.t); return p ? [e.t, e.end - p[1]] : null; }).filter(Boolean), [b[0], 0]];
      for (let k = i; k <= j; k++) {
        const t = S2[k][0]; let o = 0;
        for (let m = 1; m < kn.length; m++) if (t <= kn[m][0]) { const [x0, y0] = kn[m - 1], [x1, y1] = kn[m]; o = x1 > x0 ? y0 + (y1 - y0) * (t - x0) / (x1 - x0) : y1; break; }
        S2[k] = [t, round(S2[k][1] + o, 2)];
      }
    }
    i = j;
  }
  if (filledT.size) log(`Gráfico: ${filledT.size} punto(s) reconstruidos donde faltaban lecturas`);
}
{ const lb = dailyBreak[dayEnds[dayEnds.length - 1]?.d]; if (lb && Math.abs(lb.ajuste) > 25) log('Desglose diario: hay un resultado de hoy sin atribuir a un activo (revisar si falta un movimiento)'); }
const series = state.series.map(([t, v]) => [t, v, round(aportesUntil(t), 2)]);
const navAt = (t) => { let v = null; for (const [ts, y] of series) { if (ts <= t) v = y; else break; } return v; };
const perf = (ms) => { const t = now - ms, v0 = navAt(t); if (v0 == null) return null; const fl = flows.filter((f) => f.t > t).reduce((a, f) => a + f.usd, 0); const d = NAV - v0 - fl; return { usd: round(d, 2), pct: v0 > 0 ? round(d / v0 * 100, 3) : null }; };
const daily = Object.fromEntries(Object.entries(dailyBreak).map(([d, b]) => [d, b.total])); // the calendar

const perpsTotal = realized + unreal;

// ------------------------------------------------------------------ performance
// Every percentage has its base in dollars, so it can be checked with a calculator:
//  - since the start: result / capital that reached the market;
//  - a period (today, 7 days): result of the period / (NAV when it started + capital that came in during it);
//  - benchmarks: what the same capital, entering on the same dates, would have made in each one:
//    Σ tranche × (price now / price when the tranche came in − 1), over the same base as the fund.
// Benchmarks: crypto (BTC, ETH, HYPE), US stocks (S&P 500 and Nasdaq 100, via trade[XYZ] index perps on Hyperliquid)
// and the US Treasury rate (FRED, 3-month by default): the fund's hurdle — performance fees only above it.
const BENCH = [{ k: 'BTC', coin: 'BTC' }, { k: 'ETH', coin: 'ETH' }, { k: 'HYPE', coin: 'HYPE' }, { k: 'SP500', coin: 'xyz:SP500' }, { k: 'NDX', coin: 'xyz:XYZ100' }];
const benchLive = {}; // index perps live outside Hyperliquid's main market: their live price is asked apart
await timed('Precios de referencia (cripto, acciones, Tesoro)', async () => {
  for (const b of BENCH) { const t = reg('bench|' + b.k, { net: 'Hyperliquid', sym: b.k, group: 'BENCH:' + b.k, hlPerpCoin: b.coin }); await ensureHistory(t.key, DAY0 - 864e5); }
  try { const m = await hlPost({ type: 'allMids', dex: 'xyz' }); for (const [c, v] of Object.entries(m || {})) if (+v > 0) benchLive[c] = +v; } catch (e) { log('Precio en vivo de los índices: ' + e.message); }
  const series = CAPITAL?.umbral || 'DGS3MO';
  state.tbill ||= {};
  if (state.tbill.series !== series || !state.tbill.at || Date.now() - state.tbill.at > 6 * 3600e3) {
    try {
      const r = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${series}`, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': 'fondo-tracker/2.0' } });
      const rows = {};
      for (const line of (await r.text()).split('\n').slice(1)) { const [d, v] = line.trim().split(','); if (d >= '2026-01-01' && v && !isNaN(+v)) rows[d] = +v; }
      if (Object.keys(rows).length) state.tbill = { series, at: Date.now(), rows };
    } catch (e) { warn('Tasa del Tesoro (FRED): ' + e.message); }
  }
});
// value of US$ 100 invested at the Treasury rate from day 0 until T (compounded daily, latest published rate)
const tbillIndex = (() => {
  const rows = state.tbill?.rows || {}, dates = Object.keys(rows).sort();
  if (!dates.length) return null;
  const rateOn = (d) => { let y = null; for (const x of dates) { if (x <= d) y = rows[x]; else break; } return y ?? rows[dates[0]]; };
  return (T) => {
    let idx = 100, t = DAY0;
    while (t < T) {
      const d = dayKey(t), next = Math.min(T, Date.parse(d + 'T03:00:00Z') + 864e5);
      idx *= Math.pow(1 + rateOn(d) / 100 / 365, (next - t) / 864e5);
      t = next > t ? next : T;
    }
    return idx;
  };
})();
const perfOut = (() => {
  const keys = [...BENCH.map((b) => b.k), ...(tbillIndex ? ['TBILL'] : [])];
  const pxOf = (k, t, last) => {
    if (k === 'TBILL') return tbillIndex(t);
    const b = BENCH.find((x) => x.k === k);
    return (last ? hlPerpPx(b.coin)?.px ?? benchLive[b.coin] : null) ?? pxBetween('bench|' + k, t);
  };
  const sameCapital = (k, T, last) => {
    let usd = 0;
    for (const f of flows) { if (f.t > T) continue; const p0 = pxOf(k, f.t, false), p1 = pxOf(k, T, last); if (!p0 || !p1) return null; usd += f.usd * (p1 / p0 - 1); }
    return round(usd, 2);
  };
  const pts = [{ t: DAY0, fund: 0, cap: 0, ...Object.fromEntries(keys.map((k) => [k, 0])) }];
  dayEnds.forEach((e, i) => {
    const last = i === dayEnds.length - 1;
    pts.push({ t: e.t, d: e.d, fund: round(e.end - aportesUntil(e.t), 2), cap: round(aportesUntil(e.t), 2), ...Object.fromEntries(keys.map((k) => [k, sameCapital(k, e.t, last)])) });
  });
  const pct = (usd, base) => (base > 0 && usd != null ? round(usd / base * 100, 3) : null);
  const period = (n) => {
    const w = dayEnds.slice(-n); if (!w.length) return null;
    const fl = w.reduce((a, e) => a + e.flows, 0), usd = w[w.length - 1].end - w[0].start - fl, base = w[0].start + fl;
    return { usd: round(usd, 2), base: round(base, 2), pct: pct(usd, base), desde: w[0].d };
  };
  const L = pts[pts.length - 1];
  const bench = Object.fromEntries(keys.map((k) => [k, L[k] == null ? null : { usd: L[k], pct: pct(L[k], APORTES) }]));
  // worst fall of the result from its previous high, in dollars and over the capital invested at that moment
  let peak = 0, maxDD = 0, maxDDusd = 0;
  for (const p of pts) { peak = Math.max(peak, p.fund); const dd = p.fund - peak; if (dd < maxDDusd) { maxDDusd = dd; maxDD = p.cap > 0 ? dd / p.cap * 100 : 0; } }
  const byDay = dayEnds.map((e) => ({ d: e.d, usd: dailyBreak[e.d].total, pct: pct(dailyBreak[e.d].total, e.start + e.flows) }));
  const best = byDay.reduce((a, x) => (!a || x.usd > a.usd ? x : a), null), worst = byDay.reduce((a, x) => (!a || x.usd < a.usd ? x : a), null);
  return {
    pts, total: { usd: round(NAV - APORTES, 2), base: round(APORTES, 2), pct: pct(NAV - APORTES, APORTES) }, bench,
    today: period(1), week: period(7), maxDD: round(maxDD, 2), maxDDusd: round(maxDDusd, 2),
    umbral: bench.TBILL ? { serie: state.tbill.series, tasa: state.tbill.rows[Object.keys(state.tbill.rows).sort().pop()], ...bench.TBILL } : null,
    best, worst, up: byDay.filter((x) => x.usd > 0).length, down: byDay.filter((x) => x.usd < 0).length,
  };
})();
const tokensTotal = positions.reduce((a, p) => a + p.total, 0);
// what bridges cost and what protocols gave back, by name; the rest of the result, if any, is shown as not explained
const bridgesTotal = Object.values(dailyBreak).reduce((a, b) => a + b.puentes + b.proto, 0), variosTotal = Object.values(dailyBreak).reduce((a, b) => a + b.varios, 0);
// what the fund bought or moved and nobody prices: said on the page, with what it cost
const unpricedCost = {}; // net -> USD
for (const k of unpriced) {
  const t = TOK[k]; if (!t || !events.some((e) => !e.ignored && (e.type === 'swap' || e.internal || e.capital) && e.ins.some(([x]) => x === k))) continue;
  const qty = holdings.filter((h) => h.key === k).reduce((a, h) => a + h.qty, 0), cost = qty * (isStableGroup(t.group) ? 1 : posOf[t.group]?.avgCost || 0);
  if (cost < 1) continue;
  unpricedCost[t.net] = (unpricedCost[t.net] || 0) + cost;
  warnings.push(`${t.sym} en ${t.net} no tiene precio en ninguna fuente: cuenta como 0 en el NAV (costó ${round(cost, 2)} USD).`); // not logged: the log is public
}

// ------------------------------------------------------------------ tokens (aggregated by symbol group)
const BLOCK_STOCK = /xstock|tokenized stock|stock token|ondo global markets|\(ondo tokenized\)|backed .* stock/i;
function blockOf(g, t, man) {
  if (man?.block) return man.block;
  if (isStableGroup(g)) return 'cash';
  if (BLOCK_STOCK.test(t?.name || '') || (t?.jupTags || []).some((x) => /stock|xstock|tokenized/i.test(x))) return 'stocks';
  if (t?.net === 'Robinhood Chain' && /stock|tokenized/i.test(t?.name || '')) return 'stocks';
  return 'crypto';
}
const groups = {};
for (const h of H) { const g = TOK[h.key].group; (groups[g] ||= []).push(h); }
const missingDesc = [];
const tokens = [];
const metaOf = {};
await timed('Metadatos de tokens', async () => { for (const [g, rows] of Object.entries(groups)) metaOf[g] = await groupMeta(g, [...new Set(rows.map((r) => r.key))], state.meta, missingDesc); });
for (const [g, rows] of Object.entries(groups)) {
  const m = metaOf[g];
  const qty = rows.reduce((a, r) => a + r.qty, 0), val = rows.reduce((a, r) => a + r.val, 0);
  const main = rows.slice().sort((a, b) => b.val - a.val)[0];
  const block = blockOf(g, TOK[main.key], MANUAL_TOKENS[g]);
  const ps = block !== 'cash' ? posOf[g] : null;
  const avg = ps?.avgCost ?? null;
  const pnl = ps ? ps.total : null;
  tokens.push({
    g, sym: g, name: m.name, cat: m.cat || ({ cash: 'Stablecoin', stocks: 'Acción tokenizada', crypto: 'Cripto' })[block], block,
    logo: m.logo, web: m.web, x: m.x, chart: m.chart, expl: m.expl, desc: m.desc, descAuto: m.descAuto,
    px: main.px, ch: main.ch, qty, val, avg, pnl, pnlPct: ps?.pct ?? null, pos: ps || null,
    per: rows.map((r) => ({ net: r.net, wallet: r.wallet, qty: r.qty, val: r.val, note: r.note || null })).sort((a, b) => b.val - a.val),
  });
}
tokens.sort((a, b) => b.val - a.val);
// ------------------------------------------------------------------ risk at a glance
const riskOut = (() => {
  const spot = tokens.filter((t) => t.block !== 'cash').reduce((a, t) => a + t.val, 0);
  const cash = tokens.filter((t) => t.block === 'cash').reduce((a, t) => a + t.val, 0);
  const long = openPerps.filter((p) => p.side === 'long').reduce((a, p) => a + p.notional, 0);
  const short = openPerps.filter((p) => p.side === 'short').reduce((a, p) => a + p.notional, 0);
  const net = spot + long - short, gross = spot + long + short;
  const top = tokens.filter((t) => t.block !== 'cash').sort((a, b) => b.val - a.val)[0];
  // A stop loss that triggers before the liquidation price caps the loss: then the alert is about the stop, not liquidation.
  const alerts = openPerps.filter((p) => p.liq).map((p) => {
    const dist = Math.abs(p.liq - p.mark) / p.mark;
    const slFirst = p.sl && (p.side === 'short' ? p.sl.px < p.liq : p.sl.px > p.liq) && p.sl.sz >= p.size * 0.99;
    const base = { name: p.name, venue: p.venue, side: p.side, lev: p.lev, liq: p.liq, mark: p.mark, dist: round(dist * 100, 1) };
    if (slFirst) return { ...base, level: p.sl.dist < 10 ? 'stop' : 'baja', sl: p.sl.px, slDist: round(p.sl.dist, 1), slPnl: round(p.sl.pnlAt, 2), slType: p.sl.type };
    return { ...base, level: dist < 0.15 ? 'alta' : dist < 0.25 ? 'media' : 'baja' };
  }).filter((a) => a.level !== 'baja').sort((a, b) => a.dist - b.dist);
  return { spot, cash, cashPct: NAV ? cash / NAV * 100 : 0, long, short, net, netPct: NAV ? net / NAV * 100 : 0, gross, lev: NAV ? gross / NAV : 0, top: top ? { g: top.g, name: top.name, pct: top.val / NAV * 100 } : null, alerts };
})();

const closedMeta = {};
for (const p of positions) {
  if (groups[p.g]) continue;
  const keys = Object.values(TOK).filter((t) => t.group === p.g).map((t) => t.key);
  closedMeta[p.g] = await groupMeta(p.g, keys, state.meta, []);
}
const positionsOut = positions.map((p) => { const m = metaOf[p.g] || closedMeta[p.g] || {}; return { ...p, name: m.name || p.g, logo: m.logo || null, chart: m.chart || null, web: m.web || null, x: m.x || null, expl: m.expl || null, desc: m.desc || null, descAuto: !!m.descAuto, cat: m.cat || null }; });
const missingClosed = positions.filter((p) => !groups[p.g] && (closedMeta[p.g]?.descAuto ?? true)).map((p) => p.g);
if (missingClosed.length) warn(`Tokens operados sin resumen en español: ${missingClosed.join(', ')}. Completar collector/tokens-es.json`);
if (missingDesc.length) warn(`Tokens sin resumen en español (se muestra la descripción automática): ${[...new Set(missingDesc)].join(', ')}. Completar collector/tokens-es.json`);

// ------------------------------------------------------------------ history list for the page
const symOf = (k) => TOK[k]?.group || TOK[k]?.sym || '?';
const tokLogo = Object.fromEntries(tokens.map((t) => [t.g, t.logo]));
const extraLogos = {};
for (const k of new Set(events.flatMap((e) => [...e.ins, ...e.outs]).map(([k]) => k))) {
  const g = symOf(k); if (tokLogo[g] || extraLogos[g]) continue;
  const t = TOK[k]; extraLogos[g] = t?.logo || t?.logoList || state.meta[`gt:${t?.gtNet}:${t?.addr}`]?.logo || (t?.hlName && state.meta['hlsvg:' + t.hlName]) || null;
}
const txUrl = (e) => {
  if (!e.tx) return null;
  if (e.net === 'Hyperliquid') return `https://app.hyperliquid.xyz/explorer/tx/${e.tx}`;
  if (e.net === 'Solana') return `https://solscan.io/tx/${e.tx}`;
  if (e.net === 'Tron') return `https://tronscan.org/#/transaction/${e.tx}`;
  return EXPLORERS[e.net] ? `${EXPLORERS[e.net]}/tx/${e.tx}` : null;
};
const DIR_ES = { 'Open Long': 'Abrir long', 'Open Short': 'Abrir short', 'Close Long': 'Cerrar long', 'Close Short': 'Cerrar short', 'Long > Short': 'Long → short', 'Short > Long': 'Short → long', 'Liquidated Isolated Long': 'Liquidación long', 'Liquidated Isolated Short': 'Liquidación short', 'Liquidated Cross Long': 'Liquidación long', 'Liquidated Cross Short': 'Liquidación short' };
const txs = events.filter((e) => !e.ignored && !(e.type !== 'perp' && (e.usd || 0) < 0.5 && !e.ins.concat(e.outs).some(([k]) => PX[k])))
  .sort((a, b) => b.t - a.t).slice(0, 4000)
  .map((e) => {
    const legs = (l) => l.map(([k, q]) => [symOf(k), round(q, 8)]);
    let kind = e.type, label = e.label;
    if (e.type === 'perp') label = DIR_ES[e.dir] || e.dir;
    else if (e.type === 'in' && e.capital) { kind = 'in'; label = e.capital === 'financiera' ? `Entrada de capital${e.tranche ? ` · ${tranches[e.tranche - 1]?.nombre || 'tramo ' + e.tranche}` : ''}` : e.label; }
    else if (e.type === 'in') { kind = 'in'; label = e.proto ? e.label : e.internal ? (e.pair ? `Interno · desde ${e.pair}` : 'Movimiento interno') : e.income ? (e.label === 'Airdrop' ? 'Airdrop' : 'Recompensa') : e.inferred ? e.label : e.flow ? 'Aporte' : 'Recibido'; }
    else if (e.type === 'out') { kind = 'out'; label = e.proto ? e.label : e.internal ? (e.pair ? `Interno · a ${e.pair}` : e.bridge ? `Interno · a ${e.bridge}` : 'Movimiento interno') : e.inferred ? e.label : e.flow ? 'Retiro' : 'Enviado'; }
    return {
      t: e.t, net: e.net, w: e.wallet, kind, label, internal: !!e.internal, flow: e.flow || null,
      ins: legs(e.ins), outs: legs(e.outs), coin: e.coin ? (e.coin.includes(':') ? e.coin.split(':')[1] : e.coin) : null, venue: e.venue || null,
      sz: e.sz ? round(e.sz, 6) : null, px: e.px ? round(e.px, 6) : null, pnl: e.pnl ? round(e.pnl, 2) : null,
      fee: e.feeUsd ? round(e.feeUsd, 4) : null, usd: e.usd ? round(e.usd, 2) : null, url: txUrl(e), inferred: !!e.inferred,
      logo: e.coin ? `https://app.hyperliquid.xyz/coins/${e.coin}.svg` : null,
    };
  });

// ------------------------------------------------------------------ networks and wallets
const nets = {};
for (const h of H) { const n = (nets[h.net] ||= { net: h.net, val: 0, tokens: new Set() }); n.val += h.val; n.tokens.add(TOK[h.key].group); }
if (perpTotal) { const n = (nets.Hyperliquid ||= { net: 'Hyperliquid', val: 0, tokens: new Set() }); n.val += perpTotal; n.perps = true; }
const walletOut = WALLETS.map((w) => {
  const mine = H.filter((h) => h.wallet === w.id), pa = perpAccounts.filter((p) => p.wallet === w.id);
  const val = mine.reduce((a, h) => a + h.val, 0) + pa.reduce((a, p) => a + p.accountValue, 0);
  const byNet = {}; for (const h of mine) byNet[h.net] = (byNet[h.net] || 0) + h.val; for (const p of pa) byNet.Hyperliquid = (byNet.Hyperliquid || 0) + p.accountValue;
  const top = Object.entries(byNet).sort((a, b) => b[1] - a[1])[0]?.[0];
  const link = w.type === 'tron' ? `https://tronscan.org/#/address/${w.address}` : w.type === 'solana' ? `https://solscan.io/account/${w.address}` : byNet.Hyperliquid || !top ? `https://app.hyperliquid.xyz/explorer/address/${w.address}` : `${EXPLORERS[top]}/address/${w.address}`;
  return { id: w.id, label: w.label, address: w.address, type: w.type, val, nets: Object.keys(byNet).sort((a, b) => byNet[b] - byNet[a]), link };
});
for (const [n, s] of Object.entries(chainSources)) if (!s.complete && nets[n]) warn(`${n}: el historial puede estar incompleto (fuente: ${s.source})`);
if (chainSources.Base?.source === 'none+walk' || chainSources.Base?.source === 'walk') {}
for (const n of ['BSC', 'Ethereum', 'Base']) if (nets[n] && chainSources[n]?.source && !/blockscout|walk/.test(chainSources[n].source)) warn(`${n}: sin fuente pública de historial; se muestran saldos, no movimientos`);

// ------------------------------------------------------------------ route of the capital (for the Capital tab)
function capitalRoute() {
  const steps = [];
  for (const e of events.filter((x) => x.capital === 'financiera' || x.capital === 'blofin').sort((a, b) => a.t - b.t)) steps.push({ t: e.t, kind: e.capital, to: e.net, usd: round(e.usd || 0, 2), legs: e.ins.map(([k, q]) => [TOK[k]?.group || '?', round(q, 6)]), tx: txUrl(e), tramo: e.tranche || null });
  for (const tr of tranches) if (tr.estado === 'recibido' && tr.llegoBlofin) steps.push({ t: tr.fecha + 1, kind: 'deposito-blofin', to: 'BloFin', usd: tr.llegoBlofin, legs: [['USDT', tr.llegoBlofin]], tramo: tr.n });
  for (const i of events.filter((x) => x.pairOut).sort((a, b) => a.t - b.t)) {
    const o = i.pairOut;
    steps.push({ t: o.t, kind: 'puente', from: o.net, to: i.net, usdOut: round((i.pairUsd ?? o.usd) || 0, 2), usdIn: round(i.usd || 0, 2), cost: round(bridgeResult(i)?.usd ?? (i.usd || 0) - ((i.pairUsd ?? o.usd) || 0), 2), outLegs: o.outs.map(([k, q]) => [TOK[k]?.group || '?', round(q, 6)]), inLegs: i.ins.map(([k, q]) => [TOK[k]?.group || '?', round(q, 6)]), txOut: txUrl(o), txIn: txUrl(i), tIn: i.t });
  }
  return steps.sort((a, b) => a.t - b.t);
}

// ------------------------------------------------------------------ output
const byBlock = { stocks: 0, crypto: 0, perps: perpTotal, cash: 0 };
for (const t of tokens) byBlock[t.block] = (byBlock[t.block] || 0) + t.val;
const fullClosed = closed.filter((p) => !p.partial); // partial closes of a still-open position are not a finished trade
const winners = fullClosed.filter((p) => p.net > 0).length;
const data = {
  v: 2, updatedAt: now, day0: state.day0,
  nav: NAV, byBlock, aportes: APORTES, pnl: NAV - APORTES,
  d24: perf(864e5), d7: perf(7 * 864e5),
  perpStats: { realized, unreal, fees: perpFees, funding: fundingTotal, closedPnl: perpClosedPnl, wins: winners, closedCount: fullClosed.length },
  pnlSplit: { perps: perpsTotal, tokens: tokensTotal, otros: NAV - APORTES - perpsTotal - tokensTotal, puentes: bridgesTotal, varios: variosTotal, sinExplicar: NAV - APORTES - perpsTotal - tokensTotal - bridgesTotal - variosTotal },
  capitalBruto: tranches.filter((t) => t.estado === 'recibido').reduce((a, t) => a + t.bruto, 0) + flows.filter((f) => !f.tramo).reduce((a, f) => a + f.usd, 0),
  costosEntrada: tranches.reduce((a, t) => a + (t.costosEntrada || 0), 0),
  capital: CAPITAL ? { objetivo: +CAPITAL.objetivo || null, tramos: tranches, ruta: capitalRoute() } : null,
  positions: positionsOut, dailyBreak,
  // realized only, per day: closed perps (net of fees and funding) + spot sales at their average cost + gas + bridges
  realizedDaily: Object.fromEntries(Object.keys(dailyBreak).map((d) => { const tk = positions.byDay[d] || {}; const v = (dailyBreak[d].perps.realized || 0) + (dailyBreak[d].perps.funding || 0) + Object.values(tk).reduce((a, x) => a + x, 0) + dailyBreak[d].puentes + dailyBreak[d].varios; return [d, { total: round(v, 2), perps: round((dailyBreak[d].perps.realized || 0) + (dailyBreak[d].perps.funding || 0), 2), tokens: Object.fromEntries(Object.entries(tk).filter(([, x]) => Math.abs(x) >= 0.5).map(([g, x]) => [g, round(x, 2)])), otros: round(dailyBreak[d].puentes + dailyBreak[d].varios, 2) }]; })), perf: perfOut, risk: { ...riskOut, alerts: [] }, // no alerts on the page
  tokens, perpAccounts, openPerps, closedPerps: closed.slice(0, 500),
  txs, series, daily, flows: flows.map((f) => ({ ...f, usd: round(f.usd, 2) })), seriesAudit: state.audit, priceSources: [...keysNeeded].filter((k) => TOK[k] && (events.some((e) => [...e.ins, ...e.outs].some(([x]) => x === k)))).map((k) => ({ ...historyInfo(k), memo: state.pools[k] || null })),
  nets: Object.values(nets).map((n) => ({ net: n.net, val: n.val, tokens: [...n.tokens], perps: !!n.perps })).sort((a, b) => b.val - a.val),
  wallets: walletOut, logos: extraLogos, warnings,
  timings: timings.map((x) => ({ ...x })),
};
// ------------------------------------------------------------------ automatic checks
{
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  const netsTotal = Object.values(nets).reduce((a, n) => a + n.val, 0);
  if (!near(netsTotal, NAV, 1)) findings.push({ id: 'suma-redes', level: 'grave', msg: 'La suma de las redes no da el NAV.' });
  if (CAPITAL && tranches.length && !near(data.capitalBruto - data.costosEntrada, APORTES, 1)) findings.push({ id: 'capital', level: 'grave', msg: 'Capital aportado menos costos de entrada no da lo que llegó al mercado.' });
  // realized = closed rows + what open positions without a partial-close row already paid (opening fees, funding)
  const rows = closed.reduce((a, p) => a + p.net, 0) + Object.values(openSince).reduce((a, o) => a + (o.notInRows || 0), 0);
  if (!near(rows, realized, 2)) findings.push({ id: 'perps-filas', level: 'aviso', msg: 'Las filas de perps cerradas no suman el PnL realizado.' });
  if (Math.abs(data.pnlSplit.sinExplicar) > Math.max(200, 0.01 * APORTES)) findings.push({ id: 'resultado-sin-clasificar', level: 'aviso', msg: 'Una parte grande del resultado no se explica por tokens ni perps.' });
  // each closed perp row must explain itself: (exit − entry) × size = gross result
  if (closed.some((p) => p.size > 0 && Math.abs((p.side === 'short' ? p.entry - p.exit : p.exit - p.entry) * p.size - p.gross) > Math.max(1, 0.01 * Math.abs(p.gross)))) findings.push({ id: 'perps-fila-inconsistente', level: 'aviso', msg: 'Una posición cerrada muestra entrada, salida y tamaño que no dan su resultado.' });
  // the days must add up to the total result, and the chart must pass through every day end shown in the calendar
  const sumDays = Object.values(dailyBreak).reduce((a, b) => a + b.total, 0);
  if (!near(sumDays, NAV - APORTES, 1)) findings.push({ id: 'dias-no-suman', level: 'grave', msg: 'La suma de los días no da el resultado total.' });
  const sAt = (t) => { let v = null; for (const [ts, y] of state.series) { if (ts <= t) v = y; else break; } return v; };
  const offChart = dayEnds.filter((e, i) => i < dayEnds.length - 1 && !e.measured && state.series.some(([ts]) => ts === e.t) && !near(sAt(e.t), e.end, 1)).length;
  if (offChart) findings.push({ id: 'grafico-vs-dias', level: 'aviso', msg: 'El gráfico del NAV no coincide con el cierre de algún día del calendario.' });
  if (!near(perfOut.pts[perfOut.pts.length - 1].fund, NAV - APORTES, 1)) findings.push({ id: 'rendimiento', level: 'grave', msg: 'La curva de rendimiento no termina en el resultado total.' });
  // a measured day whose attributed parts are far from what the NAV did: some move or price is probably missing
  const tol = Math.max(300, 0.01 * NAV);
  if (dayEnds.slice(-2).some((e) => Math.abs(dailyBreak[e.d].ajuste || 0) > tol)) findings.push({ id: 'ajuste-dia', level: 'aviso', msg: 'El desglose de un día reciente no cierra con lo que midió el NAV (diferencia sin atribuir).' });
  // a token that had a price and real value last run must not vanish from the NAV because its price feed failed
  const nowValued = new Set(H.map((h) => h.key));
  // a token sold down to dust (< 1 USD, so out of H) still has a price: that is a sale, not a failed price feed
  // (15/12: an Elysium sale left a few cents of a token and held the page for a day). Only exempt when the price
  // is there AND the fund's own transactions took the token out since the last published run.
  const since = (prevPoint?.[0] ?? 0) - 3600e3;
  const soldOut = (k) => PX[k]?.px > 0 && events.some((e) => e.t >= since && !e.ignored && e.outs?.some(([ok]) => ok === k));
  for (const [k, v] of Object.entries(state.valued || {})) if (v >= 50 && !nowValued.has(k) && holdings.some((h) => h.key === k && h.qty > 0) && !soldOut(k)) findings.push({ id: `sin-precio:${TOK[k]?.net || '?'}`, level: 'grave', msg: `Un token con saldo (${TOK[k]?.sym || '?'}) se quedó sin precio en ${TOK[k]?.net || '?'}.` });
  for (const [net, cost] of Object.entries(unpricedCost)) if (cost >= 50 && !findings.some((f) => f.id === `sin-precio:${net}`)) findings.push({ id: `comprado-sin-precio:${net}`, level: 'aviso', msg: `El fondo tiene en ${net} un token que ninguna fuente valúa: cuenta como 0 en el NAV.` });
  state.valued = Object.fromEntries(H.filter((h) => h.val >= 50).map((h) => [h.key, round(h.val, 2)]));
  // sudden jump of the result between two runs (a glitch looks like this; a real move persists): hold once
  if (prevPoint && now - prevPoint[0] < 2 * 3600e3) {
    const dPnl = (NAV - APORTES) - (prevPoint[1] - aportesUntil(prevPoint[0]));
    // it only holds one run (a glitch goes away, a real move is published on the next run), so it does not email:
    // only if the result keeps jumping run after run for an hour (notifyAfter applies to both levels)
    if (Math.abs(dPnl) > Math.max(500, 0.04 * NAV)) findings.push({ id: 'salto-resultado', notifyAfter: 6, level: activeRuns(prevAlerts, 'salto-resultado') >= 1 ? 'aviso' : 'grave', msg: 'El resultado cambió mucho desde la corrida anterior. Se retiene una corrida para confirmar que no es un error de lectura.' });
  }
  // small ones (gas top-ups that come with a bridge, dust) stay in the data notes without an email
  if (unknownMax >= 100) findings.push({ id: 'entrada-desconocida', level: 'aviso', msg: 'Entró dinero desde una dirección que no es del fondo; no se cuenta hasta que se confirme.' });
  if (warnings.some((w) => /Solana: no se pudo leer una transacción/.test(w))) findings.push({ id: 'solana-ilegible', level: 'aviso', msg: 'Hay transacciones de Solana que no se pudieron leer.' });
  if (warnings.some((w) => /suma de spot y perps difiere/.test(w))) findings.push({ id: 'hyperliquid-cuenta', level: 'aviso', msg: 'Los saldos de Hyperliquid no coinciden con el valor de cuenta que informa Hyperliquid.' });
}
// If any balance could not be read, the NAV would be incomplete: do not publish this run (the page keeps the last good
// data; the next run, 10 minutes later, tries again).
const balanceFail = warnings.filter((w) => /^(Hyperliquid (precios|cuenta|spot|staking|vaults|perpDexs)|[A-Za-z ]+ saldo nativo:|[A-Za-z ]+ tokens: |Solana (saldo|tokens)|Tron saldos)/.test(w));
// The published page itself: a run can look green while GitHub Pages fails to publish. If the live data.json is more
// than an hour old, something is keeping the page from updating (failed deploys, or runs held by a grave check).
if (process.env.GITHUB_REPOSITORY) {
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
  try {
    // a query string makes GitHub's CDN ask the origin, so a stale cache node near the runner does not count (13/12:
    // two runs saw an old copy for an hour while every deploy had succeeded)
    const r = await fetch(`https://${owner.toLowerCase()}.github.io/${repo}/data.json?t=${now}`, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    const lm = Date.parse(r.headers.get('last-modified') || '');
    // emailed only if it lasts another hour (6 runs): a slow GitHub Pages fixes itself
    if (r.ok && lm && now - lm > 3600e3) findings.push({ id: 'pagina-desactualizada', level: 'aviso', notifyAfter: 6, msg: 'La página publicada no se actualiza hace más de una hora.' });
  } catch { /* the page could not be reached from here: not a finding by itself */ }
}
if (balanceFail.length) findings.push({ id: 'lectura-saldos', level: 'grave', notifyAfter: 6, msg: 'No se pudieron leer algunos saldos (se avisa si sigue así una hora).' });
// A network whose balances could not be read looks as if tokens vanished or appeared: those per-network findings are
// a consequence of the failed read (already reported as lectura-saldos), not separate problems. Same id twice = once.
const failedNets = new Set(balanceFail.map((w) => [...new Set(Object.values(TOK).map((t) => t.net))].find((n) => n && w.startsWith(n + ' '))).filter(Boolean));
const seen = new Set();
// With a failed read the NAV is incomplete, so the checks that compare it (jump, day split, unclassified result)
// only repeat the same problem (the internal checks, days vs total and the chart, still run).
const fromNav = new Set(['salto-resultado', 'ajuste-dia', 'resultado-sin-clasificar']);
const checked = findings.filter((f) => {
  const net = /^(token-sin-compra|salida-no-rastreada|entrada-no-rastreada|sin-precio|comprado-sin-precio|retiro|protocolo):(.+)$/.exec(f.id)?.[2];
  if (net && failedNets.has(net)) return false;
  if (balanceFail.length && fromNav.has(f.id)) return false;
  if (seen.has(f.id)) return false;
  seen.add(f.id); return true;
});
const unread = new Set(Object.keys(chainSources).filter((n) => chainSources[n].unread));
const verdict = settleAlerts(ALERTS_FILE, prevAlerts, waitForReading(checked, unread), now);
const out = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
out('notify', verdict.notify ? 'true' : 'false');
if (verdict.grave && !process.env.FORCE_PUBLISH) {
  // nothing of this run is kept: the page and the state stay as in the last good run, and the next run tries again
  log('No se publica esta actualización (control grave). La página sigue mostrando la última actualización buena.');
  out('skip', 'true');
  process.exit(0);
}
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(`${OUT_DIR}/data.json`, JSON.stringify(await encryptJSON(data, PASSWORD)));
fs.writeFileSync(STATE_FILE, JSON.stringify(await encryptJSON(state, PASSWORD)));
// Plain-text debug copy: local only, never inside the repository and never on CI.
if (process.env.DEBUG_PLAIN && !process.env.CI && !process.env.GITHUB_ACTIONS && !new URL('file://' + process.env.DEBUG_PLAIN).pathname.startsWith(process.cwd())) fs.writeFileSync(process.env.DEBUG_PLAIN, JSON.stringify({ recon: globalThis.__reconDebug, data, events: events.map(({ pairIns, pairOut, ...e }) => ({ ...e, ins: e.ins.map(([k, q]) => [k, q]), outs: e.outs })) }, null, 1));
log('Tiempo por fuente:');
for (const x of timings) log(`  ${x.name.padEnd(28)} ${(x.ms / 1000).toFixed(1).padStart(6)} s  ${String(x.req).padStart(5)} pedidos`);
if (Object.keys(rateLimited).length) log('Respuestas 429 (se reintentó con espera): ' + Object.entries(rateLimited).map(([h, n]) => `${h} ${n}`).join(', '));
log(`Listo en ${Math.round((Date.now() - T0) / 1000)} s: ${tokens.length} tokens, ${openPerps.length} posiciones abiertas, ${closed.length} cerradas, ${txs.length} movimientos, ${warnings.length} avisos, ${requestCount} pedidos`);
