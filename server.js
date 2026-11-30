'use strict';
// Instagram portfolio server: zero dependencies, Node 18+.
// - Keeps your Instagram token on the server (never sent to the browser)
// - Fetches ALL your posts/reels from the Instagram API and caches them
// - Refreshes the 60-day token automatically
const http = require('http');
const fs = require('fs');
const path = require('path');

// minimal .env loader
try {
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = +process.env.PORT || 3000;
const isFB = () => process.env.IG_API ? process.env.IG_API === 'facebook' : /^EAA/.test(state && state.token || '');
// "facebook" = Unified Login / system-user token (EAA...), "instagram" = classic Instagram Login token
const graph = () => process.env.GRAPH_BASE || (isFB() ? `https://graph.facebook.com/${process.env.GRAPH_VERSION || 'v27.0'}` : 'https://graph.instagram.com');
const CACHE_MS = (+process.env.CACHE_MINUTES || 60) * 60e3;
const MAX_POSTS = +process.env.MAX_POSTS || 300;
const DAY = 864e5;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'token.json');
const PUBLIC = path.join(__dirname, 'public');

/* ---------- token storage + refresh ---------- */
let state = null; // {token, refreshedAt, origin}
function loadToken() {
  try { state = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { state = null; }
  const env = process.env.IG_TOKEN;
  // a new IG_TOKEN in .env replaces the stored one
  if (env && (!state || state.origin !== env)) state = { token: env, refreshedAt: 0, origin: env };
}
function saveToken() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(state), { mode: 0o600 });
}
async function refreshToken() {
  if (!state || isFB()) return; // system-user tokens are not refreshed this way
  const u = `${graph()}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(state.token)}`;
  const r = await fetch(u);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error?.message || `refresh failed (${r.status})`);
  state.token = j.access_token;
  state.refreshedAt = Date.now();
  saveToken();
  console.log('[token] refreshed, valid ~', Math.round((j.expires_in || 0) / 86400), 'days');
}
async function maybeRefresh() {
  if (!state) return;
  if (Date.now() - state.refreshedAt < 7 * DAY) return;
  try { await refreshToken(); } catch (e) { console.warn('[token] refresh skipped:', e.message); }
}

/* ---------- Instagram API ---------- */
async function ig(pathAndQuery) {
  if (!state) throw new Error('No Instagram token. Set IG_TOKEN in .env');
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const r = await fetch(`${graph()}${pathAndQuery}${sep}access_token=${encodeURIComponent(state.token)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Instagram API ${r.status}`);
  return j;
}
const FIELDS = 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,children{media_type,media_url,thumbnail_url}';
const asMedia = c => c.media_type === 'VIDEO' ? { image: c.thumbnail_url || '', video: c.media_url } : { image: c.media_url, video: null };

async function fetchFeed() {
  let id = 'me';
  if (isFB()) {
    id = process.env.IG_USER_ID;
    if (!id) {
      const a = await ig('/me/assigned_instagram_accounts');
      id = a.data && a.data[0] && a.data[0].id;
      if (!id) throw new Error('No Instagram account is assigned to this token');
    }
  }
  const profile = await ig(`/${id}?fields=username,name,biography,profile_picture_url,followers_count,media_count`);
  const posts = [];
  let next = `/${id}/media?fields=${FIELDS}&limit=50`;
  let url = null;
  while ((next || url) && posts.length < MAX_POSTS) {
    let j;
    if (url) { // paging.next is a full URL that already carries the token
      const r = await fetch(url);
      j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error?.message || `Instagram API ${r.status}`);
    } else j = await ig(next);
    next = null;
    for (const m of j.data || []) {
      if (!m.media_url && !m.thumbnail_url) continue;
      const isVideo = m.media_type === 'VIDEO';
      posts.push({
        id: m.id,
        type: isVideo ? (m.media_product_type === 'REELS' ? 'reel' : 'video') : m.media_type === 'CAROUSEL_ALBUM' ? 'album' : 'image',
        caption: m.caption || '',
        image: isVideo ? (m.thumbnail_url || '') : m.media_url,
        video: isVideo ? m.media_url : null,
        link: m.permalink,
        date: m.timestamp,
        // carousel: every image/video in the album
        items: m.media_type === 'CAROUSEL_ALBUM' && m.children ? (m.children.data || []).map(asMedia).filter(x => x.image || x.video) : undefined,
      });
    }
    url = j.paging?.next || null;
  }
  return { profile, posts, updatedAt: new Date().toISOString() };
}

let cache = null, inflight = null;
async function getFeed() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (!inflight) {
    inflight = fetchFeed()
      .then(d => { cache = { at: Date.now(), data: d }; return d; })
      .catch(e => { if (cache) { console.warn('[feed] using stale cache:', e.message); return cache.data; } throw e; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/* ---------- HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (url.pathname === '/api/feed') {
    try {
      const data = await getFeed();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      console.error('[feed] error:', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Could not load Instagram feed' }));
    }
  }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
});

loadToken();
if (!state) console.warn('[warn] IG_TOKEN is not set. Copy .env.example to .env and add your token.');
maybeRefresh();
setInterval(maybeRefresh, 12 * 3600e3).unref();
server.listen(PORT, () => console.log(`Portfolio running on http://localhost:${PORT}`));
