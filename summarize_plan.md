# Summary plan: implementing Cloudinary storage, the Cloudflare backend, and visitor auditing

This file merges three detailed plans into one build order and settles where they disagree. The detailed plans stay the reference for each part:

| Plan | Covers |
|---|---|
| `cloudinary_plan.md` | Cloud uploads and Cloudinary-hosted default videos, **with no server** (unsigned preset) |
| `plan.md` | Cloudflare Worker + D1: Google sign-in, signed uploads, permanent deletes, synced library, watch history, account audit log |
| `Audit_plan.md` | Visitor analytics: visits, device, IP, location, watch and upload events, consent, admin visitor report |

## End state

```
Browser (GitHub Pages, static, no build step)
  app.js        wires everything (unchanged role)
  cloudinary.js uploads to Cloudinary (unsigned in Milestone 2, signed from Milestone 5)
  api.js        the ONLY module that sends requests to the Worker (session header, keepalive, retries)
  auth.js       Google Identity Services sign-in
  analytics.js  consent, visitor/visit ids, event queue; sends through api.js
  db.js / storage.js  IndexedDB cache + localStorage, as today
  admin.html + js/admin.js   admin-only report page
  privacy.html  privacy notice

Cloudflare Worker (worker/, deployed with npx wrangler) + D1
  /auth/*  /me  /videos/*  /uploads/*  /watch/heartbeat  /history/*  /audit
  /t/visit  /t/events  /t/ping  /t/me            (analytics ingestion, works without sign-in)
  /admin/report/*  /admin/visitors*  /admin/export.csv   (admins only)
  nightly cron: rollups, IP clearing, retention, stale-row cleanup

Cloudinary: video files and thumbnails (folder reelio/, reelio/<userId>/ after sign-in, reelio/defaults/)
```

## How the conflicts between the plans are settled

| Topic | `cloudinary_plan.md` / `Audit_plan.md` vs `plan.md` | Decision for implementation |
|---|---|---|
| Unsigned vs signed uploads | Unsigned preset now vs signed through the Worker | **Both, in order.** Unsigned ships first (Milestone 2) behind `CLOUD_ENABLED`. Milestone 5 swaps to signed uploads and deletes the unsigned preset. Records written by both are the same shape, so nothing migrates. *If you don't want any public upload preset, skip Milestone 2* and go straight to Milestone 5. |
| Record for a cloud upload | `source: 'cloud'` + `cloud: {publicId, deleteToken, deleteTokenExpires}` vs D1 `videos.source IN ('upload','online')` | Use `source: 'cloud'` everywhere. D1 `videos.source` allows `'cloud'`. After Milestone 5 the `cloud` field keeps `publicId`; `deleteToken` fields are no longer written. |
| Cloudinary folder | `reelio` vs `reelio/<userId>` | Unsigned (Milestone 2): `reelio`. Signed: `reelio/<userId>` (the Worker sets it). Defaults: `reelio/defaults`. |
| Guest data sent to Cloudflare | "Nothing" (`plan.md`) vs "consented analytics" (`Audit_plan.md`) | **Consent decides.** No choice or "No thanks" (or GPC/DNT) → only the anonymous `/t/ping` counter. "Allow" → analytics and guest watch heartbeats. Library, uploads and history for guests stay local, as `plan.md` says. Update `plan.md`'s Guest mode row and `business.md`. |
| Watch time recorded twice | `/watch/heartbeat` (`plan.md`) vs `watch` events (`Audit_plan.md`) | **One path.** Watch time goes only through `/watch/heartbeat`, which accepts a `visitorId` and an optional session token. Analytics events record only `video_open` / `video_close`. The report reads watch time from `watch_sessions`. |
| Who talks to the Worker | `api.js` only (`plan.md`) vs `analytics.js` sends to `/t/*` | `api.js` is the only module that sends requests to the Worker. `analytics.js` builds payloads and calls `api.js` (`api.send(path, body, { keepalive })`). |
| Where IP is stored | `audit_log` keeps country only vs `visits.ip` | Both, unchanged: `audit_log` (account security) never stores a raw IP; `visits.ip` holds it for `IP_RETENTION_DAYS` (30), then a truncated prefix only. |
| D1 migrations | `plan.md` 0001 + `Audit_plan.md` changes to its tables | Nothing is deployed yet, so build the changes into **`0001_init.sql`** directly (`videos.source` includes `'cloud'`; `watch_sessions` / `watch_progress` have nullable `user_id`, plus `visitor_id` and `visit_id`). Analytics tables go in **`0002_analytics.sql`**. |
| Delete for cloud files | Delete token (~10 min) vs Worker `destroy` | Milestone 2: delete token, with the "delete it by hand in the console" message after it expires. Milestone 5: `DELETE /videos/:id` for signed-in users. A guest's unsigned uploads from before Milestone 5 still need deleting by hand. |
| Cron | Two separate lists | One nightly job: audit rows > 180 days; `uploading` > 24 h → `failed`; analytics rollup into `daily_stats`; clear `visits.ip` > 30 days; delete events/visits/watch sessions > 180 days; close stale visits. |
| Admins | `ADMIN_EMAILS` in both | One Worker var, `ADMIN_EMAILS`. Admins see the Audit tab (Milestone 7) and `admin.html`. |

