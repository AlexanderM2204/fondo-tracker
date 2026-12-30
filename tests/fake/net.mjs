// Fake internet for the end-to-end test. Loaded with `node --import` before the collector: replaces fetch with one that
// answers from story.mjs in the format of each real source, sets the clock to the story's date and skips the waits
// between requests. An address the story does not know is an error, so nothing can reach the real network.
import { NOW, EVM, HLW, TXS, HL_FACTS, NATIVE, BALANCES, TOKENS, tokaPx, btcPx, ETH_PX } from './story.mjs';
import { solana, jupiter } from './orders.mjs';

const realNow = Date.now.bind(Date), t0 = realNow();
Date.now = () => NOW + (realNow() - t0);
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, _ms, ...a) => realTimeout(f, 0, ...a);

const HOUR = 3600e3, BLOCK0 = Date.parse('2026-11-01T00:00:00Z'), BLOCK_MS = 60e3; // one block a minute
const blockOf = (t) => Math.floor((t - BLOCK0) / BLOCK_MS) + 1;
const hex = (n) => '0x' + n.toString(16), h64 = (n) => n.toString(16).padStart(64, '0');
const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
const raw = (q, dec) => BigInt(Math.round(q * 1e6)) * 10n ** BigInt(dec) / 1000000n;
const candles = (f, from, to) => { const out = []; for (let t = Math.ceil(from / HOUR) * HOUR; t < Math.min(to, NOW); t += HOUR) out.push([t, f(t + HOUR)]); return out; };

function hyperliquid(b) {
  const mine = b.user?.toLowerCase() === HLW, F = process.env.FAKE_FAIL || '';
  if (F && b.type === F) return json({ error: 'fake failure' }, 400);
  switch (b.type) {
    case 'allMids': return json(b.dex ? {} : { BTC: String(btcPx(NOW)), ETH: String(ETH_PX) });
    case 'metaAndAssetCtxs': return json([{ universe: [{ name: 'BTC' }, { name: 'ETH' }] }, [{ prevDayPx: String(btcPx(NOW)) }, { prevDayPx: String(ETH_PX) }]]);
    case 'spotMetaAndAssetCtxs': return json([{ tokens: [{ name: 'USDC', index: 0 }], universe: [] }, []]);
    case 'perpDexs': return json([null]);
    case 'clearinghouseState': return json(mine ? { marginSummary: { accountValue: String(HL_FACTS.accountValue) }, assetPositions: [{ position: HL_FACTS.position }] } : { marginSummary: { accountValue: '0' }, assetPositions: [] });
    case 'spotClearinghouseState': return json({ balances: [] });
    case 'userFillsByTime': return json(mine ? HL_FACTS.fills.filter((x) => x.time >= b.startTime) : []);
    // FAKE_DAILY: the payments come grouped by day, as Hyperliquid returns the ones older than about 8 days
    case 'userFunding': return json(mine ? HL_FACTS.funding.map((x) => (process.env.FAKE_DAILY ? { ...x, time: Math.floor(x.time / 864e5) * 864e5, delta: { ...x.delta, nSamples: 1 } } : x)).filter((x) => x.time >= b.startTime) : []);
    case 'userNonFundingLedgerUpdates': return json(mine && HL_FACTS.deposit.t >= b.startTime ? [{ time: HL_FACTS.deposit.t, hash: '0x' + '9'.repeat(64), delta: { type: 'deposit', usdc: String(HL_FACTS.deposit.usd) } }] : []);
    case 'candleSnapshot': { const f = { BTC: btcPx, ETH: () => ETH_PX }[b.req.coin]; return json(f ? candles(f, b.req.startTime, b.req.endTime).map(([t, c]) => ({ t, c: String(c) })) : []); }
    case 'delegatorSummary': case 'activeAssetData': return json({});
    case 'userVaultEquities': case 'portfolio': case 'frontendOpenOrders': return json([]);
    case 'userAbstraction': return json('default');
    default: throw new Error('fake Hyperliquid: ' + b.type);
  }
}

const NET_OF = [['Ethereum', /eth\.|ethereum|mainnet\.gateway\.tenderly/], ['Base', /base/]];
const netOf = (host) => NET_OF.find(([, re]) => re.test(host))?.[0] || host;
function rpcResult(net, method, p) {
  switch (method) {
    case 'eth_blockNumber': return hex(blockOf(NOW));
    case 'eth_getBlockByNumber': { const n = parseInt(p[0], 16); return { timestamp: hex((BLOCK0 + n * BLOCK_MS) / 1000), transactions: [] }; }
    case 'eth_getBalance': return hex(BigInt(Math.round((NATIVE[net]?.[p[0].toLowerCase()] || 0) * 1e9)) * 10n ** 9n);
    case 'eth_getTransactionCount': return '0x0';
    case 'eth_getCode': return '0x60';
    case 'eth_getLogs': return [];
    case 'eth_call': { // Multicall3 aggregate3 of balanceOf
      const d = p[0].data.slice(10), w = (i) => d.slice(i * 64, i * 64 + 64), n = parseInt(w(1), 16);
      let head = '', body = '', off = n * 32;
      for (let i = 0; i < n; i++) {
        const o = parseInt(w(2 + i), 16) / 32 + 2, token = '0x' + w(o).slice(24), who = '0x' + d.slice((o + 4) * 64 + 8 + 24, (o + 4) * 64 + 8 + 64);
        const tok = Object.values(TOKENS).find((x) => x.addr === token), q = who === EVM ? BALANCES[net]?.[token] || 0 : 0;
        head += h64(off); body += h64(1) + h64(64) + h64(32) + h64(tok ? raw(q, tok.dec) : 0n); off += 128;
      }
      return '0x' + h64(32) + h64(n) + head + body;
    }
    default: throw new Error('fake RPC: ' + method);
  }
}

