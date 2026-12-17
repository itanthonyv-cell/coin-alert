// Meme coin Telegram alert bot. Needs Node 18+ and no packages.
// Looks at young tokens on DexScreener, scores early momentum, runs a safety check,
// and sends new candidates to your Telegram chat. It never trades or touches a wallet.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const env = process.env;
const TOKEN = env.TELEGRAM_BOT_TOKEN;
const CHAT = env.TELEGRAM_CHAT_ID;
const NTFY = (env.NTFY_TOPIC || '').trim();   // simplest option: free ntfy app, no bot or token needed
const CHAINS = (env.CHAINS || 'solana').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const MIN_LIQ = +(env.MIN_LIQ || 10000);
const MIN_VOL = +(env.MIN_VOL || 20000);
const MIN_TXNS = +(env.MIN_TXNS || 20);
const MIN_SCORE = +(env.MIN_SCORE || 60);
const MAX_ALERTS = +(env.MAX_ALERTS || 5);
const SEEN_FILE = env.SEEN_FILE || 'seen.json';
const GOPLUS = { base: '8453', ethereum: '1', bsc: '56' };

const fmtUsd = n => {
  n = +n; if (!isFinite(n)) return '-';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + n.toFixed(2);
};
const fmtPx = p => { p = +p; return !isFinite(p) ? '-' : p >= 1 ? '$' + p.toFixed(4) : '$' + p.toPrecision(4); };
const pct = n => (n == null || !isFinite(n)) ? '-' : (n >= 0 ? '+' : '') + (+n).toFixed(0) + '%';