## Milestones

Each milestone can be merged and deployed on its own; the site keeps working at every step. Pages deploys stay automatic on push to `main`.

### Milestone 0: Setup and decisions (you)
- Answer the open questions below. Most important: whether to keep Milestone 2 (public unsigned preset), the consent model, and IP retention.
- **Cloudinary**: unsigned preset for Milestone 2 (settings in `cloudinary_plan.md` Phase 0), optional `reelio_thumb` transformation, optional `reelio-default` tag with "Resource list" unrestricted.
- **Cloudflare**: account, `npx wrangler login`, `npx wrangler d1 create reelio`.
- **Google Cloud**: OAuth client ID (Web) with your Pages origin and `http://localhost:8080`.
- Secrets via `wrangler secret put`: `CLOUDINARY_API_SECRET`, `SESSION_SECRET`. Never in the repo.

### Milestone 1: Default videos from Cloudinary (client only)
Source: `cloudinary_plan.md` Phase 1.
- `cloudinary.js`: `deliveryUrl()`, `listByTag()` (never throws). `config.js`: `defaultTag`, `isCloudListEnabled()`.
- `seedLibrary()`: `cloudinary: "<publicId>"` entries → url + thumbnail; tag pass after first render; ids `cloudinary-<publicId>`.
- Docs: README `library.json` section; CLAUDE.md seeding section.

### Milestone 2: Cloud uploads, unsigned (client only, optional)
Source: `cloudinary_plan.md` Phases 2–3.
- Upload dialog "Save to: Cloud / This browser" (`uploadTarget` setting), progress, cancel, retry, fall back to local, 100 MB limit.
- `source: 'cloud'` records; Cloud badge, filter option, `--badge-cloud` token.
- Cloud-aware delete (token window + honest message), **Copy as default entry** action.
- Turn on `CLOUD_ENABLED` when merged.

### Milestone 3: Worker skeleton and shared client transport
Source: `plan.md` Phase 2 (without sign-in routes yet), Phase 7 CI.
- `worker/wrangler.toml` (D1 binding `DB`, vars `ALLOWED_ORIGINS`, `ADMIN_EMAILS`, `GOOGLE_CLIENT_ID`, `IP_RETENTION_DAYS`, cron), router, CORS, JSON helpers, prepared statements only, rate-limit binding.
- Migrations `0001_init.sql` (with the changes above) and `0002_analytics.sql`.
- `js/api.js`: fetch wrapper (`{data}` / `{error}`), optional Bearer token, `keepalive` sends, small capped offline queue in `storage.js`. `config.js`: `API_BASE`.
- `.github/workflows/deploy-worker.yml` (deploy + `d1 migrations apply --remote` when `worker/` changes); `.gitignore`: `worker/.dev.vars`, `.wrangler/`.

