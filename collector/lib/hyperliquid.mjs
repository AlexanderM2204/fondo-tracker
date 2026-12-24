// Hyperliquid: perps (main dex and HIP-3 dexes like trade[XYZ]), spot, staking, vaults, fills, funding,
// ledger (deposits, withdrawals, sends) and the account value history.
import { warn, log } from './http.mjs';
import { HL, hlPost, reg, groupOf, hlSpotPx, hlPerpPx, PX } from './tokens.mjs';
// Entry price shown for a closed row: the average cost of the units that were closed, as Hyperliquid books it (each
// close is measured against the average entry at that moment). With adds and partial closes this differs from the
// plain average of every buy; using it, (exit − entry) × size gives back the row's gross result. The row's size is
// every unit that was closed (with adds and partial closes this can exceed the largest the position ever was, which is
// kept as maxSize and used for the margin).
const basisOf = (pos) => { const exit = pos.outNtl / pos.outSz, per = pos.pnl / pos.outSz; return pos.side === 'short' ? exit + per : exit - per; };

const VENUE = { '': 'Hyperliquid', xyz: 'trade[XYZ]', flx: 'Felix', vntl: 'Ventuals', hyna: 'Hyena', km: 'Kinetiq Markets', cash: 'Cash', abcd: 'ABCD', para: 'Para', mkts: 'Mkts', io: 'IO' };
export const venueOf = (dex) => VENUE[dex || ''] || dex;
const SYSTEM = (a) => /^0x2{40}$/i.test(a) || /^0x20{38}[0-9a-f]{2}$/i.test(a) || /^0x2000000000000000000000000000000000000000$/i.test(a);
export const hlTokenKey = (name) => 'Hyperliquid|' + name;

function regSpot(name) {
  const t = HL.tokens[name];
  return reg(hlTokenKey(name), { net: 'Hyperliquid', sym: name, name: t?.fullName || name, group: groupOf(name), hlName: name, tokenId: t?.tokenId, evmContract: t?.evmContract?.address });
}

// The next page starts at the last time read, not after it: funding of every open market is paid at the same instant and
// one order fills many times in a millisecond, so a page can end in the middle of one. Repeats are dropped by their id.
const nextStart = (start, maxT) => (maxT > start ? maxT : start + 1);

// Hyperliquid returns the funding of about the last 8 days payment by payment, and the older one as one row per day and
// market: dated at 00:00 UTC of that day, with the day's sum and how many payments it holds (n). A day already saved
// payment by payment keeps those, which say when each one was paid; from the day's row only what is missing is added,
// at the time the position was opened if it was opened that day.
export function fundingOnce(rows, fills) {
  const D = 864e5, byHour = {}, dayOf = (f) => `${f.coin}|${Math.floor(f.t / D)}`, out = [];
  for (const f of rows) if (!f.n) { const h = (byHour[dayOf(f)] ||= { usdc: 0, n: 0 }); h.usdc += f.usdc; h.n++; out.push(f); }
  for (const f of rows) if (f.n) {
    const h = byHour[dayOf(f)] || { usdc: 0, n: 0 };
    if (h.n >= f.n) continue;
    const first = fills.find((x) => x.coin === f.coin && x.t >= f.t && x.t < f.t + D);
    out.push({ ...f, t: first?.start === 0 ? first.t : f.t, usdc: f.usdc - h.usdc, n: f.n - h.n });
  }
  return out.sort((a, b) => a.t - b.t);
}

async function paged(type, user, startTime, extra = {}) {
  const all = []; let start = startTime;
  for (let i = 0; i < 40; i++) {
    const r = await hlPost({ type, user, startTime: start, ...extra });
    if (!r?.length) break;
    all.push(...r);
    if (r.length < 500) break;
    const maxT = Math.max(...r.map((x) => x.time));
    start = nextStart(start, maxT);
  }
  return all;
}

