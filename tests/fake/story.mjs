// A made-up fund whose every number can be worked out by hand. The fake internet (net.mjs) serves these facts in the
// format of the real sources, the real collector reads them, and EXPECT holds the answers.
// Nothing here is real: wallets, tokens, prices and transactions are invented.
export const PASSWORD = 'clave-de-prueba';
export const NOW = Date.parse('2026-12-20T15:00:00Z');
const at = (d, h = 12) => Date.parse(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`);
const addr = (c) => '0x' + c.repeat(40);
const tx = (n) => '0x' + String(n).padStart(64, '0');

export const EVM = addr('a'), HLW = addr('b'), OUTSIDE = addr('c'), ROUTER = addr('d'), BRIDGE = addr('e'), FINANCIERA = addr('1'), BLOFIN = addr('2');
export const WALLETS = [{ id: 'hl', label: 'Hyperliquid', address: HLW, type: 'evm' }, { id: 'evm', label: 'EVM', address: EVM, type: 'evm' }];
export const CAPITAL = { objetivo: 20000, fuentes: { financiera: [FINANCIERA], blofin: [BLOFIN] }, tramos: [{ nombre: 'Tramo 1', bruto: 10000, comision_pct: 2, fecha: '2026-12-02', blofin: 300 }] };

const T = {
  USDC: { addr: addr('3'), sym: 'USDC', name: 'USD Coin', dec: 6 }, BUSDC: { addr: addr('4'), sym: 'USDC', name: 'USD Coin', dec: 6 },
  TOKA: { addr: addr('5'), sym: 'TOKA', name: 'Token A de prueba', dec: 18 }, TOKB: { addr: addr('6'), sym: 'TOKB', name: 'Token B sin precio', dec: 18 },
};
// price of TOKA over time (hourly candles); ETH is flat at 3.000 so gas is easy to value; TOKB has no price anywhere
export const tokaPx = (t) => (t < at(4, 6) ? 20 : t < at(6, 6) ? 30 : t < at(14, 6) ? 40 : 50);
export const btcPx = (t) => (t < at(12, 6) ? 60000 : t < at(13, 6) ? 64000 : 62000);
export const ETH_PX = 3000;

// [network, tx, time, signed by, gas in ETH, transfers [[token, from, to, qty]], native value sent to the wallet, ok]
const GAS = 0.001;
export const TXS = [
  { net: 'Ethereum', n: 1, t: at(2), from: FINANCIERA, moves: [[T.USDC, FINANCIERA, EVM, 9500]] },                                   // capital: 10.000 − 2% − 300 through BloFin
  { net: 'Ethereum', n: 2, t: at(2, 13), from: BLOFIN, native: 0.1 },                                                                  // 300 USD of gas
  { net: 'Ethereum', n: 3, t: at(3, 11), from: EVM, gas: GAS },                                                                       // approval: only gas
  { net: 'Ethereum', n: 4, t: at(3), from: EVM, gas: GAS, moves: [[T.USDC, EVM, ROUTER, 2000], [T.TOKA, ROUTER, EVM, 100]] },         // buy 100 at 20
  { net: 'Ethereum', n: 5, t: at(4, 11), from: EVM, gas: GAS, ok: false },                                                            // failed transaction: only gas
  { net: 'Ethereum', n: 6, t: at(4), from: EVM, gas: GAS, moves: [[T.USDC, EVM, ROUTER, 3000], [T.TOKA, ROUTER, EVM, 100]] },         // buy 100 at 30 → average 25
  { net: 'Ethereum', n: 7, t: at(6), from: EVM, gas: GAS, moves: [[T.TOKA, EVM, ROUTER, 80], [T.USDC, ROUTER, EVM, 3200]] },          // sell 80 at 40 → +1.200
  { net: 'Ethereum', n: 8, t: at(7), from: EVM, gas: GAS, moves: [[T.USDC, EVM, BRIDGE, 1000]] },                                     // bridge to Base…
  { net: 'Base', n: 9, t: at(7) + 5 * 60e3, from: BRIDGE, moves: [[T.BUSDC, BRIDGE, EVM, 995]] },                                     // …arrives with 5 less
  { net: 'Base', n: 10, t: at(8), from: EVM, gas: 0, moves: [[T.BUSDC, EVM, ROUTER, 400], [T.TOKB, ROUTER, EVM, 500]] },              // buy a token nobody prices
  { net: 'Ethereum', n: 11, t: at(9), from: EVM, gas: GAS, moves: [[T.USDC, EVM, BRIDGE, 2000]] },                                    // to Hyperliquid
  { net: 'Ethereum', n: 12, t: at(14), from: EVM, gas: GAS, moves: [[T.TOKA, EVM, BRIDGE, 20]] },                                     // 20 TOKA (1.000 USD) leave through a bridge…
  { net: 'Base', n: 13, t: at(14) + 5 * 60e3, from: BRIDGE, moves: [[T.BUSDC, BRIDGE, EVM, 990]] },                                   // …and arrive as 990 USDC: a sale
  ...(process.env.FAKE_STRANGER ? [{ net: 'Base', n: 14, t: at(16), from: OUTSIDE, moves: [[T.BUSDC, OUTSIDE, EVM, 257]] }] : []),              // money from nobody knows who
].map((x) => ({ ok: true, gas: 0, moves: [], native: 0, ...x, hash: tx(x.n) }));

export const HL_FACTS = {
  deposit: { t: at(9) + 5 * 60e3, usd: 2000 },
  fills: [ // long 0,1 BTC at 60.000; half closed at 64.000
    { time: at(10), coin: 'BTC', px: '60000', sz: '0.1', side: 'B', startPosition: '0.0', dir: 'Open Long', closedPnl: '0', fee: '1', feeToken: 'USDC', tid: 1, oid: 1, hash: tx(101) },
    { time: at(12), coin: 'BTC', px: '64000', sz: '0.05', side: 'A', startPosition: '0.1', dir: 'Close Long', closedPnl: '200', fee: '1', feeToken: 'USDC', tid: 2, oid: 2, hash: tx(102) },
  ],
  funding: [{ time: at(11), hash: tx(103), delta: { type: 'funding', coin: 'BTC', usdc: '-4', szi: '0.1', fundingRate: '0' } }],
  accountValue: 2294, // 2.000 + 200 closed − 2 fees − 4 funding + 100 open
  position: { coin: 'BTC', szi: '0.05', entryPx: '60000', positionValue: '3100', unrealizedPnl: '100', marginUsed: '620', leverage: { type: 'cross', value: 5 }, liquidationPx: '20000', cumFunding: { sinceOpen: '4' } },
};

// balances that follow from the transactions above
export const NATIVE = { Ethereum: { [EVM]: 0.1 - 8 * GAS + +(process.env.FAKE_OPENING || 0) } };
export const BALANCES = {};
for (const x of TXS) for (const [tok, from, to, q] of x.moves) for (const [w, s] of [[from, -1], [to, 1]]) if (w === EVM) { const b = ((BALANCES[x.net] ||= {})[tok.addr] ||= 0); BALANCES[x.net][tok.addr] = b + s * q; }
export const TOKENS = T;

// The answers, worked out by hand.
//   NAV     = 4.700 USDC + 276 of ETH (0,092) + 100 TOKA × 50 + 1.585 USDC on Base + 2.294 on Hyperliquid = 13.855
//             (500 TOKB have no price: they count as 0, and the page has to say so)
//   PnL     = 13.855 − 9.800 of capital = 4.055
//   TOKA    = realized 80 × (40 − 25) + (990 − 20 × 25) = 1.690; open 100 × (50 − 25) = 2.500
//   TOKB    = −400 (paid 400, no price)      ETH = −24 (8 transactions of 0,001 ETH)
//   perps   = 200 − 2 − 4 + 100 = 294        bridges = −5
export const EXPECT = {
  nav: 13855, aportes: 9800, pnl: 4055, capitalBruto: 10000, costosEntrada: 200,
  toka: { qty: 100, val: 5000, avgCost: 25, avgEntry: 25, realized: 1690, unreal: 2500, total: 4190, spent: 5000, received: 4190, soldQty: 100 },
  tokb: { status: 'sin precio', total: -400, avgCost: 0.8 },
  ethTotal: -24, perps: { realized: 194, unreal: 100, fees: 2, funding: -4, total: 294 }, tokens: 3766, otros: -5,
};
