# Reelio API (Cloudflare Worker + D1)

The optional backend for Reelio: Google sign-in, signed Cloudinary uploads with permanent deletes, a library and
watch history synced across devices, the account audit log, visitor analytics (on by default in the client, opt-out) and the admin visitor
report. The site itself stays static on GitHub Pages; without this Worker (`API_BASE = ''` in `js/config.js`)
everything works locally in the browser as before.

No npm packages: only `wrangler`, run through `npx`.

## Layout

```
wrangler.toml            bindings (D1 `DB`, optional RATE_LIMITER), vars, nightly cron
migrations/0001_init.sql users, videos, watch_progress, watch_sessions, audit_log
migrations/0002_analytics.sql visitors, visits, events, anon_pings, daily_stats
src/index.js             router, CORS, errors, scheduled() entry
src/context.js           per-request session/user/admin helpers, audit writes, rate limiting
src/session.js           Google ID token check (JWKS, RS256) and HS256 session tokens
src/cloudinary.js        upload signatures, Admin API lookup, destroy / bulk delete
src/stats.js             daily metrics (rollup + live) for the report
src/cron.js              rollups, IP clearing, retention, stale uploads
src/ua.js, providers.js  user-agent parser; server copy of js/online.js URL rules
src/routes/*.js          account, library (videos + uploads), watch, track (/t/*), admin
```

## One-time setup

1. **Cloudflare**: create an account, then in this folder:
   ```bash
   npx wrangler login
   npx wrangler d1 create reelio        # paste the printed database_id into wrangler.toml
   npx wrangler d1 migrations apply reelio --remote
   ```
2. **Google Cloud console** → APIs & Services → Credentials → *Create OAuth client ID* (type **Web application**).
   Authorized JavaScript origins: `https://<your-github-user>.github.io` and `http://localhost:8080` (or the port
   you serve on). Put the client id in `wrangler.toml` (`GOOGLE_CLIENT_ID`) **and** in `js/config.js`.
3. **Cloudinary** → Settings → API Keys: copy the API key into `wrangler.toml` (`CLOUDINARY_API_KEY`).
4. **Secrets** (never in the repo):
   ```bash
   npx wrangler secret put CLOUDINARY_API_SECRET
   npx wrangler secret put SESSION_SECRET          # 32+ random characters, e.g. `openssl rand -base64 48`
   ```
5. Edit `wrangler.toml`: `ALLOWED_ORIGINS` (your Pages origin). Set the admins as a secret so their emails stay
   out of the public repo: `npx wrangler secret put ADMIN_EMAILS` (comma-separated).
6. Deploy: `npx wrangler deploy`. Put the printed URL (`https://reelio-api.<account>.workers.dev`) in
   `js/config.js` → `API_BASE`, then push the site.
7. **Anonymous uploads (optional)**: signed-in users' uploads are signed by the Worker. While `uploadPreset` is set
   in `js/config.js`, signed-out visitors can still upload through the unsigned preset `reelio_unsigned` (no quota,
   delete only within ~10 min). To require sign-in instead, delete the preset in the Cloudinary console and set
   `uploadPreset: ''`.
8. Optional CI: add repository secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts:Edit, D1:Edit) and
   `CLOUDFLARE_ACCOUNT_ID`; `.github/workflows/deploy-worker.yml` then deploys and migrates on every push that
   touches `worker/`.

If the rate-limit binding is not available on your account, remove the `[[unsafe.bindings]]` block; the Worker
runs without it.

## Local development

```bash
cd worker
printf 'SESSION_SECRET=%s\nCLOUDINARY_API_SECRET=%s\n' "$(openssl rand -hex 32)" "<secret>" > .dev.vars   # gitignored
npx wrangler d1 migrations apply reelio --local
npx wrangler dev --test-scheduled                 # http://localhost:8787
```

Point the site at it with `API_BASE = 'http://localhost:8787'` and serve the site with `npx serve .` (port 3000)
or `python -m http.server 8080`; both origins are allowed by the default `ALLOWED_ORIGINS`. Trigger the nightly job
with `curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=15+0+*+*+*"`.

## API

Every response is JSON `{ data }` or `{ error: { code, message } }`. Signed-in routes take
`Authorization: Bearer <session>` from `POST /auth/google`.

| Route | Auth | Purpose |
|---|---|---|
| `POST /auth/google` `{credential}` | – | Verify the Google ID token, upsert the user → `{token, user}` |
| `POST /auth/logout` | optional | Audit the sign-out (tokens are stateless) |
| `GET /me`, `DELETE /me` | user | Profile; delete the account, its Cloudinary files and all its data |
| `GET /audit[?all=1]` | user / admin | Own audit log; everyone's for admins |
| `GET/POST /videos`, `PATCH/DELETE /videos/:id` | user | Synced library (online links re-parsed server-side; delete destroys the Cloudinary file) |
| `POST /uploads/sign`, `/uploads/:id/complete`, `/uploads/:id/fail` | user | Signed upload with size limit and daily quota; completion is verified with the Admin API |
| `POST /watch/heartbeat` | user or tracked visitor | Played seconds (capped at elapsed × 2 + 5 s), position, completion |
| `GET /watch/progress`, `/history/watch`, `/history/uploads` | user | Resume positions and history |
| `POST /t/visit`, `/t/events`, `/t/ping`, `DELETE /t/me` | – | Analytics ingestion (not sent after a visitor turns analytics off, except the anonymous ping) and erasure |
| `GET /admin/report/{summary,timeseries,breakdown,heatmap,videos,dropoff,uploads}` | admin | Visitor report |
| `GET /admin/visitors[/:id]`, `/admin/export.csv?table=visits\|events\|watch\|videos` | admin | Visitor list and detail (detail views are audited), CSV |

All list routes paginate with `?cursor=` (`nextCursor` in the response). Report routes take `from`/`to`
(`YYYY-MM-DD`, UTC, inclusive), `bots=1` to include bots, and `tz` (offset in ms) for hourly views.

## Data retention (cron, 00:15 UTC daily)

- Raw IPs cleared after `IP_RETENTION_DAYS` (30); the /24 or /48 prefix stays.
- Events, visits, watch sessions, guest progress, audit rows and anonymous pings deleted after `RETENTION_DAYS` (180).
- Yesterday (and any missed day of the last week) is rolled up into `daily_stats`, which is kept indefinitely
  and holds no personal data.
- Cloud uploads stuck in `uploading` for 24 h are marked failed.
