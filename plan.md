# Plan: Cloudinary video storage + Cloudflare backend for users, history, audit log and watch time

## Goal

| Data | Where it lives |
|---|---|
| Uploaded video files | **Cloudinary** (`jdef8ixr`, Dynamic folders, `asset_folder: reelio/<userId>`) |
| Users, added videos (uploads and online URLs), upload history, watch history and watch time, audit log | **Cloudflare D1** (SQLite, SQL), reached only through a **Cloudflare Worker** API |
| Local cache, guest mode, playback settings | The browser's existing **IndexedDB** and localStorage, as today |
| The site | **GitHub Pages**, unchanged: static, no build step |

Why Cloudflare: GitHub Pages can't run a server or a database. A Worker is a small server that can:
- hold the **Cloudinary API secret**, so uploads are **signed** (no public unsigned preset to abuse) and deletes are **permanent** (no 10-minute limit)
- write the **audit log server-side**, so users can't forge or edit it
- give every signed-in user the same library and history on **any device**

Firebase is not used. D1 is used instead of MySQL: it is SQL too, it is included in Cloudflare's free plan, and the Worker talks to it without connection management. If MySQL is a hard requirement, a Worker can reach an external MySQL through **Hyperdrive**. That's out of scope here; check plan availability first.

## Architecture

```
Browser (GitHub Pages, https://<user>.github.io/Reelio/)
  auth.js ── Google Identity Services ──► Google ID token
  api.js  ── fetch + Bearer session ───► Worker  https://reelio-api.<account>.workers.dev
  cloudinary.js ── signed upload (XHR) ─► Cloudinary  (signature from Worker)
  db.js (IndexedDB) = local cache + guest mode

Worker (worker/src/*.js, deployed with wrangler)
  /auth/*      verifies the Google ID token (RS256, Google JWKS) → issues a Reelio session token (HS256)
  /uploads/*   signs Cloudinary params; confirms uploads (Admin API or webhook)
  /videos/*    library CRUD; DELETE also destroys the Cloudinary asset
  /watch/*     playback heartbeats → watch_progress / watch_sessions
  /history/*, /audit   paginated reads (an audit view across all users for admins only)
  every mutating route ──► audit_log (INSERT only)
  D1 binding: DB    Secrets: CLOUDINARY_API_SECRET, SESSION_SECRET    Vars: GOOGLE_CLIENT_ID, ALLOWED_ORIGINS, ADMIN_EMAILS
```

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Sign-in | **Google Identity Services** (`accounts.google.com/gsi/client`) gives an ID token. The Worker verifies it against Google's JWKS (WebCrypto, keys cached) and checks `aud`, `iss`, `exp` and `email_verified`. It then issues its own **HS256 session token** valid for 30 days, kept via `storage.js` (`vp:session`). | No Firebase, no npm dependencies, and only one fast HMAC check per request (Workers on the free plan have a small CPU budget per request). Cookies aren't used because the site (`github.io`) and the API (`workers.dev`) are different sites, and browsers block third-party cookies. |
| Guest mode | *Superseded by `summarize_plan.md`:* guests' library, uploads and history stay local, but guests who **allow analytics** also send visits, events and watch heartbeats; without consent only an anonymous `/t/ping` counter is sent. **Cloud upload and account history need sign-in.** | Keeps the private and offline behavior by default. A server signature needs an identity. |
| Cloudinary auth | **Signed uploads.** `POST /uploads/sign` creates a `videos` row (`status: uploading`) and returns `{ apiKey, timestamp, signature, assetFolder, publicId }`. The unsigned preset is deleted. | Abuse needs a signed-in user, and per-user quotas become possible. |
| Upload confirmation | The client calls `POST /uploads/:id/complete` with the Cloudinary response. The Worker re-checks it with the Cloudinary Admin API (`GET resources/video/upload/<publicId>`) before setting `ready`. A Cloudinary webhook to `/cloudinary/webhook` (signature-verified) can be added as a fallback. | The server never trusts the client's word that a file exists. |
| Delete | `DELETE /videos/:id` sets the row to `deleted`, calls Cloudinary `destroy` (signed), and logs to the audit log. Rows are soft-deleted, so history keeps them. | This was impossible without a server. |
| Watch tracking | Applies to `<video>` playback (uploads, cloud and bundled direct files). The player adds up **actually played** seconds: `timeupdate` deltas, ignoring seeks, while not paused. It sends a heartbeat every **60 s** and on pause, end, close and `visibilitychange: hidden`, using `fetch(..., { keepalive: true })`, which unlike `sendBeacon` can send an Authorization header. The server caps each delta at roughly the elapsed time × 2 + 5 s. | Accurate watch time that can't easily be inflated. 60 s keeps D1 writes within the free plan. |
| Embeds (YouTube, etc.) | Only record **"opened"** (a session with no watched seconds). The iframe hides playback time. Using the YouTube IFrame API is a possible later addition. | Avoids misleading numbers. |
| Resume position | `watch_progress.last_position` on the server. On open, use whichever of the server and local positions was updated most recently. | Resume works across devices. |
| Local IndexedDB role | A cache of the signed-in user's library, synced on sign-in and on load. Guest videos stay local. A guest video can later be "moved to cloud". | The player and library keep reading IndexedDB, so few changes are needed there. |
| Audit log | Written **only by the Worker** inside each mutating handler. No update or delete routes. Removed after 180 days by a **Cron Trigger**. | Tamper-resistant from the client side, with a bounded size. |
| CORS | Allow only `ALLOWED_ORIGINS` (`https://<user>.github.io`, `http://localhost:*`), with the `Authorization` and `Content-Type` headers. | Other sites can't use the API from a browser. |