### Milestone 4: Consent and visitor analytics (no sign-in needed)
Source: `Audit_plan.md` Phases A–C.
- `privacy.html`; consent banner, footer Privacy link, Privacy panel (change choice, "Delete my analytics data"); GPC/DNT respected.
- Worker: `/t/visit` (IP, `request.cf` geo/ASN, UA + client hints parsing, bot flag), `/t/events` (batched, validated, capped), `/t/ping`, `/t/me`.
- `js/analytics.js`: visitor id, visit id (30 min idle), active time, event queue and flushes via `api.js`.
- Callbacks wired in `app.js`: `view`, search/filter/sort, `video_open`/`video_close`, upload and URL outcomes, rename/delete, errors. Modules get callbacks (`onEvent`, `onPlaybackEvent`, extended `onChange`); none of them import `analytics.js`.
- Cron: IP clearing, retention, stale visits.

### Milestone 5: Sign-in, signed uploads, synced library
Source: `plan.md` Phases 2 (auth), 3 and 4.
- Worker: `/auth/google` (Google JWKS, HS256 session), `/auth/logout`, `/me` (incl. `DELETE /me` removing videos, Cloudinary assets and analytics rows), `/audit`, `/videos` CRUD, `/uploads/sign|complete|fail`, Cloudinary signing and `destroy`, per-user daily quota. Each mutating route writes `audit_log`.
- `js/auth.js`; header sign-in and avatar menu; sync `GET /videos` into IndexedDB on sign-in and load.
- `cloudinary.js`: signed parameters replace `upload_preset`; `deleteByToken` replaced by `DELETE /videos/:id`. **Delete the unsigned preset** in the Cloudinary console and remove `uploadPreset` from `config.js`.
- Cloud uploads require sign-in from here on; "This browser" stays available to everyone.
- Link visitor ids to users on sign-in (`Audit_plan.md` Phase E).

### Milestone 6: Watch tracking
Source: `plan.md` Phase 5, adjusted for guests.
- `player.js`: one played-seconds counter (`timeupdate` deltas ≤ 1.5 s × rate, seeks ignored) and `onPlaybackEvent` callback for open/heartbeat/close/error.
- `app.js` sends heartbeats to `/watch/heartbeat` every 60 s and on pause/end/close/hidden (signed in, or guest with consent and `visitorId`). Embeds: open time only, labelled as such.
- Resume position merged from the server for signed-in users.

### Milestone 7: History and the admin visitor report
Source: `plan.md` Phase 6, `Audit_plan.md` Phase D.
- History dialog for signed-in users: Watched, Uploads, Activity; admin Audit tab.
- Cron rollup into `daily_stats`; `/admin/report/*`, `/admin/visitors*` (viewing a visitor writes `admin_viewed_visitor`), `/admin/export.csv`.
- `admin.html` + `js/admin.js` + `css/admin.css`: headline numbers, trends and busy-hour heat map, videos (watch time, plays, completion, drop-off), uploads, audience (country/city/referrer/ISP), technology (device/OS/browser/screen), visitors list, visitor timeline, CSV export, print to PDF.

### Milestone 8: Docs and wrap-up
- `README.md`: Cloud upload option and limits, Cloudinary defaults, sign-in, privacy, project structure (`api.js`, `auth.js`, `analytics.js`, `cloudinary.js`, `config.js`, `worker/`, `admin.html`, `privacy.html`).
- `CLAUDE.md`: `cloud` source and `cloud` field in the record shape; module ownership (`api.js` only talks to the Worker, `analytics.js` gets events only through `app.js` callbacks); the Worker, migrations and `npx wrangler dev`; the consent rule.
- `business.md`: accounts and personal data; privacy and retention summary.
- `plan.md`: mark its Guest mode row as superseded by the consent rule above.
- Optional later: YouTube/Vimeo player APIs for real embed watch time; weekly emailed report.

