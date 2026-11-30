# Plan: Visitor audit log, watch and upload tracking, and a visitor report

## Goal

Record, for **every visitor** (signed in or not):

- that they visited: when, how long they stayed, which pages/views they opened, where they came from
- **what they watched** and for how long (actually played seconds, not just "opened")
- **what they uploaded or added** (cloud upload, local upload, online URL), and renames/deletes
- their **device and network**: device type, OS, browser, screen, language, time zone, IP address, country/region/city, ISP/ASN

Then provide an admin-only **visitor report**: total and unique visitors, trends, top videos, watch time, uploads, devices, locations, referrers, and a per-visitor timeline, with CSV export.

## Constraints and how this fits the other plans

- GitHub Pages is static: it cannot see IPs or store anything. **The IP address and trustworthy timestamps can only be captured server-side.** This plan therefore depends on the **Cloudflare Worker + D1** from `plan.md` (Phases 0 and 2) and extends its schema. It does not need Google sign-in to start: anonymous visitor tracking can ship before accounts.
- `plan.md` currently promises "Guest mode: nothing is sent to Cloudflare". **This plan changes that promise** for guests who give consent (see Privacy). `plan.md`'s Guest mode row and `business.md` must be updated when this ships.
- `cloudinary_plan.md` (no-backend uploads) still works on its own. When this plan is live, its upload/delete steps also emit audit events.
- `plan.md`'s `audit_log` table stays the record of **security-relevant account actions** (login, delete, …). This plan adds a separate **analytics** layer (visits, events, devices). Both are written only by the Worker.

## Privacy and legal (decide before building)

IP addresses, device details and viewing history are **personal data** (GDPR/UK GDPR, ePrivacy, CCPA and similar). Collecting them for analytics generally needs a lawful basis, a privacy notice and, in the EU/UK, **prior consent** for non-essential tracking. This is not legal advice; check what applies to you. The plan is built so that the strict option is the default and you can relax it deliberately.

