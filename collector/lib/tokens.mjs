// Token registry, current prices and historical prices.
// A token is identified by key = "<net>|<address, mint, native or HL coin>". Tokens with the same symbol group
// (USDC on several chains, WHYPE and HYPE, ...) are added up in the Tokens tab.
import { getJSON, warn, log, sleep, outOfTime } from './http.mjs';

export const TOK = {};
export const reg = (key, info) => (TOK[key] = Object.assign(TOK[key] || { key }, info));

const ALIAS = { WHYPE: 'HYPE', WETH: 'ETH', WSOL: 'SOL', 'USD₮0': 'USDT', USDT0: 'USDT', 'USDC.E': 'USDC', USDBC: 'USDC', 'USDT.E': 'USDT', WBNB: 'BNB', UETH: 'ETH', UBTC: 'BTC', USOL: 'SOL', WBTC: 'BTC', CBBTC: 'BTC' };
export const groupOf = (sym) => { const s = String(sym || '?').toUpperCase().trim(); return ALIAS[s] || s; };
export const STABLE_GROUPS = new Set(['USDC', 'USDT', 'USDG', 'USDE', 'USDH', 'PYUSD', 'DAI', 'FDUSD', 'USDS', 'RLUSD', 'USD1', 'USDHL', 'FEUSD', 'USDXL', 'JUPUSD']);
export const isStableGroup = (g) => STABLE_GROUPS.has(g);

// ------------------------------------------------------------------ current prices
export const PX = {}; // key -> { px, ch, src, liq }

export async function dexscreener(chain, addrs) {
  const out = {};
  for (let i = 0; i < addrs.length; i += 30) {
    try {
      const pairs = await getJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${addrs.slice(i, i + 30).join(',')}`);
      for (const p of pairs || []) {
        for (const side of ['baseToken', 'quoteToken']) {
          const a = p[side]?.address?.toLowerCase(); if (!a || !addrs.includes(a)) continue;
          const liq = p.liquidity?.usd || 0;
          const px = side === 'baseToken' ? parseFloat(p.priceUsd) : parseFloat(p.priceUsd) / parseFloat(p.priceNative);
          if (!(px > 0)) continue;
          if (!out[a] || liq > out[a].liq) out[a] = { px, liq, ch: side === 'baseToken' ? p.priceChange?.h24 ?? null : null, pair: p.pairAddress, url: p.url, info: p.info, side };
        }
      }
    } catch (e) { warn(`DexScreener ${chain}: ${e.message}`); }
  }
  return out;
}

export async function geckoterminalPrices(net, addrs) {
  const out = {};
  for (let i = 0; i < addrs.length; i += 30) {
    try {
      const r = await getJSON(`https://api.geckoterminal.com/api/v2/simple/networks/${net}/token_price/${addrs.slice(i, i + 30).join(',')}?include_24hr_price_change=true&include_total_reserve_in_usd=true`);
      const a = r?.data?.attributes || {};
      for (const [addr, p] of Object.entries(a.token_prices || {})) {
        const px = parseFloat(p), liq = parseFloat(a.total_reserve_in_usd?.[addr] || 0);
        if (px > 0) out[addr.toLowerCase()] = { px, liq, ch: a.h24_price_change_percentage?.[addr] != null ? parseFloat(a.h24_price_change_percentage[addr]) : null };
      }
    } catch (e) { if (!String(e.message).includes('404')) warn(`GeckoTerminal ${net}: ${e.message}`); }
  }
  return out;
}

export async function jupiterPrices(mints) {
  const out = {};
  for (let i = 0; i < mints.length; i += 50) {
    try {
      const r = await getJSON(`https://lite-api.jup.ag/price/v3?ids=${mints.slice(i, i + 50).join(',')}`);
      for (const [m, v] of Object.entries(r || {})) if (v?.usdPrice) out[m] = { px: v.usdPrice, ch: v.priceChange24h ?? null, liq: v.liquidity ?? null };
    } catch (e) { warn('Jupiter precios: ' + e.message); }
  }
  return out;
}

