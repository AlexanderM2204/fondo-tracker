// A made-up Solana wallet that uses Jupiter limit orders, served by net.mjs. FAKE_SOL = how many of these transactions
// have happened. What goes into an order stays in the vault, an account only this wallet uses and that signs with it to cancel.
//   buy 100 IMG for 500 (average 5) · sell 50 for 300 (+50) · order with the other 50 · cancel · order again
//   20 are sold in the vault for 130 (+30) and the dollars come back · another cancel brings back the 30 left, worth 6 (+30)
const at = (d, h = 12, m = 0) => Date.parse(`2026-12-${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
export const SOLW = 'WaLLetSoLanaPrueba', VAULT = 'BoVedaDeOrdenes';
const FIN = '0x' + '1'.repeat(40), POOL = 'PooL', KEEPER = 'KeePer', USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', IMG = 'IMGmint';
const LIST = [ // time, signers, [[mint, from, to, qty]]
  [at(15), [FIN], [[USDC, FIN, SOLW, 1000]]],
  [at(16), [SOLW], [[USDC, SOLW, POOL, 500], [IMG, POOL, SOLW, 100]]],
  [at(17), [SOLW], [[IMG, SOLW, POOL, 50], [USDC, POOL, SOLW, 300]]],
  [at(18), [SOLW], [[IMG, SOLW, VAULT, 50]]],
  [at(18, 12, 20), process.env.FAKE_FRIEND ? [VAULT] : [SOLW, VAULT], // FAKE_FRIEND: it is a person, who sends them back on their own
    [[IMG, VAULT, SOLW, 50]]],
  [at(19), [KEEPER, SOLW], [[IMG, SOLW, VAULT, 50]]],
  [at(19, 13), [KEEPER, VAULT], [[IMG, VAULT, POOL, 20], [USDC, POOL, VAULT, 130]]],
  [at(19, 13, 1), [KEEPER, VAULT], [[USDC, VAULT, SOLW, 130]]],
  [at(19, 14), [SOLW, VAULT], [[IMG, VAULT, SOLW, 30]]],
];
const N = +(process.env.FAKE_SOL || 0), done = LIST.slice(0, N).map(([t, signers, moves], i) => ({ sig: 'sol' + i, t, signers, moves })), acct = (o, m) => `${o}/${m}`;
const bal = {}, before = (o, m) => bal[acct(o, m)] || 0;
for (const x of done) {
  x.pre = {}; x.post = {};
  for (const [m, a, b] of x.moves) for (const o of [a, b]) x.pre[acct(o, m)] = before(o, m);
  for (const [m, a, b, q] of x.moves) { bal[acct(a, m)] = before(a, m) - q; bal[acct(b, m)] = before(b, m) + q; }
  for (const k of Object.keys(x.pre)) x.post[k] = bal[k];
}
const row = (keys, big) => ([k, q]) => { const [owner, mint] = k.split('/'); return { accountIndex: keys.indexOf(k), owner, mint, uiTokenAmount: { uiAmountString: String(q + (owner === POOL || owner === FIN ? big : 0)) } }; };
export function solana(method, [a, b]) {
  if (method === 'getBalance') return { value: 0 };
  if (method === 'getTokenAccountsByOwner') return { value: b.programId.startsWith('TokenzQ') ? [] : Object.entries(bal).filter(([k, q]) => k.startsWith(a + '/') && q > 0).map(([k, q]) => ({ pubkey: k, account: { data: { parsed: { info: { mint: k.split('/')[1], tokenAmount: { uiAmountString: String(q) } } } } } })) };
  if (method === 'getSignaturesForAddress') { const l = done.filter((x) => x.signers.includes(a) || x.pre[a] !== undefined).reverse(), i = l.findIndex((x) => x.sig === b.until); return (i < 0 ? l : l.slice(0, i)).map((x) => ({ signature: x.sig, blockTime: x.t / 1000, err: null })); }
  if (method === 'getTransaction') {
    const x = done.find((y) => y.sig === a), keys = [...x.signers, ...Object.keys(x.pre)], zero = keys.map(() => 0);
    return { blockTime: x.t / 1000, transaction: { message: { accountKeys: keys.map((pubkey, i) => ({ pubkey, signer: i < x.signers.length })), instructions: [{ programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }] } }, meta: { err: null, fee: 5000, preBalances: zero.with(0, 5000), postBalances: zero, preTokenBalances: Object.entries(x.pre).map(row(keys, 1e6)), postTokenBalances: Object.entries(x.post).map(row(keys, 1e6)) } };
  }
  throw new Error('fake Solana: ' + method);
}
export function jupiter(p) {
  const px = { [USDC]: 1, [IMG]: 6 };
  if (p.startsWith('/price/')) return Object.fromEntries(new URLSearchParams(p.split('?')[1]).get('ids').split(',').filter((m) => px[m]).map((m) => [m, { usdPrice: px[m], priceChange24h: 0, liquidity: 75000 }]));
  const m = p.split('query=')[1]; return px[m] ? [{ id: m, symbol: m === USDC ? 'USDC' : 'IMG', name: m, decimals: 6, tags: [], isVerified: m === USDC }] : [];
}