## D1 schema (`worker/migrations/0001_init.sql`)

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,               -- uuid
  google_sub    TEXT NOT NULL UNIQUE,
  email         TEXT,
  name          TEXT,
  picture       TEXT,
  is_admin      INTEGER NOT NULL DEFAULT 0,     -- derived from ADMIN_EMAILS on login
  created_at    INTEGER NOT NULL,               -- epoch ms
  last_login_at INTEGER
);

CREATE TABLE videos (                           -- "added videos" + upload history
  id          TEXT PRIMARY KEY,                 -- same id as the IndexedDB record
  user_id     TEXT NOT NULL REFERENCES users(id),
  source      TEXT NOT NULL CHECK (source IN ('upload', 'online')),
  title       TEXT NOT NULL,
  url         TEXT,
  embed_json  TEXT,                             -- {provider, videoId, href?} for online embeds
  public_id   TEXT,                             -- Cloudinary
  mime_type   TEXT,
  size        INTEGER,
  duration    REAL,
  thumbnail   TEXT,
  status      TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'failed', 'deleted')),
  error       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX videos_user_created ON videos (user_id, created_at DESC);

CREATE TABLE watch_progress (                   -- one row per user × video
  user_id          TEXT NOT NULL REFERENCES users(id),
  video_ref        TEXT NOT NULL,               -- videos.id, or a bundled id from data/library.json
  title            TEXT,                        -- snapshot (bundled videos have no videos row)
  last_position    REAL NOT NULL DEFAULT 0,
  duration         REAL,
  watched_seconds  REAL NOT NULL DEFAULT 0,     -- total across sessions
  play_count       INTEGER NOT NULL DEFAULT 0,
  completed        INTEGER NOT NULL DEFAULT 0,
  first_watched_at INTEGER NOT NULL,
  last_watched_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, video_ref)
);
CREATE INDEX watch_progress_recent ON watch_progress (user_id, last_watched_at DESC);

CREATE TABLE watch_sessions (                   -- one row per viewing
  id              TEXT PRIMARY KEY,             -- generated by the client per open
  user_id         TEXT NOT NULL REFERENCES users(id),
  video_ref       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('video', 'embed')),
  started_at      INTEGER NOT NULL,
  last_beat_at    INTEGER NOT NULL,
  watched_seconds REAL NOT NULL DEFAULT 0,
  last_position   REAL
);
CREATE INDEX watch_sessions_user ON watch_sessions (user_id, started_at DESC);