## Dependencies at a glance

```
M0 ─► M1 ─► M2 (optional)
M0 ─► M3 ─► M4 ─► M5 ─► M6 ─► M7 ─► M8
            M2 is replaced (not migrated) by M5's signed uploads
```

M1–M2 need no Cloudflare. M4 needs no sign-in. M6 guest heartbeats need M4's consent and visitor id; signed-in heartbeats need M5.

## Rules that hold across all milestones

- **Secrets** (`CLOUDINARY_API_SECRET`, `SESSION_SECRET`, `CLOUDFLARE_API_TOKEN`) live only in Worker secrets / GitHub repo secrets. `deploy.yml` publishes the repo root, so nothing secret goes in it.
- **Site stays static**: relative paths, no build step, no npm packages in the site. Only `worker/` uses `npx wrangler`.
- **Architecture**: `app.js` wires modules through callbacks; one owner per external system (`db.js` IndexedDB, `storage.js` localStorage, `cloudinary.js` Cloudinary, `api.js` the Worker); `online.js` stays free of imports from player/library/app; all user strings rendered with `escapeHtml`.
- **IndexedDB**: no schema change is needed (`source: 'cloud'` and `cloud` are plain fields). If one becomes needed, bump `DB_VERSION` with an upgrade branch.
- **Server is the authority** for upload size, quotas, watch-delta caps and audit writes; `/t/*` data is labelled as client-reported analytics.
- **Privacy**: nothing is tracked before consent; no fingerprinting; raw IPs 30 days; raw analytics 180 days; daily aggregates kept; users can delete their data.

## Testing per milestone

Manual, with `npx serve .` (plus `npx wrangler dev` from Milestone 3, `API_BASE` pointed at it). Full checklists are in the source plans:

| Milestone | Check |
|---|---|
| 1 | `cloudinary_plan.md` Testing 1–3 |
| 2 | `cloudinary_plan.md` Testing 4–9 |
| 3 | Worker answers with CORS for allowed origins only; migrations apply locally and remotely; Pages site unchanged |
| 4 | `Audit_plan.md` Testing 1–3, 5–7, 10 |
| 5 | `plan.md` Testing 1–3, 5; the unsigned preset no longer accepts uploads |
| 6 | `plan.md` Testing 2 (watch ≈ 180 s), `Audit_plan.md` Testing 4; guest without consent sends no heartbeats |
| 7 | `Audit_plan.md` Testing 8–9; History dialog shows the same data as D1 |
| Every milestone | Signed out, no consent: the app works exactly as before and the Network panel shows only the `/t/ping` request |

## Open questions (merged from all three plans)

1. **Public upload preset**: keep Milestone 2 (unsigned uploads, abuse risk, ~10 min delete window) or skip straight to signed uploads in Milestone 5?
2. **Cloud upload offline copy**: also keep a local Blob for offline play, or the URL only?
3. **Tag-based defaults**: wanted (needs "Resource list" public), or is `library.json` enough? Should Cloudinary defaults get their own badge?
4. **Audience and consent**: which countries are visitors from? Is consent-first acceptable, or should guest tracking be dropped entirely (signed-in users only)?
5. **Raw IP retention**: 30 days, longer, or truncated only?
6. **Stored detail**: search text, upload titles, full referrer URLs: store them, or only the summaries in `Audit_plan.md`?
7. **Admins**: which emails go in `ADMIN_EMAILS`?
8. **Retention**: 180 days for the audit log, raw analytics and watch sessions?
9. **Local uploads for signed-in users**: stay local, or offer "Move to cloud"?
10. **Custom domain**: available? It would allow same-site cookies instead of a localStorage token and an `api.<domain>` Worker URL.
11. **Weekly emailed report**: wanted (needs an email provider)?
