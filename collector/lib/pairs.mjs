// Pairs moves between the fund's own wallets and networks (bridges): an exit and an entry of similar value within
// 48 h are the same money. Marks both sides as internal and links them: entry.pairOut / exit.pairIns
// (everything that arrived) and, when one exit arrives in pieces, entry.pairUsd (that piece's share of the exit).
// Unmatched entries and exits are left as they were (contributions or withdrawals).
export function pairMoves(events) {
  const outs = events.filter((e) => e.type === 'out' && !e.ignored && !e.forced && e.usd >= 1).sort((a, b) => a.t - b.t);
  const ins = events.filter((e) => e.type === 'in' && !e.internal && !e.income && !e.ignored && !e.forced && e.usd >= 1).sort((a, b) => a.t - b.t);
  // every candidate pair, closest in time first: two entries of similar value minutes apart each get the exit that
  // really matches them (taking them in order of arrival gave the first one an exit meant for the second)
  const cand = [];
  for (const i of ins) for (const o of outs) {
    if (o.net === i.net && o.wallet === i.wallet) continue;
    if (o.t > i.t + (i.inferred ? 6 * 3600e3 : 120e3) || o.t < i.t - 48 * 3600e3) continue; // the exit comes first (2 min tolerance; 6 h for inferred entries)
    if (Math.abs(o.usd - i.usd) <= Math.max(3, 0.03 * o.usd)) cand.push({ i, o, gap: Math.abs(i.t - o.t) });
  }
  cand.sort((x, y) => x.gap - y.gap);
  for (const { i, o } of cand) {
    if (i.matched || o.matched) continue;
    o.matched = i.matched = true; o.internal = i.internal = true; i.pair = o.net; o.pair = i.net; i.pairOut = o; o.pairIns = [i];
  }
  // One exit that arrives in several pieces on one network: a bridge that pays out in parts, or native coin delivered
  // without a readable transfer and found by balance at different runs. (17/12: 6.000 USDT left Solana and arrived on
  // Robinhood Chain as ETH read in 3 pieces; with no pair the pieces counted as new capital and the exit as a protocol.)
  // Each piece carries its share of the exit's value (pairUsd), so cost basis and bridge cost add up to the exit.
  for (const o of outs) {
    if (o.matched || o.usd < 50) continue;
    const tol = Math.max(3, 0.03 * o.usd), byDest = {};
    for (const i of ins) if (!i.matched && !(i.net === o.net && i.wallet === o.wallet) && i.t >= o.t - 120e3 && i.t <= o.t + (i.inferred ? 6 : 2) * 3600e3) (byDest[i.net + '|' + i.wallet] ||= []).push(i);
    for (const list of Object.values(byDest)) {
      let sum = 0; const got = [];
      for (const i of list.sort((a, b) => a.t - b.t)) { if (sum + i.usd > o.usd + tol) continue; got.push(i); sum += i.usd; if (Math.abs(sum - o.usd) <= tol) break; }
      if (got.length < 2 || Math.abs(sum - o.usd) > tol) continue;
      o.matched = o.internal = true; o.pair = got[0].net; o.pairIns = got;
      for (const i of got) Object.assign(i, { matched: true, internal: true, pair: o.net, pairOut: o, pairUsd: o.usd * i.usd / sum });
      break;
    }
  }
}