CREATE TABLE audit_log (                        -- INSERT only, written by the Worker
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  user_id     TEXT,                             -- NULL for failed sign-ins
  action      TEXT NOT NULL,                    -- login, login_failed, logout, upload_signed, upload_ready,
                                                -- upload_failed, video_added, video_renamed, video_deleted,
                                                -- cloud_destroyed, account_deleted
  target_id   TEXT,
  detail_json TEXT,
  country     TEXT,                             -- request.cf.country; no raw IP stored
  user_agent  TEXT
);
CREATE INDEX audit_user_at ON audit_log (user_id, at DESC);
CREATE INDEX audit_at ON audit_log (at);
```

## Worker API

| Method and path | Purpose | Audit action |
|---|---|---|
| `POST /auth/google` `{credential}` | Verify the Google ID token, upsert the user, return `{token, user}` | `login` / `login_failed` |
| `POST /auth/logout` | Record logout. Tokens are stateless; the client discards its token. | `logout` |
| `GET /me`, `DELETE /me` | Profile; delete the account (all rows plus all Cloudinary assets) | `account_deleted` |
| `GET /videos?cursor=` | The user's library (not deleted) | — |
| `POST /videos` | Add an online URL video. The server re-parses the URL with the same `PROVIDERS` rules. | `video_added` |
| `PATCH /videos/:id` `{title}` | Rename | `video_renamed` |
| `DELETE /videos/:id` | Soft-delete and Cloudinary `destroy` | `video_deleted`, `cloud_destroyed` |
| `POST /uploads/sign` `{id, title, size, mimeType}` | Check the size limit and daily upload quota, create the `uploading` row, return the signature | `upload_signed` |
| `POST /uploads/:id/complete` `{publicId}` | Check with the Admin API and set `ready` with url, duration, size and thumbnail | `upload_ready` |
| `POST /uploads/:id/fail` `{error}` | Set `failed` | `upload_failed` |
| `POST /watch/heartbeat` `{sessionId, videoRef, title, kind, position, delta, duration, ended}` | Upsert the session and progress, with server-side caps on `delta` | — (watch data is history, not audit) |
| `GET /history/watch?cursor=` | Recently watched, with watch time and resume position | — |
| `GET /history/uploads?cursor=` | All uploads, including failed and deleted ones | — |
| `GET /audit?cursor=` | The user's own audit entries. Admins can pass `?all=1`. | — |

Every route except `/auth/google` needs `Authorization: Bearer <session>`, and every query is scoped by `user_id` from the token. Write inputs are checked for length and type. Each response is JSON `{ data }` or `{ error: { code, message } }`.

## Free-plan budget (check current numbers on the Cloudflare and Cloudinary pricing pages)

| Resource | Free allowance (approx.) | Main consumer |
|---|---|---|
| Worker requests | 100,000 per day | Heartbeats (1 per minute of viewing) plus library calls |
| Worker CPU | about 10 ms per request | Google JWKS check on login only. Sessions use HMAC. |
| D1 rows written | 100,000 per day | About 2–4 per heartbeat, so roughly 400+ viewing hours per day |
| D1 rows read | 5 million per day | History pages, library sync |
| D1 storage | 5 GB | Audit log, limited to 180 days by the cron |
| Cron Triggers | Included | Audit retention, cleaning up stale `uploading` rows |
| Cloudinary | Limited storage, bandwidth and credits | Video files and thumbnails, enforced by a per-user daily upload quota in `/uploads/sign` |

## Phases

### Phase 0: Accounts and setup (you)
1. **Cloudflare**: create an account. Run `npx wrangler login`, then `npx wrangler d1 create reelio`.
2. **Google Cloud console**: create an OAuth client ID (type Web). Add the authorized JavaScript origins `https://<user>.github.io` and `http://localhost:8080` (or the port you serve on).
3. **Cloudinary**: note the API key. The API secret goes only into `npx wrangler secret put CLOUDINARY_API_SECRET`. Delete any unsigned preset.
4. Generate `SESSION_SECRET` (32+ random bytes) and run `wrangler secret put SESSION_SECRET`.

### Phase 1: `js/cloudinary.js` (done; one change in Phase 4)
Upload with progress, chunking, retries, abort and size limit. It is currently written for an unsigned preset. Phase 4 swaps `upload_preset` for the signed parameters from `/uploads/sign` and replaces `deleteByToken` with `DELETE /videos/:id`.

### Phase 2: Worker skeleton, schema, auth and audit
- `worker/wrangler.toml` (D1 binding `DB`, vars, a cron schedule), `worker/migrations/0001_init.sql`, and `worker/src/` with a small router, CORS, JSON helpers, `auth.js` (Google JWKS check plus HS256 sessions), `audit.js` and `db.js` (prepared statements only). No npm packages beyond `wrangler` itself, which runs through `npx`.
- Run `npx wrangler d1 migrations apply reelio --local`. Develop with `npx wrangler dev` (secrets go in `worker/.dev.vars`, which is gitignored).
- Routes: `/auth/google`, `/auth/logout`, `/me`, `/audit`.