export async function hyperliquidWallet(w, st, fundAddrs) {
  const out = { holdings: [], perpAccounts: [], open: [], events: [], series: [], checksum: null };
  const me = w.address.toLowerCase();
  const S = (st[w.id] ||= { fills: {}, funding: {}, ledger: {}, lastFill: 0, lastFunding: 0, lastLedger: 0, lev: {} });

  let abstraction = 'default';
  try { abstraction = (await hlPost({ type: 'userAbstraction', user: w.address })) || 'default'; } catch {}
  const unified = /unified|portfolio/i.test(String(abstraction));

  // ---- perp accounts and open positions on every dex
  let dexes = [''];
  try { dexes = [''].concat((await hlPost({ type: 'perpDexs' })).filter(Boolean).map((d) => d.name)); } catch (e) { warn('Hyperliquid perpDexs: ' + e.message); }
  let perpSum = 0;
  for (const dex of dexes) {
    try {
      const s = await hlPost({ type: 'clearinghouseState', user: w.address, dex });
      const av = parseFloat(s?.marginSummary?.accountValue || 0);
      if (av > 0.01) { out.perpAccounts.push({ wallet: w.id, dex: venueOf(dex), accountValue: av }); perpSum += av; }
      for (const { position: p } of s?.assetPositions || []) {
        const sz = parseFloat(p.szi); if (!sz) continue;
        const notional = parseFloat(p.positionValue), lev = p.leverage?.value;
        S.lev[p.coin] = lev;
        out.open.push({
          wallet: w.id, coin: p.coin, name: p.coin.includes(':') ? p.coin.split(':')[1] : p.coin, venue: venueOf(dex),
          side: sz > 0 ? 'long' : 'short', size: Math.abs(sz), entry: parseFloat(p.entryPx), mark: notional / Math.abs(sz),
          notional, pnl: parseFloat(p.unrealizedPnl), margin: parseFloat(p.marginUsed), lev, levType: p.leverage?.type,
          liq: p.liquidationPx ? parseFloat(p.liquidationPx) : null, funding: -parseFloat(p.cumFunding?.sinceOpen || 0),
          logo: `https://app.hyperliquid.xyz/coins/${p.coin}.svg`,
        });
      }
      // open orders: stop loss / take profit attached to each position (trigger orders)
      if ((s?.assetPositions || []).some(({ position: p }) => parseFloat(p.szi))) {
        try {
          const orders = await hlPost({ type: 'frontendOpenOrders', user: w.address, dex });
          for (const pos of out.open.filter((x) => x.wallet === w.id && x.venue === venueOf(dex))) {
            const mine = (orders || []).filter((o) => o.coin === pos.coin && o.isTrigger && (o.reduceOnly || o.isPositionTpsl) && (pos.side === 'short' ? o.side === 'B' : o.side === 'A'));
            for (const o of mine) {
              const px = parseFloat(o.triggerPx), sz = parseFloat(o.sz) || pos.size; // sz 0 = whole position
              const pnlAt = (pos.side === 'short' ? pos.entry - px : px - pos.entry) * Math.min(sz, pos.size);
              const item = { px, sz: Math.min(sz, pos.size), type: o.orderType, dist: Math.abs(px - pos.mark) / pos.mark * 100, pnlAt };
              if (/stop/i.test(o.orderType)) { if (!pos.sl || Math.abs(px - pos.mark) < Math.abs(pos.sl.px - pos.mark)) pos.sl = item; }
              else if (/take profit/i.test(o.orderType)) { if (!pos.tp || Math.abs(px - pos.mark) < Math.abs(pos.tp.px - pos.mark)) pos.tp = item; }
            }
          }
        } catch (e) { warn(`Hyperliquid órdenes ${venueOf(dex)}: ${e.message}`); }
      }
    } catch (e) { warn(`Hyperliquid cuenta ${venueOf(dex)}: ${e.message}`); }
  }

  // ---- spot balances (in unified accounts the USDC "hold" is the perp margin, already counted in accountValue)
  let spotVal = 0;
  try {
    const sp = await hlPost({ type: 'spotClearinghouseState', user: w.address });
    for (const b of sp?.balances || []) {
      let qty = parseFloat(b.total);
      if (b.coin === 'USDC' && unified) qty -= parseFloat(b.hold || 0);
      if (!(qty > 0)) continue;
      const t = regSpot(b.coin);
      if (!PX[t.key]) { const p = hlSpotPx(b.coin); if (p) PX[t.key] = p; }
      out.holdings.push({ key: t.key, wallet: w.id, net: 'Hyperliquid', qty, hlEntryNtl: parseFloat(b.entryNtl || 0) });
      spotVal += qty * (PX[t.key]?.px || 0);
    }
  } catch (e) { warn('Hyperliquid spot: ' + e.message); }

  // ---- staking and vaults
  try {
    const d = await hlPost({ type: 'delegatorSummary', user: w.address });
    const staked = parseFloat(d?.delegated || 0) + parseFloat(d?.undelegated || 0) + parseFloat(d?.totalPendingWithdrawal || 0);
    if (staked > 0) {
      const t = reg('Hyperliquid|HYPE-staked', { net: 'Hyperliquid', sym: 'HYPE', name: 'HYPE en staking', group: 'HYPE', hlName: 'HYPE', staking: true });
      PX[t.key] = hlPerpPx('HYPE') || hlSpotPx('HYPE');
      out.holdings.push({ key: t.key, wallet: w.id, net: 'Hyperliquid', qty: staked, note: 'staking' });
      spotVal += staked * (PX[t.key]?.px || 0);
    }
  } catch (e) { warn('Hyperliquid staking: ' + e.message); }
  try {
    for (const v of (await hlPost({ type: 'userVaultEquities', user: w.address })) || []) {
      const eq = parseFloat(v.equity); if (!(eq > 1)) continue;
      const t = reg('Hyperliquid|vault:' + v.vaultAddress.toLowerCase(), { net: 'Hyperliquid', sym: 'VAULT', name: 'Vault de Hyperliquid', group: 'VAULT-' + v.vaultAddress.slice(2, 8), vault: v.vaultAddress });
      PX[t.key] = { px: 1, ch: null, src: 'hyperliquid' };
      out.holdings.push({ key: t.key, wallet: w.id, net: 'Hyperliquid', qty: eq, note: 'vault' });
      spotVal += eq;
    }
  } catch (e) { warn('Hyperliquid vaults: ' + e.message); }

  // everything is read whole once more: until 2026-12-24 a payment or fill at the end of a page could be skipped, and the
  // incremental reading never went back for it
  const whole = (S.whole ||= {});

  // ---- fills from day 0 (cached; the API only keeps the latest 10.000)
  try {
    let start = whole.fills && S.lastFill ? S.lastFill - 60e3 : 0, n = 0;
    for (let page = 0; page < 20; page++) {
      const f = await hlPost({ type: 'userFillsByTime', user: w.address, startTime: start, aggregateByTime: false });
      if (!f?.length) break;
      for (const x of f) {
        S.fills[x.tid] = { t: x.time, coin: x.coin, px: +x.px, sz: +x.sz, side: x.side, start: +x.startPosition, dir: x.dir, cpnl: +x.closedPnl, fee: +x.fee, feeToken: x.feeToken, hash: x.hash, oid: x.oid };
        n++;
      }
      const maxT = Math.max(...f.map((x) => x.time));
      S.lastFill = Math.max(S.lastFill, maxT);
      if (f.length < 2000) break;
      start = nextStart(start, maxT);
    }
    whole.fills = 1;
    log(`Hyperliquid ${w.id}: ${Object.keys(S.fills).length} fills (${n} leídos)`);
  } catch (e) { warn('Hyperliquid fills: ' + e.message); }
  try {
    // 2: on 24/12 the full reading saved the rows by day without marking them, and they were added on top of the payments
    for (const x of await paged('userFunding', w.address, whole.funding === 2 && S.lastFunding ? S.lastFunding - 60e3 : 0)) {
      const d = x.delta; S.funding[`${x.time}|${d.coin}`] = { t: x.time, coin: d.coin, usdc: +d.usdc, szi: +d.szi, ...(d.nSamples ? { n: d.nSamples } : {}) };
      S.lastFunding = Math.max(S.lastFunding, x.time);
    }
    whole.funding = 2;
  } catch (e) { warn('Hyperliquid funding: ' + e.message); }
  try {
    for (const x of await paged('userNonFundingLedgerUpdates', w.address, whole.ledger && S.lastLedger ? S.lastLedger - 60e3 : 0)) {
      S.ledger[`${x.time}|${x.hash}|${x.delta.type}`] = { t: x.time, hash: x.hash, d: x.delta };
      S.lastLedger = Math.max(S.lastLedger, x.time);
    }
    whole.ledger = 1;
  } catch (e) { warn('Hyperliquid movimientos: ' + e.message); }

  // ---- account value history (whole HL account: spot + perps)
  try {
    const pf = await hlPost({ type: 'portfolio', user: w.address });
    const pts = new Map();
    // only the whole-account windows (day/week/month/allTime); the perp* windows hold the perp account alone
    for (const [k, v] of pf || []) if (!k.startsWith('perp')) for (const [t, y] of v.accountValueHistory || []) pts.set(t, parseFloat(y));
    out.series = [...pts.entries()].sort((a, b) => a[0] - b[0]);
    const lastAll = pf.find(([k]) => k === 'day')?.[1]?.accountValueHistory?.slice(-1)[0];
    if (lastAll) out.checksum = { hl: parseFloat(lastAll[1]), ours: spotVal + perpSum };
  } catch (e) { warn('Hyperliquid portfolio: ' + e.message); }

  // ---- events
  const fills = Object.values(S.fills).sort((a, b) => a.t - b.t);
  const groups = new Map(); // aggregate fills of the same order for the history list
  for (const f of fills) {
    const spot = f.coin.startsWith('@') || f.coin.includes('/');
    // one row per order: a limit order filled by many takers comes as many fills with different hashes but one oid
    const k = `${f.oid ?? f.hash}|${f.coin}|${f.dir}`;
    const g = groups.get(k) || { t: f.t, coin: f.coin, spot, dir: f.dir, side: f.side, sz: 0, ntl: 0, pnl: 0, fee: 0, feeToken: f.feeToken, hash: f.hash };
    g.sz += f.sz; g.ntl += f.sz * f.px; g.pnl += f.cpnl; g.fee += f.fee; groups.set(k, g);
  }
  for (const g of groups.values()) {
    const px = g.ntl / g.sz;
    if (g.spot) {
      const pair = HL.pairToken?.[g.coin] || (g.coin.includes('/') ? { base: g.coin.split('/')[0], quote: g.coin.split('/')[1] } : null);
      if (!pair?.base) continue;
      const base = regSpot(pair.base).key, quote = regSpot(pair.quote || 'USDC').key;
      const feeInBase = g.feeToken === pair.base;
      const buy = g.side === 'B';
      const baseQty = buy && feeInBase ? g.sz - g.fee : g.sz, quoteQty = !buy && !feeInBase ? g.ntl - g.fee : g.ntl;
      out.events.push({ t: g.t, net: 'Hyperliquid', wallet: w.id, type: 'swap', ins: buy ? [[base, baseQty]] : [[quote, quoteQty]], outs: buy ? [[quote, g.ntl]] : [[base, g.sz]], px, feeUsd: feeInBase ? g.fee * px : g.fee, tx: g.hash, label: buy ? 'Compra spot' : 'Venta spot' });
    } else {
      out.events.push({ t: g.t, net: 'Hyperliquid', wallet: w.id, type: 'perp', coin: g.coin, venue: venueOf(g.coin.includes(':') ? g.coin.split(':')[0] : ''), dir: g.dir, side: g.side, sz: g.sz, px, pnl: g.pnl, feeUsd: g.fee, tx: g.hash, ins: [], outs: [] });
    }
  }
  const usdc = regSpot('USDC').key;
  for (const { t, hash, d } of Object.values(S.ledger)) {
    const ev = { t, net: 'Hyperliquid', wallet: w.id, tx: hash, ins: [], outs: [] };
    const tokKey = (name) => regSpot(name || 'USDC').key;
    switch (d.type) {
      case 'deposit': out.events.push({ ...ev, type: 'in', ins: [[usdc, +d.usdc]], cp: 'bridge', usd: +d.usdc, label: 'Depósito' }); break;
      case 'withdraw': out.events.push({ ...ev, type: 'out', outs: [[usdc, +d.usdc]], cp: 'bridge', usd: +d.usdc, feeUsd: +d.fee || 0, label: 'Retiro' }); break;
      case 'send': case 'spotTransfer': case 'internalTransfer': case 'subAccountTransfer': {
        const from = (d.user || '').toLowerCase(), to = (d.destination || '').toLowerCase();
        const amt = +(d.amount ?? d.usdc), key = tokKey(d.token || 'USDC'), usd = +(d.usdcValue ?? d.usdc ?? 0);
        if (from === me && to === me) break; // moves between own perp dexes and spot
        if (to === me) out.events.push({ ...ev, type: 'in', ins: [[key, amt]], cp: from, usd, label: 'Recibido', internal: fundAddrs.has(from) });
        else if (from === me) out.events.push({ ...ev, type: 'out', outs: [[key, amt]], cp: to, usd, feeUsd: +d.fee || 0, label: SYSTEM(to) ? 'A HyperEVM' : 'Enviado', internal: fundAddrs.has(to) || SYSTEM(to), bridge: SYSTEM(to) ? 'HyperEVM' : undefined });
        break;
      }
      case 'rewardsClaim': out.events.push({ ...ev, type: 'in', ins: [[usdc, +d.amount || 0]], income: true, label: 'Recompensa' }); break;
      default: break; // accountClassTransfer, cStakingTransfer, vault moves: internal to the account
    }
  }
  out.funding = fundingOnce(Object.values(S.funding), fills).map((f) => ({ ...f, wallet: w.id }));
  out.fills = fills.map((f) => ({ ...f, wallet: w.id }));
  out.unified = unified;
  return out;
}

