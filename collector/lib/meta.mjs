// Token metadata for the page: logo, website, X, chart and explorer links, Spanish summary.
// Priority: collector/tokens-es.json (manual) > CoinGecko > GeckoTerminal > DexScreener > Jupiter.
import fs from 'node:fs';
import { getJSON, warn } from './http.mjs';
import { TOK, HL } from './tokens.mjs';
import { EXPLORERS, CHAINS } from './evm.mjs';

const MANUAL = JSON.parse(fs.readFileSync(new URL('../tokens-es.json', import.meta.url), 'utf8'));
const NATIVE_CG = { ETH: 'ethereum', HYPE: 'hyperliquid', BNB: 'binancecoin', SOL: 'solana', BTC: 'bitcoin', KNTQ: 'kinetiq', TRX: 'tron', USDT: 'tether' };

const xUrl = (h) => (h ? (String(h).startsWith('http') ? String(h).replace('twitter.com', 'x.com') : 'https://x.com/' + String(h).replace(/^@/, '')) : null);
const firstSentences = (s, n = 2) => {
  const clean = String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const parts = clean.match(/[^.!?]+[.!?]+/g) || [clean];
  return parts.slice(0, n).join(' ').trim().slice(0, 420);
};

async function coingeckoCoin(id, cache) {
  const c = cache['cg:' + id];
  if (c && c.at > Date.now() - 14 * 864e5) return c;
  try {
    const r = await getJSON(`https://api.coingecko.com/api/v3/coins/${id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`, {}, 2);
    return (cache['cg:' + id] = { at: Date.now(), logo: r.image?.large || r.image?.small, web: r.links?.homepage?.find(Boolean) || null, x: xUrl(r.links?.twitter_screen_name), desc: firstSentences(r.description?.en), name: r.name });
  } catch (e) { return c || null; }
}
async function gtTokenInfo(net, addr, cache) {
  const k = `gt:${net}:${addr}`, c = cache[k];
  if (c && c.at > Date.now() - 14 * 864e5) return c;
  try {
    const r = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${addr}/info`, {}, 2);
    const a = r?.data?.attributes || {};
    return (cache[k] = { at: Date.now(), logo: a.image_url && !a.image_url.includes('missing') ? a.image_url : null, web: a.websites?.[0] || null, x: xUrl(a.twitter_handle), desc: firstSentences(a.description), cg: a.coingecko_coin_id || null });
  } catch (e) { return (cache[k] = c || { at: Date.now() - 13 * 864e5 }); }
}
async function hlLogoOk(name, cache) {
  const k = 'hlsvg:' + name;
  if (cache[k] != null) return cache[k];
  try {
    const r = await fetch(`https://app.hyperliquid.xyz/coins/${name}.svg`, { method: 'GET', signal: AbortSignal.timeout(15000) });
    cache[k] = r.ok && /svg/.test(r.headers.get('content-type') || '') ? `https://app.hyperliquid.xyz/coins/${name}.svg` : false;
  } catch { cache[k] = false; }
  return cache[k];
}

// Extra logo sources for tokens the main sources miss (sold tokens, small caps):
// DexScreener token profile (any liquidity), Blockscout icon, Jupiter for Solana. Cached 14 days.
async function extraLogo(t, cache) {
  const id = t.mint || t.addr; if (!id) return null;
  const k = `logo:${t.net}:${id}`, c = cache[k];
  if (c && c.at > Date.now() - 14 * 864e5) return c.logo || null;
  let logo = null;
  const ch = CHAINS.find((x) => x.net === t.net);
  const dsChain = t.net === 'Solana' ? 'solana' : t.net === 'Tron' ? 'tron' : ch?.ds;
  try {
    if (dsChain) {
      const pairs = await getJSON(`https://api.dexscreener.com/tokens/v1/${dsChain}/${id}`, {}, 1);
      const p = (pairs || []).filter((x) => x.baseToken?.address?.toLowerCase() === id.toLowerCase() && x.info?.imageUrl).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
      logo = p?.info?.imageUrl || null;
    }
  } catch {}
  try {
    if (!logo && ch?.bs) { const r = await getJSON(`${ch.bs}/api/v2/tokens/${id}`, {}, 1); logo = r?.icon_url || null; }
  } catch {}
  cache[k] = { at: logo ? Date.now() : Date.now() - 13 * 864e5, logo };
  return logo;
}