// ------------------------------------------------------------------ Hyperliquid market data (shared)
export const HL = { mids: {}, prev: {}, spot: {}, spotByIndex: {}, spotPairOf: {}, tokens: {}, ok: false };
const hlPost = (body) => getJSON('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
export { hlPost };

export async function loadHyperliquidMarkets() {
  try { HL.mids = await hlPost({ type: 'allMids' }); } catch (e) { warn('Hyperliquid precios: ' + e.message); }
  try {
    const [meta, ctxs] = await hlPost({ type: 'metaAndAssetCtxs' });
    meta.universe.forEach((u, i) => { const c = ctxs[i]; if (c) HL.prev[u.name] = parseFloat(c.prevDayPx); });
  } catch (e) { warn('Hyperliquid perps meta: ' + e.message); }
  try {
    const [meta, ctxs] = await hlPost({ type: 'spotMetaAndAssetCtxs' });
    const byCoin = Object.fromEntries(ctxs.map((c) => [c.coin, c])); // ctxs are NOT aligned with universe order
    for (const t of meta.tokens) { HL.tokens[t.name] = t; HL.spotByIndex[t.index] = t; }
    for (const u of meta.universe) {
      const [b, q] = u.tokens; if (q !== 0) continue;
      const c = byCoin[u.name]; if (!c) continue;
      const name = HL.spotByIndex[b]?.name; if (!name) continue;
      const px = parseFloat(c.midPx ?? c.markPx), prev = parseFloat(c.prevDayPx), vol = parseFloat(c.dayNtlVlm || 0);
      if (px > 0 && (!HL.spot[name] || vol > HL.spot[name].vol)) { HL.spot[name] = { px, prev, vol, pair: u.name }; HL.spotPairOf[name] = u.name; }
    }
    HL.pairToken = {};
    for (const u of meta.universe) HL.pairToken[u.name] = { base: HL.spotByIndex[u.tokens[0]]?.name, quote: HL.spotByIndex[u.tokens[1]]?.name };
    HL.ok = true;
  } catch (e) { warn('Hyperliquid spot meta: ' + e.message); }
}
export function hlPerpPx(coin) { const p = parseFloat(HL.mids[coin] || 0); const prev = HL.prev[coin]; return p ? { px: p, ch: prev ? (p / prev - 1) * 100 : null, src: 'hyperliquid' } : null; }
export function hlSpotPx(name) {
  if (name === 'USDC') return { px: 1, ch: 0, src: 'hyperliquid' };
  const s = HL.spot[name];
  // Thin HL spot books are unreliable: require some volume, else fall back to the perp mid if it exists.
  if (s && s.vol >= 1000) return { px: s.px, ch: s.prev ? (s.px / s.prev - 1) * 100 : null, src: 'hyperliquid' };
  return hlPerpPx(name.replace(/^U(?=BTC|ETH|SOL)/, '')) || (s ? { px: s.px, ch: null, src: 'hyperliquid', thin: true } : null);
}

// ------------------------------------------------------------------ historical prices
// cache: state.px[key] = [[hourTs, px], ...] sorted. Points older than 35 days are thinned to one per day.
let CACHE = {};
export function useHistoryCache(obj) { CACHE = obj; }
// Live prices recorded by every run (key -> [[t, px]]): the same prices the NAV snapshot of that run used. When one
// exists within LIVE_WINDOW of the time asked, pxAt uses it, so the split of a day by asset is valued with exactly
// the prices that measured the fund at the start and end of the day.
let LIVE = {};
export function useLiveCache(obj) { LIVE = obj; }
const LIVE_WINDOW = 12 * 60e3;
const HOUR = 3600e3;

async function hlCandles(coin, from, to) {
  const out = [];
  let start = from;
  while (start < to) {
    const end = Math.min(to, start + 4900 * HOUR);
    try {
      const c = await hlPost({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start, endTime: end } });
      for (const k of c || []) out.push([k.t + HOUR, parseFloat(k.c)]); // close price, at the close time
    } catch (e) { warn(`Precio histórico ${coin}: ${e.message}`); break; }
    start = end + 1;
  }
  return out;
}