// The dollars of the Hyperliquid account (free USDC + every perp account) at any past moment, walked back from what the
// account has now through every fill, fee, funding payment and transfer. Exact, unlike Hyperliquid's own account value
// history, whose points are hours apart (15/12: a point taken from it put the chart ~2.400 above the real value).
// markAt(coin, t) gives the price of a perp at t. Returns at(t), to be called with t going backwards. Tokens held in
// spot other than USDC are not included: they are walked back with the rest of the tokens.
export function hyperliquidBack({ usdNow, open, fills, funding, usdcMoves }, markAt) {
  const isPerp = (c) => !(c.startsWith('@') || c.includes('/'));
  const pos = {};
  let cash = usdNow;
  for (const p of open) { const q = p.side === 'long' ? p.size : -p.size; pos[p.coin] = (pos[p.coin] || 0) + q; cash -= q * p.mark; }
  const ev = [];
  for (const f of fills) if (isPerp(f.coin)) { const q = f.side === 'B' ? f.sz : -f.sz; ev.push([f.t, -q * f.px - f.fee, f.coin, q]); }
  for (const f of funding) ev.push([f.t, f.usdc]);
  for (const [t, usd] of usdcMoves) ev.push([t, usd]);
  ev.sort((a, b) => b[0] - a[0]);
  let i = 0;
  return (t) => {
    while (i < ev.length && ev[i][0] > t) { const [, usd, coin, q] = ev[i++]; cash -= usd; if (coin) pos[coin] = (pos[coin] || 0) - q; }
    let v = cash;
    for (const [c, q] of Object.entries(pos)) if (Math.abs(q) > 1e-9) { const m = markAt(c, t); if (!m) return null; v += q * m; }
    return v;
  };
}