function explorerFor(t) {
  if (t.net === 'Solana') return `https://solscan.io/token/${t.mint}`;
  if (t.net === 'Tron') return t.native ? 'https://tronscan.org/#/token/0' : `https://tronscan.org/#/token20/${t.addr}`;
  if (t.net === 'Hyperliquid') return t.tokenId ? `https://app.hyperliquid.xyz/explorer/token/${t.tokenId}` : 'https://app.hyperliquid.xyz/explorer';
  const base = EXPLORERS[t.net];
  if (!base) return null;
  return t.native ? base : `${base}/token/${t.addr}`;
}
function chartFor(t) {
  if (t.chartUrl) return t.chartUrl;
  if (t.net === 'Solana') return t.mint === 'So11111111111111111111111111111111111111112' ? 'https://jup.ag/tokens/So11111111111111111111111111111111111111112' : `https://jup.ag/tokens/${t.mint}`;
  if (t.net === 'Hyperliquid' && t.hlName) return t.hlName === 'USDC' ? null : HL.mids[t.hlName] ? `https://app.hyperliquid.xyz/trade/${t.hlName}` : `https://app.hyperliquid.xyz/trade/${t.hlName}/USDC`;
  if (t.native) return HL.mids[t.group] ? `https://app.hyperliquid.xyz/trade/${t.group}` : null;
  return t.addr && t.gtNet ? `https://www.geckoterminal.com/${t.gtNet}/tokens/${t.addr}` : null;
}

// Returns metadata per symbol group, from the keys that make up the group.
export async function groupMeta(group, keys, cache, missing) {
  const man = MANUAL[group] || keys.map((k) => MANUAL[TOK[k]?.addr] || MANUAL[TOK[k]?.mint]).find(Boolean) || {};
  const ts = keys.map((k) => TOK[k]).filter(Boolean);
  const main = ts.find((t) => !t.native && !t.staking) || ts[0];
  let auto = {};
  // logo and links from the best automatic source
  const cgId = man.cg || NATIVE_CG[group];
  let cg = null;
  for (const t of ts) {
    const id = t.addr || (!t.native && t.mint); // Solana tokens have a mint, not an addr: without it they never got a description
    if (!id || !t.gtNet) continue;
    const gi = await gtTokenInfo(t.gtNet, id, cache);
    if (gi) { auto = { ...gi, ...Object.fromEntries(Object.entries(auto).filter(([, v]) => v)) }; if (gi.cg && !cgId) cg = await coingeckoCoin(gi.cg, cache); }
    if (t.dsInfo) { auto.logo ||= t.dsInfo.imageUrl; auto.web ||= t.dsInfo.websites?.[0]?.url; auto.x ||= xUrl(t.dsInfo.socials?.find((s) => s.type === 'twitter')?.url); }
    if (auto.logo && auto.web) break;
  }
  if (cgId) cg = await coingeckoCoin(cgId, cache);
  for (const t of ts) if (t.net === 'Solana') { auto.logo ||= t.logo; auto.web ||= t.web; auto.x ||= xUrl(t.xUrl); }
  if (!auto.logo) for (const t of ts) if (t.logoList) { auto.logo = t.logoList; break; }
  if (!auto.logo && ts.some((t) => t.hlName)) auto.logo = (await hlLogoOk(main.hlName || group, cache)) || null;
  if (!auto.logo && !man.logo) for (const t of ts) { if (t.native) continue; auto.logo = await extraLogo(t, cache); if (auto.logo) break; }
  if (!auto.logo && !man.logo) auto.logo = (await hlLogoOk(group, cache)) || null;

  const desc = man.desc || null;
  const autoDesc = cg?.desc || auto.desc || null;
  if (!desc) missing.push(group);
  return {
    name: man.name || (main?.native ? cg?.name : null) || main?.name || cg?.name || group,
    cat: man.cat || null,
    block: man.block || null,
    logo: man.logo || cg?.logo || auto.logo || null,
    web: man.web || cg?.web || auto.web || null,
    x: man.x || cg?.x || auto.x || null,
    chart: man.chart || chartFor(main) || null,
    expl: explorerFor(main),
    desc: desc || (autoDesc ? autoDesc.slice(0, 280) + (autoDesc.length > 280 ? '…' : '') : null),
    descAuto: !desc,
  };
}
export const MANUAL_TOKENS = MANUAL;
