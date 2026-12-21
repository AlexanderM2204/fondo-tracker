// Shared helpers: logging (never addresses or balances: the repo logs are public), throttled fetch, JSON-RPC.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
export const warnings = [];
export function warn(msg) {
  if (!warnings.includes(msg)) warnings.push(msg);
  log('AVISO', msg);
}

// Minimum spacing between requests to the same host (ms). Public endpoints rate-limit aggressively.
const SPACING = {
  'api.coingecko.com': 6500,
  'api.geckoterminal.com': 2600,
  'api.dexscreener.com': 250,
  'lite-api.jup.ag': 350,
  'api.mainnet-beta.solana.com': 260,
  'rpc.hyperliquid.xyz': 450,
  'rpc.mainnet.chain.robinhood.com': 750,
  'arb1.arbitrum.io': 150,
  'mainnet.base.org': 250,
  'api.hyperliquid.xyz': 120,
  'api.trongrid.io': 1200,
};
const last = {};
async function throttle(url) {
  let h; try { h = new URL(url).host; } catch { return; }
  const gap = SPACING[h] ?? 120;
  const wait = (last[h] || 0) + gap - Date.now();
  last[h] = Math.max(Date.now(), (last[h] || 0) + gap);
  if (wait > 0) await sleep(wait);
}

export let requestCount = 0;
export const rateLimited = {}; // host -> number of 429 answers (for the timing report)

// Exponential backoff on 429 (honours Retry-After): 5, 10, 20, 40 s. Other transient errors: 1.5, 3, 4.5 s.
function backoff(i, e) {
  if (e.retryAfter) return Math.min(60000, e.retryAfter * 1000);
  return e.rate ? 5000 * 2 ** i : 1500 * (i + 1);
}

export async function getJSON(url, opts = {}, tries = 5) {
  for (let i = 0; i < tries; i++) {
    await throttle(url);
    requestCount++;
    try {
      const r = await fetch(url, {
        ...opts,
        headers: { accept: 'application/json', 'user-agent': 'fondo-tracker/2.0', ...(opts.headers || {}) },
        signal: AbortSignal.timeout(30000),
      });
      if (r.status === 429) { rateLimited[host(url)] = (rateLimited[host(url)] || 0) + 1; throw Object.assign(new Error('HTTP 429'), { rate: true, retryAfter: parseInt(r.headers.get('retry-after') || '0', 10) || 0 }); }
      if (r.status >= 500) throw new Error('HTTP ' + r.status);
      if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { fatal: true });
      return await r.json();
    } catch (e) {
      if (e.fatal || i === tries - 1 || outOfTime(15000)) throw e;
      await sleep(backoff(i, e));
    }
  }
}

export const host = (u) => { try { return new URL(u).host; } catch { return String(u); } };

// JSON-RPC over a list of endpoints: tries them in order, backs off on rate limits.
export async function rpc(urls, method, params, tries = 5) {
  const list = Array.isArray(urls) ? urls : [urls];
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const url = list[i % list.length];
    try {
      await throttle(url);
      requestCount++;
      const r = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'fondo-tracker/2.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000),
      });
      if (r.status === 429) { rateLimited[host(url)] = (rateLimited[host(url)] || 0) + 1; throw Object.assign(new Error('HTTP 429 Too Many Requests'), { rate: true, retry: true, retryAfter: parseInt(r.headers.get('retry-after') || '0', 10) || 0 }); }
      const text = await r.text();
      let j; try { j = JSON.parse(text); } catch { throw Object.assign(new Error('HTTP ' + r.status), { retry: true }); }
      if (j.error) {
        const msg = String(j.error.message || JSON.stringify(j.error));
        const rate = /rate|too many|429|request limit/i.test(msg) && !/range|spans|blocks/i.test(msg);
        // "block not found" / "header not found": load-balanced RPCs (mainnet.base.org) give the head from one node and
        // send the next call to a node a block behind. 2026-12-15: 25/40 head reads failed, all 25 worked 1.5 s later;
        // without the retry Base warned "historial incompleto" in ~40% of runs.
        // 2026-12-21: Solana's public RPC sometimes answers "Failed to query long-term storage" or "Transaction <sig> not
        // found" (a node that lacks the signature used as `until`/`before`). Both are node-side gaps; the next try goes to
        // the other RPC. Without the retry ~7% of runs warned "Solana firmas" and the new signatures waited a run.
        const lagging = /block not found|header not found|unknown block|long-term storage|transaction \w+ not found/i.test(msg);
        const retry = rate || lagging || (/timeout|busy|limit/i.test(msg) && !/range|spans|blocks/i.test(msg));
        if (rate) rateLimited[host(url)] = (rateLimited[host(url)] || 0) + 1;
        throw Object.assign(new Error(msg.slice(0, 160)), { retry, rate, rpcError: true });
      }
      return j.result;
    } catch (e) {
      lastErr = e;
      if ((e.rpcError && !e.retry) || outOfTime(15000)) throw e;
      if (i < tries - 1) await sleep(backoff(i, e));
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------------ time budget and per-source timing
// Each run has a budget (RUN_BUDGET_MIN, default 8 min). Long history loops check it, save their progress in the
// state and continue in the next run, so no run gets near the 10-minute mark.
const T_START = Date.now();
const BUDGET = (parseFloat(process.env.RUN_BUDGET_MIN || '8')) * 60e3;
export const elapsed = () => Date.now() - T_START;
export const outOfTime = (reserve = 0) => elapsed() > BUDGET - reserve;
// History work stops earlier so prices, analytics and writing always fit.
export const historyTimeLeft = () => elapsed() < BUDGET - 150e3;
export const timings = [];
export async function timed(name, fn) {
  const t0 = Date.now(), r0 = requestCount;
  try { return await fn(); }
  finally { timings.push({ name, ms: Date.now() - t0, req: requestCount - r0 }); log(`[tiempo] ${name}: ${((Date.now() - t0) / 1000).toFixed(1)} s, ${requestCount - r0} pedidos`); }
}

export const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
export const dayKey = (t) => new Date(t - 3 * 3600e3).toISOString().slice(0, 10); // Buenos Aires (UTC-3) calendar day