async function gtOhlcv(net, pool, token, from, to) {
  const out = [];
  let before = Math.floor(to / 1000) + 3600;
  for (let page = 0; page < 6; page++) {
    try {
      const r = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${pool}/ohlcv/hour?aggregate=1&limit=1000&currency=usd&token=${token}&before_timestamp=${before}`);
      const list = r?.data?.attributes?.ohlcv_list || [];
      for (const k of list) out.push([k[0] * 1000 + HOUR, k[4]]); // close price, at the close time
      if (list.length < 1000) break;
      before = Math.min(...list.map((k) => k[0]));
      if (before * 1000 < from) break;
    } catch (e) { warn(`Precio histórico GeckoTerminal ${net}: ${e.message}`); break; }
  }
  return out.filter(([t]) => t >= from - 2 * HOUR);
}

// How to get history for a token: HL perp/spot candles or a GeckoTerminal pool.
function histSource(t) {
  if (t.hlPerpCoin) return { kind: 'hl', coin: t.hlPerpCoin };
  const g = t.group;
  if (isStableGroup(g) && t.stableOk !== false) return { kind: 'const' };
  // a contract token only borrows the price of its symbol (ETH, HYPE…) when it is the real one: listed, or with a
  // market of its own. Fake tokens copy symbols and emit fake transfers out of the wallet (address poisoning,
  // 2026-12-09: a fake "ETH" on Robinhood Chain made a 1,98 ETH withdrawal appear that never happened).
  if (HL.mids[g] && !g.startsWith('@') && (t.native || !(t.addr || t.mint) || t.listed || PX[t.key]?.px)) return { kind: 'hl', coin: g };
  if (t.hlName && HL.spotPairOf[t.hlName]) return { kind: 'hl', coin: HL.spotPairOf[t.hlName] };
  if (HL.spotPairOf[g] && HL.spot[g]?.vol > 10000) return { kind: 'hl', coin: HL.spotPairOf[g] };
  if (t.pool && t.gtNet) return { kind: 'gt', net: t.gtNet, pool: t.pool, token: t.addr || t.mint };
  return null;
}

export async function ensureHistory(key, from, to = Date.now()) {
  const t = TOK[key]; if (!t || outOfTime(60e3)) return;
  const src = histSource(t); if (!src || src.kind === 'const') return;
  const pts = (CACHE[key] ||= []);
  const have0 = pts.length ? pts[0][0] : Infinity, have1 = pts.length ? pts[pts.length - 1][0] : -Infinity;
  const ranges = [];
  if (from < have0 - HOUR) ranges.push([from - 2 * HOUR, Math.min(to, have0)]);
  if (to > have1 + HOUR) ranges.push([Math.max(from, have1 + 1), to]);
  for (const [a, b] of ranges) {
    const got = src.kind === 'hl' ? await hlCandles(src.coin, a, b) : await gtOhlcv(src.net, src.pool, src.token, a, b);
    pts.push(...got.filter(([, p]) => p > 0));
  }
  if (ranges.length) {
    const m = new Map(pts.map(([x, y]) => [x, y]));
    const sorted = [...m.entries()].sort((a, b) => a[0] - b[0]);
    const cut = Date.now() - 35 * 864e5, thin = []; let lastDay = '';
    for (const [x, y] of sorted) { if (x < cut) { const d = new Date(x).toISOString().slice(0, 10); if (d === lastDay) { thin[thin.length - 1] = [x, y]; continue; } lastDay = d; } thin.push([x, y]); }
    CACHE[key] = thin;
  }
}

const missingHist = new Set();
// Price of a token at time t (USD). Falls back to the current price and records a warning.
export function pxAt(key, t) {
  const tk = TOK[key]; if (!tk) return null;
  if (isStableGroup(tk.group) && tk.stableOk !== false) return 1;
  const lv = LIVE[key];
  if (lv?.length) {
    let lo = 0, hi = lv.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (lv[m][0] < t) lo = m + 1; else hi = m; }
    const near = [lv[lo], lv[lo - 1]].filter(Boolean).sort((a, b) => Math.abs(a[0] - t) - Math.abs(b[0] - t))[0];
    if (near && Math.abs(near[0] - t) <= LIVE_WINDOW) return near[1];
  }
  // a contract token with no listing, no market and no pool of its own has no price but the fund's own swaps:
  // never one borrowed from its symbol (a cached series from before this rule included)
  const unpriced = (tk.addr || tk.mint) && !tk.native && !tk.listed && !PX[key]?.px && !tk.pool && !tk.hlPerpCoin && !tk.hlName;
  const pts = unpriced ? null : CACHE[key];
  if (pts?.length) {
    let lo = 0, hi = pts.length - 1;
    if (t <= pts[0][0]) return pts[0][1];
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pts[m][0] <= t) lo = m; else hi = m - 1; }
    return pts[lo][1];
  }
  if (tk.implied?.length) { // prices implied by the fund's own swaps
    let best = tk.implied[0]; for (const p of tk.implied) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p; return best[1];
  }
  const cur = PX[key]?.px;
  if (cur != null && !missingHist.has(key)) { missingHist.add(key); log(`Sin precio histórico para ${tk.sym}; se usa el actual`); }
  return cur ?? null;
}
// Top GeckoTerminal pool (by liquidity) of a token, for its price history. null when none has >= 5.000 USD.
export async function gtTopPool(net, addr) {
  const r = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${addr}/pools?page=1`);
  const best = (r?.data || []).map((p) => ({ a: p.attributes?.address, liq: parseFloat(p.attributes?.reserve_in_usd || 0) })).sort((x, y) => y.liq - x.liq)[0];
  return best && best.liq >= 5000 ? best.a : null;
}
export const hasHistory = (key) => !!CACHE[key]?.length || isStableGroup(TOK[key]?.group);
export { sleep };