async function getJson(url) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 15000);
  try {
    const r = await fetch(url, { signal: c.signal, headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + new URL(url).host);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function notify(text, { title = 'Coin alert', url = '' } = {}) {
  if (!NTFY) return tg(text);
  if (NTFY === 'PUT-YOUR-TOPIC-HERE') throw new Error('Open scan.yml and replace PUT-YOUR-TOPIC-HERE with your own topic name.');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(NTFY)) throw new Error('The topic may only use letters, numbers, - and _ (max 64 characters).');
  const headers = { 'content-type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, '').slice(0, 80) || 'Coin alert' };
  if (url) headers.Click = url;
  const r = await fetch('https://ntfy.sh/' + NTFY, { method: 'POST', headers, body: text });
  if (!r.ok) throw new Error('ntfy rejected the message (HTTP ' + r.status + ')');
}

async function tg(text) {
  if (!TOKEN || !CHAT) throw new Error('Set NTFY_TOPIC (easiest), or TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.');
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error('Telegram rejected the message (HTTP ' + r.status + '): ' + (await r.text()).slice(0, 200));
}

function earlyScore(p) {
  const v = p.volume || {}, t = p.txns?.h1 || { buys: 0, sells: 0 }, t5 = p.txns?.m5 || { buys: 0, sells: 0 };
  const pc = p.priceChange || {}, liq = p.liquidity?.usd || 0;
  const ageH = (Date.now() - (p.pairCreatedAt || Date.now())) / 3.6e6;
  let s = 0, late = false;
  const base = (v.h6 || 0) / 6;
  const acc = base > 0 ? (v.h1 || 0) / base : ((v.h1 || 0) > 0 ? 5 : 0);
  s += Math.min(30, acc * 8);
  const tot = t.buys + t.sells;
  if (tot >= 15) s += Math.max(0, Math.min(20, (t.buys / tot - 0.45) * 100));
  if (t5.buys + t5.sells >= 5 && t5.buys > t5.sells) s += 8;
  if ((pc.h1 || 0) > 0 && (pc.h1 || 0) < 80) s += 12; else if ((pc.h1 || 0) >= 80) s += 4;
  s += Math.min(15, liq / 10000 * 3);
  if (ageH < 6) s += 8; else if (ageH < 24) s += 4;
  if (p.info?.socials?.length || p.info?.websites?.length) s += 5;
  if ((pc.h24 || 0) > 400 || (pc.h6 || 0) > 300) { s -= 25; late = true; }
  if (tot >= 20 && t.sells > t.buys * 1.5) s -= 15;
  return { p, score: Math.max(0, Math.min(100, Math.round(s))), acc, late, ageH };
}

// Returns { bad: boolean, ok: true|null }. ok === null means the check could not run.
async function quickSafety(p) {
  const chain = p.chainId, addr = p.baseToken.address;
  try {
    if (chain === 'solana') {
      const rc = await getJson('https://api.rugcheck.xyz/v1/tokens/' + encodeURIComponent(addr) + '/report/summary');
      return { bad: (rc.risks || []).some(x => x.level === 'danger'), ok: true };
    }
    if (GOPLUS[chain]) {
      const d = await getJson(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS[chain]}?contract_addresses=${addr}`);
      const r = d.result?.[addr.toLowerCase()];
      if (!r) return { bad: false, ok: null };
      const tax = Math.max(parseFloat(r.buy_tax) || 0, parseFloat(r.sell_tax) || 0);
      return {
        bad: r.is_honeypot === '1' || tax > 0.15 || r.hidden_owner === '1' || r.cannot_sell_all === '1' ||
             r.owner_change_balance === '1' || r.can_take_back_ownership === '1',
        ok: true,
      };
    }
  } catch (e) { /* fall through */ }
  return { bad: false, ok: null };
}

async function candidates() {
  const lists = await Promise.all(
    ['token-profiles/latest/v1', 'token-boosts/latest/v1', 'token-boosts/top/v1']
      .map(u => getJson('https://api.dexscreener.com/' + u).catch(() => []))
  );
  const addrs = [...new Set(lists.flat().filter(x => CHAINS.includes(x.chainId)).map(x => x.tokenAddress))].slice(0, 120);
  let pairs = [];
  for (let i = 0; i < addrs.length; i += 30) {
    const d = await getJson('https://api.dexscreener.com/latest/dex/tokens/' + addrs.slice(i, i + 30).join(','));
    pairs = pairs.concat(d.pairs || []);
  }
  const best = {};
  for (const p of pairs) {
    if (!p.baseToken || !CHAINS.includes(p.chainId)) continue;
    const k = p.chainId + ':' + p.baseToken.address.toLowerCase();
    if (!best[k] || (p.liquidity?.usd || 0) > (best[k].liquidity?.usd || 0)) best[k] = p;
  }
  return Object.values(best).filter(p => {
    const t = p.txns?.h1 || { buys: 0, sells: 0 };
    const a = (Date.now() - (p.pairCreatedAt || 0)) / 3.6e6;
    return (p.liquidity?.usd || 0) >= MIN_LIQ && (p.volume?.h24 || 0) >= MIN_VOL &&
           (t.buys + t.sells) >= MIN_TXNS && a >= 0.5 && a <= 72;
  });
}

function loadSeen() {
  try { return JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')); } catch { return {}; }
}
function saveSeen(seen) {
  const cutoff = Date.now() - 7 * 864e5;
  for (const k of Object.keys(seen)) if (seen[k] < cutoff) delete seen[k];
  fs.writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 1));
}

function message(r, safety) {
  const p = r.p, pc = p.priceChange || {}, t = p.txns?.h1 || {};
  const s = safety.ok === null
    ? 'Safety check: COULD NOT BE RUN. Check it yourself before buying.'
    : 'Safety check: no major red flags found (this is not a guarantee).';
  return [
    `New early candidate: ${p.baseToken.symbol} (${p.chainId})`,
    `Score ${r.score}/100${r.acc >= 3 ? ` · volume x${r.acc.toFixed(1)} vs 6h average` : ''}${r.late ? ' · LATE: already pumped hard' : ''}`,
    `Price ${fmtPx(p.priceUsd)} · Liq ${fmtUsd(p.liquidity?.usd)} · 24h vol ${fmtUsd(p.volume?.h24)} · age ${r.ageH.toFixed(1)}h`,
    `Change 5m ${pct(pc.m5)} · 1h ${pct(pc.h1)} · 24h ${pct(pc.h24)}`,
    `Buys/sells 1h: ${t.buys ?? 0}/${t.sells ?? 0}`,
    s,
    p.url,
    'Not financial advice. Most new coins go to zero.',
  ].join('\n');
}

export async function run() {
  const seen = loadSeen();
  const scored = (await candidates())
    .map(earlyScore)
    .filter(r => r.score >= MIN_SCORE && !seen[r.p.chainId + ':' + r.p.baseToken.address.toLowerCase()])
    .sort((a, b) => b.score - a.score)
    .slice(0, 15);
  let sent = 0;
  for (const r of scored) {
    if (sent >= MAX_ALERTS) break;
    const key = r.p.chainId + ':' + r.p.baseToken.address.toLowerCase();
    const safety = await quickSafety(r.p);
    if (safety.bad) { seen[key] = Date.now(); continue; }   // unsafe: skip it and don't re-check
    await notify(message(r, safety), { title: `${r.p.baseToken.symbol} (${r.p.chainId}) score ${r.score}`, url: r.p.url });
    seen[key] = Date.now();
    sent++;
  }
  saveSeen(seen);
  console.log(`Checked ${scored.length} candidates, sent ${sent} alert(s).`);
  return sent;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    if (process.argv.includes('--test')) {
      await notify('Test message: your meme coin alert bot is connected.', { title: 'Coin alerts connected' });
      console.log('Test message sent.');
    } else {
      await run();
    }
  } catch (e) {
    console.error('Error: ' + e.message);
    process.exit(1);
  }
}
