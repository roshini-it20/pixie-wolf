# Instagram portfolio (no Behold)

Shows all your Instagram photos and reels on your own site. A small Node server holds your token and talks to Instagram. The browser only calls `/api/feed`.

## 1. Get a token (one time, ~10 min)
1. Switch Instagram to a **professional** account (Settings → Account type).
2. Go to https://developers.facebook.com → create an app → add **Instagram API with Instagram Login**.
3. In *API setup*, add your Instagram account as a tester/role, then click **Generate token**.
4. Copy the token.

Your own account only needs Standard Access, so no App Review.

## 2. Run
```
cp .env.example .env     # paste IG_TOKEN
npm start                # needs Node 18+
```
Open http://localhost:3000

## How it works
- `GET /api/feed` fetches profile + all media (follows paging), cached in memory (`CACHE_MINUTES`). If Instagram fails, the last good copy is served.
- The token is refreshed automatically once it is older than 7 days (checked every 12h) and stored in `data/token.json`. To switch tokens, put the new one in `.env` and restart.
- Reels are `VIDEO` with `media_product_type=REELS`; they play in the lightbox.
- Instagram media URLs expire, which is why the feed is re-fetched hourly.

## Deploy free on Cloudflare Workers
Free plan, always on, no sleeping, no disk needed (token and cache live in Cloudflare KV).

```
npm install
npx wrangler login
npx wrangler kv namespace create TOKENS      # copy the id it prints into wrangler.toml
npx wrangler secret put IG_TOKEN             # paste your Instagram token
npx wrangler deploy
```
You get a `https://instagram-portfolio.<you>.workers.dev` URL. Add your own domain in the Cloudflare dashboard (Workers → Settings → Domains).

- An hourly cron refreshes the feed and renews the token (when older than 7 days), so visitors always get a cached response.
- To use a new token later: `npx wrangler secret put IG_TOKEN` again.
- Local test of the Worker: put `IG_TOKEN=...` in `.dev.vars`, then `npm run dev`. (`npm start` runs the plain Node version instead.)

## Token types
- Token starting with `EAA...` (Unified Login / system user): the server uses graph.facebook.com and finds your Instagram account via `/me/assigned_instagram_accounts`. Not auto-refreshed.
- Token starting with `IGAA...` (classic Instagram Login): uses graph.instagram.com and is auto-refreshed.
- Override with `IG_API=facebook|instagram`, `IG_USER_ID=...` or `GRAPH_VERSION=...` if needed.