function blockscout(net, path) {
  if (path.endsWith('/stats')) return json({});
  const PAGE = 3, from = +(/[?&]from=(\d+)/.exec(path)?.[1] || 0); // newest first, a few per page, like the real one
  const paged = (items) => json({ items: items.slice(from, from + PAGE), next_page_params: from + PAGE < items.length ? { from: from + PAGE } : null });
  const [, who, what] = /addresses\/(0x\w+)\/([\w-]+)/.exec(path), me = who.toLowerCase(), list = TXS.filter((x) => x.net === net).sort((a, b) => b.t - a.t);
  const base = (x) => ({ timestamp: new Date(x.t).toISOString(), block_number: blockOf(x.t) });
  if (what === 'token-transfers') return paged(list.flatMap((x) => x.moves.map(([tok, from, to, q], i) => ({ ...base(x), transaction_hash: x.hash, log_index: i, token: { address_hash: tok.addr, symbol: tok.sym, name: tok.name, decimals: String(tok.dec) }, from: { hash: from }, to: { hash: to }, total: { value: String(raw(q, tok.dec)) } }))).filter((x) => x.from.hash === me || x.to.hash === me));
  if (what === 'transactions') return paged(list.filter((x) => x.from === me || (x.native && me === EVM)).map((x) => ({ ...base(x), hash: x.hash, status: x.ok ? 'ok' : 'error', from: { hash: x.from }, to: { hash: x.native ? me : '0x' + 'd'.repeat(40) }, value: String(raw(x.native, 18)), fee: { value: String(raw(x.gas, 18)) } })));
  return json({ items: [] });
}

const toka = TOKENS.TOKA.addr;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url)), body = opts.body ? JSON.parse(opts.body) : null, h = u.host, p = u.pathname + u.search;
  if (h === 'api.hyperliquid.xyz') return hyperliquid(body);
  if (/solana/.test(h)) return json({ jsonrpc: '2.0', id: 1, result: solana(body.method, body.params) });
  if (h === 'lite-api.jup.ag') return json(jupiter(p));
  if (body?.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: rpcResult(netOf(h), body.method, body.params) });
  if (/^(eth|base)\.blockscout\.com$/.test(h)) return blockscout(netOf(h), p);
  if (h.endsWith('blockscout.com')) return json({}, 404);
  if (h === 'tokens.coingecko.com') return json({ tokens: [] });
  if (h === 'api.coingecko.com' || h === 'app.hyperliquid.xyz') return json({}, 404);
  if (h === 'api.dexscreener.com') {
    const pair = (token, px, id) => ({ baseToken: { address: token }, quoteToken: { address: '0x' + '0'.repeat(40) }, liquidity: { usd: 1e6 }, priceUsd: String(px), priceNative: '1', priceChange: { h24: 0 }, pairAddress: id, url: 'https://dexscreener.com/x/' + id });
    const known = [[TOKENS.USDC.addr, 1, '0xusdc'], [TOKENS.BUSDC.addr, 1, '0xusdc'], ...(process.env.FAKE_NO_TOKA ? [] : [[toka, tokaPx(NOW), '0xpool']])];
    return json(known.filter(([a]) => p.includes(a)).map((x) => pair(...x)));
  }
  if (h === 'api.geckoterminal.com') {
    if (p.includes('/pools/0xpool/ohlcv')) return json({ data: { attributes: { ohlcv_list: candles(tokaPx, NOW - 30 * 864e5, NOW).slice(-900).reverse().map(([t, c]) => [t / 1000, c, c, c, c, 1]) } } });
    if (p.includes('/token_price/')) return json({ data: { attributes: { token_prices: {} } } });
    if (p.endsWith('/networks/solana/tokens/IMGmint/info')) return json({ data: { attributes: { description: 'Make a game without coding.', websites: [] } } });
    if (p.endsWith('/pools?page=1')) return json({ data: [] });
    return json({}, 404);
  }
  if (h === 'fred.stlouisfed.org') return new Response('DATE,DGS3MO\n2026-12-01,4.00\n');
  throw new Error('fake internet: no answer for ' + h + p);
};