// Rebuild perp positions from fills: a position runs from size 0 until it returns to 0 or flips sign. Two wallets trading
// the same market are two positions. openSince is keyed by "<wallet>|<coin>".
export function closedPositions(fills, funding, levSeen) {
  const byCoin = {};
  for (const f of fills) if (!(f.coin.startsWith('@') || f.coin.includes('/'))) (byCoin[`${f.wallet || ''}|${f.coin}`] ||= []).push(f);
  const closed = [], openSince = {};
  for (const [id, list] of Object.entries(byCoin)) {
    const { coin, wallet } = list[0], mine = (x) => x.coin === coin && x.wallet === wallet;
    list.sort((a, b) => a.t - b.t);
    let pos = null;
    const finish = (t) => {
      const fund = funding.filter((x) => mine(x) && x.t >= pos.open && x.t <= t).reduce((a, x) => a + x.usdc, 0);
      closed.push({ coin, name: coin.includes(':') ? coin.split(':')[1] : coin, venue: venueOf(coin.includes(':') ? coin.split(':')[0] : ''), side: pos.side, size: pos.outSz, maxSize: pos.maxSz, entry: basisOf(pos), exit: pos.outNtl / pos.outSz, gross: pos.pnl, fees: pos.fee, funding: fund, net: pos.pnl - pos.fee + fund, open: pos.open, close: t, lev: levSeen[coin] ?? null, logo: `https://app.hyperliquid.xyz/coins/${coin}.svg` });
      pos = null;
    };
    for (const f of list) {
      const signed = f.side === 'B' ? f.sz : -f.sz;
      let start = f.start, after = start + signed;
      if (Math.abs(after) < 1e-9) after = 0;
      if (!pos && start !== 0) pos = { side: start > 0 ? 'long' : 'short', open: f.t, inSz: Math.abs(start), inNtl: Math.abs(start) * f.px, outSz: 0, outNtl: 0, pnl: 0, fee: 0, maxSz: Math.abs(start), partial: true };
      const opening = start === 0 || Math.sign(after) === Math.sign(start) && Math.abs(after) > Math.abs(start);
      if (opening) {
        if (!pos) pos = { side: after > 0 ? 'long' : 'short', open: f.t, inSz: 0, inNtl: 0, outSz: 0, outNtl: 0, pnl: 0, fee: 0, maxSz: 0 };
        pos.inSz += f.sz; pos.inNtl += f.sz * f.px; pos.fee += f.fee; pos.pnl += f.cpnl; pos.maxSz = Math.max(pos.maxSz, Math.abs(after));
        continue;
      }
      const flips = after !== 0 && Math.sign(after) !== Math.sign(start);
      const closeSz = flips ? Math.abs(start) : f.sz;
      const share = closeSz / f.sz;
      pos.outSz += closeSz; pos.outNtl += closeSz * f.px; pos.pnl += f.cpnl; pos.fee += f.fee * share; pos.lastOut = f.t;
      if (after === 0) finish(f.t);
      else if (flips) {
        finish(f.t);
        pos = { side: after > 0 ? 'long' : 'short', open: f.t, inSz: Math.abs(after), inNtl: Math.abs(after) * f.px, outSz: 0, outNtl: 0, pnl: 0, fee: f.fee * (1 - share), maxSz: Math.abs(after) };
      }
    }
    // a position still open that was partly closed: its realized part is shown as its own row (with all fees and funding
    // paid so far on the position), so the closed rows add up to the realized total
    if (pos && pos.outSz > 0) {
      const fund = funding.filter((x) => mine(x) && x.t >= pos.open).reduce((a, x) => a + x.usdc, 0);
      closed.push({ coin, name: coin.includes(':') ? coin.split(':')[1] : coin, venue: venueOf(coin.includes(':') ? coin.split(':')[0] : ''), side: pos.side, size: pos.outSz, entry: basisOf(pos), exit: pos.outNtl / pos.outSz, gross: pos.pnl, fees: pos.fee, funding: fund, net: pos.pnl - pos.fee + fund, open: pos.open, close: pos.lastOut, lev: levSeen[coin] ?? null, partial: true, logo: `https://app.hyperliquid.xyz/coins/${coin}.svg` });
    }
    if (pos) {
      // what an open position has already realized (opening fees, funding) and is not in any row yet: only when it
      // has no partial-close row, which already carries all of it
      const fund = funding.filter((x) => mine(x) && x.t >= pos.open).reduce((a, x) => a + x.usdc, 0);
      openSince[id] = { open: pos.open, realized: pos.pnl - (pos.outSz ? pos.fee * pos.outSz / (pos.inSz || 1) : 0), fees: pos.fee, partialPnl: pos.pnl, notInRows: pos.outSz > 0 ? 0 : pos.pnl - pos.fee + fund };
    }
  }
  closed.sort((a, b) => b.close - a.close);
  return { closed, openSince };
}
