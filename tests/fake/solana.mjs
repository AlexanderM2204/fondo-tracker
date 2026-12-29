// A made-up Solana server, slow or down, on a virtual clock: nothing here waits for real. The run starts when this is loaded.
process.env.RUN_BUDGET_MIN = '7'; // as in update.yml
let now = Date.parse('2026-12-29T18:50:00Z'); const queue = [];
Date.now = () => now;
const at = (ms, f) => { queue.push([now + ms, f]); queue.sort((a, b) => a[0] - b[0]); };
globalThis.setTimeout = (f, ms = 0, ...a) => { at(ms, () => f(...a)); return 0; };
export const finish = async (p) => { let done = false; p.finally(() => { done = true; }).catch(() => {}); for (;;) { await new Promise(setImmediate); if (done) return p; const x = queue.shift(); if (!x) throw new Error('nothing left to wait for'); now = Math.max(now, x[0]); x[1](); } };

export const { solanaWallet } = await import('../../collector/lib/solana.mjs');

export const ME = 'Wallet1', T0 = now;
const USDC = 'MintUSDC', IMG = 'MintIMG', T = now;
const accounts = Array.from({ length: 13 }, (_, i) => 'Account' + i);
// two new transactions of the wallet: buys 100 IMG for 500 USDC, and 50 more for 250. The second only shows up on a token account
const swapTx = (usdc, img) => ({ blockTime: T / 1000 - 600, transaction: { message: { accountKeys: [ME, 'Account0', 'Account1'], instructions: [] } }, meta: { err: null, fee: 5000, preBalances: [1e9, 0, 0], postBalances: [1e9 - 5000, 0, 0],
  preTokenBalances: [{ accountIndex: 1, owner: ME, mint: USDC, uiTokenAmount: { uiAmountString: String(usdc) } }], postTokenBalances: [{ accountIndex: 2, owner: ME, mint: IMG, uiTokenAmount: { uiAmountString: String(img) } }] } });
const TX = { sig1: swapTx(500, 100), sig2: swapTx(250, 50) };
export function slowSolana(ms, { dead, txDown, lag = 0 } = {}) { // lag: how many times each transaction is answered as not there yet
  const seen = { together: 0, max: 0 }, asked = {};
  globalThis.fetch = (url, o) => new Promise((ok, no) => {
    if (!o?.body) return at(100, () => ok(new Response(JSON.stringify(/price/.test(url) ? {} : []))));
    const { method, params: [a] } = JSON.parse(o.body);
    seen.max = Math.max(seen.max, ++seen.together);
    at(ms, () => {
      seen.together--;
      if (dead || (txDown && method === 'getTransaction')) return no(new Error('The operation was aborted due to timeout'));
      const r = method === 'getBalance' ? { value: 1e9 } : method === 'getTokenAccountsByOwner' ? { value: [] } : method === 'getTransaction' ? ((asked[a] = (asked[a] || 0) + 1) > lag ? TX[a] : null) : a === ME ? [{ signature: 'sig1' }] : a === 'Account0' ? [{ signature: 'sig2' }] : [];
      ok(new Response(JSON.stringify({ result: r })));
    });
  });
  return seen;
}
export const state = () => ({ sigs: {}, pending: [], protoRound: 1, retryRound: 1, accounts: Object.fromEntries([ME, ...accounts].map((a) => [a, { head: 'old', done: true }])) });
export const clock = { get now() { return now; }, set(t) { now = Math.max(now, t); } };