### Phase 3: Videos, signed uploads, deletes
- `/videos` CRUD, `/uploads/sign|complete|fail`, Cloudinary signing (SHA-1 over the sorted parameters plus the secret, via `crypto.subtle`), Admin API checks and `destroy`.
- Per-user quota (for example, N uploads or N MB per day), checked in `/uploads/sign`.
- Cron: delete audit rows older than 180 days, and mark `uploading` rows older than 24 h as `failed`.

### Phase 4: Client integration
- **`js/config.js`**: `API_BASE` and `GOOGLE_CLIENT_ID`. Cloud features are on only when both are set.
- **`js/auth.js`** (new): loads the GIS script lazily, renders the sign-in button, exchanges the credential at `/auth/google`, stores the session via `storage.js`, and runs `onUserChanged`.
- **`js/api.js`** (new, the only module that talks to the Worker): a fetch wrapper with the Bearer token, signs out on `401`, and returns readable errors.
- **`upload.js`**: Cloud or This browser destination. Cloud runs `sign`, then `uploadToCloudinary` (signed), then `complete`, then `addVideo` locally. On failure it calls `fail`.
- **`online.js`**: when signed in, also `POST /videos`.
- **`library.js`**: "Cloud" badge, plus rename and delete through the API for cloud and synced records.
- **`app.js`**: header sign-in and avatar menu; on sign-in and load, sync `GET /videos` into IndexedDB.

### Phase 5: Watch tracking (`player.js`)
- A per-open `sessionId`. Played seconds are added up from `timeupdate` deltas (≤ 1.5 s × playbackRate, so seeks are ignored).
- A heartbeat every 60 s and on pause, `ended`, close and page hidden, sent with `keepalive`. A small offline queue lives in `storage.js` and is capped and sent again later.
- Embeds send a single `kind: 'embed'` heartbeat on open.
- Resume: merge the server's `last_position` when it is newer than the local one.

### Phase 6: History UI
- A "History" dialog with tabs: **Watched** (recent, watch time, resume), **Uploads** (with status) and **Activity** (the user's audit log).
- An admin-only **Audit** tab (`?all=1`).

### Phase 7: Deploy, docs and privacy
- `.github/workflows/deploy-worker.yml`: runs `wrangler deploy` and `wrangler d1 migrations apply --remote` when files in `worker/` change, using the repo secret `CLOUDFLARE_API_TOKEN`. Pages deploys stay as they are. `worker/` source is public but contains no secrets.
- `.gitignore`: `worker/.dev.vars`, `.wrangler/`, `node_modules/`.
- Update `README.md` (setup) and `CLAUDE.md` (the Worker, the API, module ownership for `api.js` and `auth.js`). In `business.md`, Reelio now has accounts and stores personal data. Add a privacy note covering what is stored, the 180-day audit retention, and account deletion through `DELETE /me`.

## Security checklist
- The Cloudinary secret and session secret exist only as Worker secrets, never in the repo or the site.
- Every D1 query uses bound parameters (`prepare(...).bind(...)`) and filters by the token's `user_id`.
- The server is the authority for upload size, quota, URLs and watch-delta caps. The client is never trusted.
- CORS is limited to the Pages origin and localhost. Responses carry no cookies.
- The session token in localStorage can be read by injected scripts, so keep the existing `escapeHtml` discipline. A shorter token lifetime with silent re-sign-in through GIS is an option.

## Testing
1. **Worker, locally**: run `npx wrangler dev` against the local D1 and call every route with `curl`. Without a token you should get `401`. Using another user's video id should return `404`. An oversized `delta` should be capped.
2. **End to end**, with `npx serve .` plus `wrangler dev` (point `API_BASE` at localhost): sign in, upload small and chunked files, rename, delete (the asset should disappear in the Cloudinary Media Library), add a YouTube URL, and watch a video for about 3 minutes. Then check `watch_progress.watched_seconds` (about 180) and the audit rows.
3. **Cross-device**: sign in from a second browser and check that the library, resume position and history appear.
4. **Guest mode**: signed out, the app works exactly as today, and the network panel shows no Worker calls.
5. **Upgrade**: existing local libraries are untouched.

## Open questions
1. Should signed-in users' **local-only uploads** (Blobs) stay local, or be offered "Move to cloud"?
2. **Admin audit view**: who are the admins (`ADMIN_EMAILS`)?
3. **Retention**: is 180 days right for the audit log, and should watch sessions also expire?
4. Do you have a **custom domain**? If so, the API could live on it (for example `api.<domain>`), and same-site cookies could replace the localStorage token.
