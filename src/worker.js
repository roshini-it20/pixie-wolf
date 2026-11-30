// Cloudflare Worker: Instagram portfolio API (free plan friendly).
// Static site is served from /public by Workers Assets; this handles /api/* and the cron.
const DAY = 864e5;
const FIELDS = 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,children{media_type,media_url,thumbnail_url}';
const asMedia = c => c.media_type === 'VIDEO' ? { image: c.thumbnail_url || '', video: c.media_url } : { image: c.media_url, video: null };
// Two token types:
//  - "facebook": Unified Login / system-user token (starts with EAA) -> graph.facebook.com, account id via /me/assigned_instagram_accounts
//  - "instagram": classic Instagram Login token (IGAA...) -> graph.instagram.com, /me
const isFB = (env, token) => env.IG_API ? env.IG_API === 'facebook' : /^EAA/.test(token || '');
const graph = (env, token) => env.GRAPH_BASE || (isFB(env, token) ? `https://graph.facebook.com/${env.GRAPH_VERSION || 'v27.0'}` : 'https://graph.instagram.com');

/* ---------- token (stored in KV, auto-refreshed) ---------- */
async function getState(env) {
  let st = await env.TOKENS.get('token', 'json');
  // a new IG_TOKEN secret replaces the stored one
  if (env.IG_TOKEN && (!st || st.origin !== env.IG_TOKEN)) {
    st = { token: env.IG_TOKEN, refreshedAt: 0, origin: env.IG_TOKEN };
    await env.TOKENS.put('token', JSON.stringify(st));
  }
  if (!st) throw new Error('No Instagram token. Set the IG_TOKEN secret.');
  return st;
}
async function maybeRefresh(env) {
  const st = await getState(env);
  if (isFB(env, st.token)) return; // system-user tokens are not refreshed this way
  if (Date.now() - st.refreshedAt < 7 * DAY) return;
  const r = await fetch(`${graph(env, st.token)}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(st.token)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { console.warn('[token] refresh skipped:', j.error?.message || r.status); return; }
  await env.TOKENS.put('token', JSON.stringify({ ...st, token: j.access_token, refreshedAt: Date.now() }));
  console.log('[token] refreshed');
}

/* ---------- Instagram ---------- */
async function igJson(url) {
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Instagram API ${r.status}`);
  return j;
}
async function fetchFeed(env) {
  const { token } = await getState(env);
  const t = encodeURIComponent(token), base = graph(env, token), max = +env.MAX_POSTS || 300;
  let id = 'me';
  if (isFB(env, token)) {
    id = env.IG_USER_ID;
    if (!id) {
      const a = await igJson(`${base}/me/assigned_instagram_accounts?access_token=${t}`);
      id = a.data && a.data[0] && a.data[0].id;
      if (!id) throw new Error('No Instagram account is assigned to this token');
    }
  }
  const profile = await igJson(`${base}/${id}?fields=username,name,biography,profile_picture_url,followers_count,media_count&access_token=${t}`);
  const posts = [];
  let url = `${base}/${id}/media?fields=${FIELDS}&limit=50&access_token=${t}`;
  while (url && posts.length < max) {
    const j = await igJson(url);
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
async function refreshFeed(env) {
  const data = await fetchFeed(env);
  await env.TOKENS.put('feed', JSON.stringify({ at: Date.now(), data }));
  return data;
}
async function getFeed(env) {
  const cached = await env.TOKENS.get('feed', 'json');
  const ttl = (+env.CACHE_MINUTES || 60) * 60e3;
  if (cached && Date.now() - cached.at < ttl) return cached.data;
  try { return await refreshFeed(env); }
  catch (e) { if (cached) { console.warn('[feed] stale:', e.message); return cached.data; } throw e; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/feed') {
      try {
        return Response.json(await getFeed(env), { headers: { 'Cache-Control': 'public, max-age=300' } });
      } catch (e) {
        console.error('[feed]', e.message);
        return Response.json({ error: 'Could not load Instagram feed' }, { status: 502 });
      }
    }
    if (url.pathname === '/api/healthz') return new Response('ok');
    return env.ASSETS.fetch(req);
  },
  // hourly cron keeps the feed warm and the token fresh
  async scheduled(_evt, env, ctx) {
    ctx.waitUntil((async () => { await maybeRefresh(env); await refreshFeed(env); })().catch(e => console.error('[cron]', e.message)));
  },
};