| Decision | Default in this plan | Why |
|---|---|---|
| Consent | A small banner on first visit: **Allow analytics** / **No thanks**. Choice stored as `vp:analyticsConsent` via `storage.js`, changeable from a "Privacy" link in the footer. Nothing is sent before a choice. | Required in the EU/UK for non-essential tracking; harmless elsewhere. |
| Without consent | No visitor id, no events. Optionally one **anonymous counter ping** per page load (`/t/ping`, no id, no IP stored, only date + country + device class) so total-visit counts stay roughly right. | Lets the report show "visits without consent" honestly instead of guessing. |
| Do Not Track / Global Privacy Control | If `navigator.globalPrivacyControl` or `doNotTrack === '1'`, treat as "No thanks" and don't show the banner. | GPC is legally binding in some US states. |
| Raw IP | Stored in `visits.ip` **for 30 days**, then cleared by the cron. Kept forever only as a **truncated** form (IPv4 /24, IPv6 /48) plus derived geo/ASN. | Useful for abuse investigation and "who visited"; limits the risk of holding raw IPs long-term. Change the number in one place (`IP_RETENTION_DAYS`). |
| Identifying visitors | A random **visitor id** (UUID) in localStorage (`vp:visitorId`). **No fingerprinting** (canvas, fonts, audio, etc.). Signed-in users are linked to their visitor ids. | Fingerprinting defeats user choice and is explicitly targeted by regulators. Clearing site data = new visitor, which is acceptable. |
| Retention | Raw events and visits: 180 days (same as `plan.md`'s audit log). Daily aggregates: kept indefinitely (they contain no personal data). | Bounded storage and exposure. |
| Access | Report and raw data only for admins (`ADMIN_EMAILS` from `plan.md`). Admin views of a specific visitor are themselves logged in `audit_log` (`admin_viewed_visitor`). | Who looked at whom is itself auditable. |
| User rights | "Delete my analytics data" in the Privacy panel → `DELETE /t/me` (by visitor id, or all linked ids for a signed-in user). Signed-in account deletion (`DELETE /me` in `plan.md`) also removes analytics rows. | Right to erasure. |
| Notice | New `privacy.html` (static, relative links) describing what is collected, why, retention, and how to delete. Linked from the banner and footer. | Transparency requirement. |

## What is captured

### Per visit (one row per browser tab session; a new visit after 30 min of inactivity)

| Field | Source |
|---|---|
| visitor id, user id (if signed in) | Client (`vp:visitorId`), session token |
| started / last seen / ended, **active seconds** (tab visible and not idle) | Client heartbeats, server clock |
| entry view (`library` or `#video=<id>`), referrer, UTM params | Client (`document.referrer`, `location`) |
| **IP**, truncated IP | `CF-Connecting-IP` header (server) |
| country, region, city, postal code, lat/long (city-level), time zone, continent | `request.cf` (server) |
| ASN and ISP/organisation, Cloudflare colo | `request.cf.asn`, `request.cf.asOrganization`, `request.cf.colo` |
| user agent; browser + version, OS + version, device type (desktop/mobile/tablet), device model | `User-Agent` + UA Client Hints (`navigator.userAgentData.getHighEntropyValues` on the client, sent in the payload), parsed server-side by a small built-in parser (no npm dependency) |
| screen and viewport size, device pixel ratio, colour scheme, language(s), browser time zone, touch support, connection type (`navigator.connection.effectiveType` where available) | Client |
| app theme, whether the app is installed/standalone | Client |
| bot flag | Server: UA patterns (bots, headless) + client `navigator.webdriver`. Bots are stored but excluded from the report by default. |

### Events (many per visit)

| Event | Detail captured |
|---|---|
| `view` | Which view: library, player, upload dialog, add-URL dialog, history |
| `search`, `filter`, `sort` | Search query length and whether it matched (not the text, by default), filter/sort value |
| `video_open` | video id, title snapshot, source (`bundled`/`upload`/`online`/`cloud`), provider for embeds |
| `watch` (heartbeat) | session id, **played seconds since last beat**, position, duration, playback rate, muted, fullscreen/PiP, quality |
| `video_close` | total played seconds, max position reached, completed (≥ 90%) |
| `upload_local` | size, MIME type, duration, success/failure reason (title stored only if consented; file names can be personal) |
| `upload_cloud` | as above + Cloudinary public id, upload time, chunked or not, cancelled/failed |
| `url_added` | provider or "direct", host only (not the full URL query) |
| `video_renamed`, `video_deleted` | video id, source |
| `error` | player/media errors, failed uploads (message + code), JS errors (`window.onerror`, rate-limited) |
| `consent` | granted/denied/changed (always logged when granted, so the record exists) |

Embeds (YouTube, Vimeo, …) hide playback time inside the iframe, so for them only `video_open`/`video_close` and **time the player was open** are recorded, clearly labelled as "open time", not "watch time". Using the YouTube IFrame API for real watch time is an optional later phase.

## D1 schema additions (`worker/migrations/0002_analytics.sql`)

```sql
CREATE TABLE visitors (
  id              TEXT PRIMARY KEY,          -- client UUID (vp:visitorId)
  user_id         TEXT REFERENCES users(id), -- set when a signed-in user is seen on this visitor id
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  visit_count     INTEGER NOT NULL DEFAULT 0,
  first_country   TEXT,
  first_referrer  TEXT,
  is_bot          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX visitors_user ON visitors (user_id);
CREATE INDEX visitors_last_seen ON visitors (last_seen_at);

CREATE TABLE visits (
  id              TEXT PRIMARY KEY,          -- client UUID per visit
  visitor_id      TEXT NOT NULL REFERENCES visitors(id),
  user_id         TEXT REFERENCES users(id),
  started_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  active_seconds  REAL NOT NULL DEFAULT 0,
  entry_view      TEXT,
  referrer_host   TEXT,
  utm_json        TEXT,
  ip              TEXT,                      -- raw; cleared after IP_RETENTION_DAYS
  ip_prefix       TEXT,                      -- /24 or /48
  country TEXT, region TEXT, city TEXT, postal TEXT, timezone TEXT,
  latitude REAL, longitude REAL,             -- city-level from request.cf
  asn INTEGER, as_org TEXT, colo TEXT,
  user_agent      TEXT,
  browser TEXT, browser_version TEXT, os TEXT, os_version TEXT,
  device_type     TEXT CHECK (device_type IN ('desktop','mobile','tablet','tv','bot','unknown')),
  device_model    TEXT,
  screen TEXT, viewport TEXT, dpr REAL, languages TEXT, color_scheme TEXT,
  touch INTEGER, connection TEXT, standalone INTEGER,
  is_bot          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX visits_visitor ON visits (visitor_id, started_at DESC);
CREATE INDEX visits_started ON visits (started_at);
CREATE INDEX visits_user ON visits (user_id, started_at DESC);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id    TEXT NOT NULL REFERENCES visits(id),
  visitor_id  TEXT NOT NULL,
  user_id     TEXT,
  at          INTEGER NOT NULL,              -- server time
  client_at   INTEGER,                       -- client time (for ordering within a batch)
  type        TEXT NOT NULL,                 -- see Events table above
  video_ref   TEXT,
  value       REAL,                          -- e.g. played seconds, bytes
  detail_json TEXT                           -- validated, size-capped (2 KB)
);
CREATE INDEX events_visit ON events (visit_id, at);
CREATE INDEX events_type_at ON events (type, at);
CREATE INDEX events_video ON events (video_ref, at);

CREATE TABLE anon_pings (                     -- no-consent counter, no ids, no IP
  day TEXT NOT NULL, country TEXT, device_type TEXT, count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, country, device_type)
);

CREATE TABLE daily_stats (                    -- rolled up nightly by the cron; never purged
  day TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL DEFAULT '', value REAL NOT NULL,
  PRIMARY KEY (day, metric, dim)
);
```

Changes to `plan.md`'s tables: `watch_sessions` and `watch_progress` get a nullable `visitor_id` and `user_id` becomes nullable, so **guest** watch time is recorded with the same heartbeat logic (60 s, server-side delta caps). `watch_sessions.visit_id` links a viewing to the visit.

## Worker API additions

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /t/visit` `{visitorId, visitId, entryView, referrer, utm, client:{screen, viewport, dpr, languages, tz, uaData, touch, connection, standalone, webdriver}}` | none (Bearer optional) | Upsert visitor, create visit with IP + `request.cf` + parsed UA. Returns `{ok}`. |
| `POST /t/events` `{visitId, events:[{type, at, videoRef, value, detail}]}` | none (Bearer optional) | Batch insert (max 50 per call). Also updates `visits.last_seen_at` / `active_seconds`. |
| `POST /t/ping` `{device}` | none | No-consent counter (increments `anon_pings`). |
| `DELETE /t/me` `{visitorId}` | none, or Bearer for all linked ids | Erase this visitor's analytics rows. |
| `GET /admin/report/summary?from=&to=` | admin | Headline numbers (below) |
| `GET /admin/report/timeseries?metric=&from=&to=&bucket=day\|hour` | admin | Trend charts |
| `GET /admin/report/breakdown?dim=country\|city\|device_type\|browser\|os\|referrer\|asn&from=&to=` | admin | Tables |
| `GET /admin/report/videos?from=&to=&sort=watch\|plays\|completion` | admin | Top videos |
| `GET /admin/report/uploads?from=&to=` | admin | Upload log |
| `GET /admin/visitors?cursor=&q=` | admin | Visitor list (search by visitor id, user email, IP, city) |
| `GET /admin/visitors/:id` | admin | Visitor detail + visits + full event timeline (logged as `admin_viewed_visitor`) |
| `GET /admin/export.csv?table=visits\|events\|videos&from=&to=` | admin | CSV export (streamed) |

Anti-abuse for the open `/t/*` endpoints: CORS allow-list (`ALLOWED_ORIGINS`), strict schema validation and size caps, a per-IP rate limit (Workers Rate Limiting binding, e.g. 60 requests/min), a per-visit cap on events and on `watch` delta (server clamps to elapsed time × 2 + 5 s, as in `plan.md`). Data from these endpoints is **client-reported and spoofable**; the report labels it as analytics, not proof.

## Client changes

- **`js/analytics.js`** (new; the only module that talks to `/t/*`):
  - `initAnalytics({ apiBase, getSessionToken })`: reads consent; if allowed, creates/reads `vp:visitorId`, starts a visit (new visit id after 30 min idle, stored in `sessionStorage`), sends `/t/visit`.
  - `track(type, data)`: queues events; flushes every 15 s, at 20 events, and on `visibilitychange: hidden` / `pagehide` using `fetch(..., { keepalive: true })`. Failed batches are kept in a small capped localStorage queue (`vp:analyticsQueue`, via `storage.js`) and resent.
  - Active-time tracking: counts seconds while the tab is visible and there was input or playback in the last 60 s; sent with each flush.
  - Must stay free of imports from `player.js`, `library.js`, `upload.js`, `online.js`. Other modules never import it; **`app.js` wires it** through callbacks, matching the existing architecture.
- **`js/storage.js`**: `vp:visitorId`, `vp:analyticsConsent`, `vp:analyticsQueue` helpers.
- **`js/player.js`**: new optional callback `onPlaybackEvent({ type, record, playedDelta, position, duration, rate, muted, fullscreen, pip })` for open/heartbeat/close/error. Played-seconds accounting as in `plan.md` Phase 5 (`timeupdate` deltas ≤ 1.5 s × rate, ignoring seeks). Shares one implementation with `plan.md`'s watch heartbeat rather than duplicating it.
- **`js/upload.js`, `js/online.js`**: report outcomes through a new `onEvent` callback (success and failure, sizes, durations, cancel), in addition to the existing `onAdded`.
- **`js/library.js`**: report rename/delete/search/filter/sort through its existing `onChange` callback (extended with an event argument).
- **`js/app.js`**: create analytics, pass the callbacks above, track `view` on hash routing and dialog opens, show the consent banner.
- **`index.html` / CSS**: consent banner, footer Privacy link and Privacy panel (current choice, change it, delete my data). New colour tokens in `base.css`.
- **`privacy.html`**: the notice.
- **`admin.html`** + **`js/admin.js`** + **`css/admin.css`**: the report (below). Static page, relative paths, reuses `base.css` tokens and `auth.js`; shows "Not authorised" unless the signed-in user is an admin. Not linked from the public UI.

## The visitor report (`admin.html`)

Date-range picker (today / 7 days / 30 days / custom), "include bots" toggle, timezone shown. Sections:

1. **Headline**: total visits, **unique visitors**, new vs returning, signed-in users, no-consent visits (from `anon_pings`), average and median visit duration (active time), bounce rate (visits with no event besides `view`), total **watch time** (hours), video plays, completion rate, uploads (count and total size; cloud vs local), URLs added.
2. **Trends**: visits, unique visitors and watch time per day (or per hour for ≤ 2 days); peak hours heat map (weekday × hour, in the admin's time zone).
3. **Videos**: top videos by watch time, plays, unique viewers, average watch time per play, completion %, drop-off (position histogram for the selected video). Embeds show open time separately.
4. **Uploads**: table of all uploads in range: when, visitor/user, destination, title (if consented), size, duration, result, upload time.
5. **Audience**: countries map + table, regions/cities, languages, referrers and UTM campaigns, ASN/ISP.
6. **Technology**: device type, OS, browser (with versions), screen sizes, connection type, installed-app share.
7. **Visitors list**: one row per visitor: first/last seen, visits, total active time, watch time, uploads, last location, last device, linked user. Search by visitor id, user email, IP or city.
8. **Visitor detail**: all visits (IP while retained, location, device per visit) and a chronological timeline of every event (opened X → watched 3 m 12 s → uploaded Y …).
9. **Export**: CSV for the current range (visits, events, video stats); "Print / Save as PDF" using a print stylesheet.

Performance: summary, trends and breakdowns read `daily_stats` for complete days and query raw tables only for today, so the report stays within D1's free read budget. The nightly cron computes: visits, unique visitors, new visitors, active seconds, watch seconds, plays, completions, uploads (count/bytes), and per-dimension counts (country, device type, browser, OS, referrer host) and per-video stats.

## Cron (extends `plan.md`'s Cron Trigger)

Nightly (UTC):
1. Roll up yesterday into `daily_stats` (idempotent: delete and re-insert that day).
2. Clear `visits.ip` older than `IP_RETENTION_DAYS` (30).
3. Delete `events`, `visits`, `watch_sessions` older than 180 days, and `visitors` with no remaining visits and no user.
4. Close stale visits (no heartbeat for 30 min) by fixing `last_seen_at`.

## Phases

### Phase A: Decisions and notice
- Confirm the Privacy table choices (consent model, IP retention, which details to store), write `privacy.html`, update the Guest mode promise in `plan.md` and `business.md`.

### Phase B: Worker ingestion (needs `plan.md` Phases 0 and 2 skeleton; not sign-in)
- Migration `0002_analytics.sql`, UA parser, `/t/visit`, `/t/events`, `/t/ping`, `/t/me`, rate limit, validation, cron steps 2–4.

### Phase C: Client tracking
- `analytics.js`, consent banner and Privacy panel, `view`/search/filter events, upload/URL/rename/delete events, player `onPlaybackEvent` with played-seconds accounting and guest heartbeats.

### Phase D: Report
- Cron rollup into `daily_stats`, `/admin/report/*`, `/admin/visitors*`, CSV export, `admin.html` with the nine sections.

### Phase E: Signed-in linkage (after `plan.md` Phase 4)
- Link visitor ids to users on sign-in, show user email/name in the report, include analytics in `DELETE /me`.

### Phase F (optional): Embed watch time
- YouTube IFrame API (and Vimeo Player API) to measure real watch time for embeds.

## Free-plan budget (check current Cloudflare numbers)

- **Worker requests (100k/day)**: per visit ≈ 1 `/t/visit` + 1 batch every 15 s while active (≈ 4/min) + playback heartbeats (1/min). Roughly **15k–20k active visitor-minutes per day** fit. Increase the flush interval to 30–60 s if needed.
- **D1 writes (100k rows/day)**: each event is a row, plus visit/visitor updates per batch. Watch heartbeats dominate; budget ≈ 3 rows per watched minute.
- **D1 storage (5 GB)**: an event row is ~200–400 bytes; 180-day retention keeps this well below the limit for a personal site.

## Testing (manual)

1. **Consent**: first visit shows the banner and sends nothing (Network panel) until a choice. "No thanks" sends only `/t/ping`. GPC enabled → no banner, no tracking. Changing to "Allow" starts tracking without reload.
2. **Visit capture**: allow, load the site, check the `visits` row: IP, city, ASN, browser/OS/device, screen, languages, referrer. Repeat on a phone and a tablet (or DevTools device mode + UA override).
3. **Visit boundaries**: idle 31 min → next action starts a new visit; two tabs → two visits, one visitor.
4. **Watch time**: play a direct video for 3 min with a seek and a pause → `watched_seconds` ≈ 180, not inflated by the seek. Embed: only open time recorded and labelled.
5. **Uploads**: local and cloud upload, cancel, failure → matching events with sizes and results.
6. **Offline**: go offline, generate events, come back → queued batch is delivered once.
7. **Abuse**: burst `/t/events` from curl → rate-limited; oversized payload → 400; fake delta → clamped.
8. **Report**: numbers on `admin.html` match direct D1 queries for a test day; non-admin gets "Not authorised"; viewing a visitor creates an `admin_viewed_visitor` audit row; CSV opens in a spreadsheet.
9. **Retention**: run the cron locally with a shifted clock → IPs cleared after 30 days, rows deleted after 180, `daily_stats` kept.
10. **Erasure**: "Delete my analytics data" → all rows for that visitor id are gone; the next event starts a new visitor only if consent is still given.

## Open questions

1. Who are your visitors (which countries)? This decides how strict consent must be. If EU/UK visitors are expected, consent-first (the default here) is needed.
2. Raw IP retention: 30 days, longer, or never (truncated only)?
3. Should search text, video titles of uploads and full referrer URLs be stored, or only the safe summaries in this plan?
4. Is guest tracking wanted at all, or only for signed-in users (simpler legally, but no anonymous visitor counts beyond pings)?
5. Should the report be emailed (weekly summary) as well? That needs an email provider (e.g. via a Worker) and is out of scope here.
