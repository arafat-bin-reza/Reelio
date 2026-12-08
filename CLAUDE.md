# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Reelio is a static, dependency-free video library and player: plain HTML, CSS and browser-native ES modules. There is no build step, no package.json, no linter and no test suite. By default everything the user adds is stored client-side (IndexedDB + localStorage); GitHub Pages serves the files as-is. Optional extras are switched on by public values in `js/config.js`: cloud uploads to Cloudinary (unsigned preset, no server), and an optional Cloudflare Worker + D1 backend in `worker/` (Google sign-in, signed uploads, library sync, watch history, audit log, visitor analytics (on by default, opt-out), admin report). With `API_BASE = ''` the site must behave exactly like the local-only app and make no Worker calls. `summarize_plan.md` is the merged implementation plan (it settles conflicts between `plan.md`, `cloudinary_plan.md` and `Audit_plan.md`). `business.md` is a prose business overview and improvement roadmap, not a spec; the code is the source of truth. `README.md` is user-facing documentation of the `data/library.json` entry format, supported URL shapes and the keyboard-shortcut table; update it when changing any of those. `Guide.md` is the operator guide to reading the analytics (admin report, SQL via `wrangler d1 execute`, Cloudflare dashboard); it repeats what is collected and the retention periods, so update it alongside `privacy.html`.

## Running locally

ES modules and `fetch()` require an HTTP origin, so never open `index.html` directly from disk. Use a server that supports HTTP Range requests (needed for seeking):

```bash
npx serve .
# or
python -m http.server 8080
```

The one automated check is the catalogue validator, which `deploy.yml` runs before publishing (a failure blocks the Pages deploy) and `validate.yml` runs on pull requests and other branches. It reuses the URL rules in `worker/src/providers.js`; errors fail, warnings (e.g. a published id that no longer matches its YouTube link) do not:

```bash
node .github/scripts/validate-library.mjs [path/to/library.json]
```

Otherwise verification is manual in a browser. Check the DevTools console for errors, and use Application → IndexedDB (`videoPlayerDB` / `videos` store) and Local Storage (`vp:*` keys) to inspect state. To reset the app to a fresh-install state, clear site data; note that bundled-video seeding is tracked separately in the `vp:seededIds` localStorage key (see below).

### Worker (`worker/`)

The only place with tooling (`npx wrangler`, no npm packages). Local run, with secrets in the gitignored `worker/.dev.vars` (`SESSION_SECRET` ≥ 32 chars, `CLOUDINARY_API_SECRET`):

```bash
cd worker
npx wrangler d1 migrations apply reelio --local
npx wrangler dev --test-scheduled      # http://localhost:8787; set API_BASE to it
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=15+0+*+*+*"   # run the nightly job
```

There are no automated tests in the repo; verify routes with curl against `wrangler dev` (mint a session token with the test `SESSION_SECRET` and insert a `users` row via `npx wrangler d1 execute reelio --local --command ...`, since Google sign-in can't run locally without a real client id). D1 binds JS numbers as REAL, so `CAST(... AS INTEGER)` any arithmetic used as a grouping key. Schema changes go in a new numbered file in `worker/migrations/` (never edit an applied one). `worker/src/providers.js` duplicates the URL regexes of `PROVIDERS` in `js/online.js`; keep them in sync when adding a provider. See `worker/README.md` for routes and setup.

## Deployment

Pushing to `main` triggers `.github/workflows/deploy.yml`, which uploads the repo root to GitHub Pages; `.github/workflows/deploy-worker.yml` applies D1 migrations and deploys the Worker when `worker/` changes (skipped without the `CLOUDFLARE_API_TOKEN` repo secret). All paths in HTML/JS/CSS must stay relative (`./...`) because the site is served from a sub-path (`/Reelio/`). `.nojekyll` must remain so Pages does not run Jekyll.

## Architecture

### Single video record shape

Every module works against one record shape, stored in the single IndexedDB object store `videos` (keyPath `id`, indexes on `addedAt` and `source`):

```js
{ id, title, source: 'bundled'|'upload'|'online'|'cloud', url, embed: {provider, videoId, href?}|null,
  blob: File|null, mimeType, size, duration, thumbnail: string|Blob|null, addedAt, lastPosition,
  positionAt?,                                   // ms when lastPosition was saved (server resume merge, Continue watching order)
  completedAt?,                                  // ms when last watched to the end (or past 90 %); shows "Watched"
  cloud?: { publicId, deleteToken, deleteTokenExpires, signed },   // source 'cloud' only
  synced? }                                      // true = mirrored from the signed-in user's server library
```

A `cloud` record is a Cloudinary upload: `url` is the `secure_url`, `blob` is null, `thumbnail` is a Cloudinary URL. `signed` uploads (through the Worker) are deleted server-side; unsigned ones only via `deleteByToken` within ~10 min. `synced` records are removed from IndexedDB on sign-out; guest records are never synced. These are plain fields, so no `DB_VERSION` bump was needed.

`embed.provider` is a key of the `PROVIDERS` table in `online.js` (`youtube`, `vimeo`, `tiktok`, `facebook`, `instagram`, `gdrive`); `href` is set only for Facebook, whose plugin embeds by page URL rather than id. To add a provider, add one entry to that table (label, id regex, iframe URL builder, optional thumbnail builder, `portrait: true` for 9:16 content); nothing else needs to change. Embeds get no custom controls, no resume position and no duration. The `source` field drives badges/filtering in the library; the player ignores it and instead dispatches on the data: `embed` set → `<iframe>`, else `blob` set → object URL into `<video>`, else `url` into `<video>`. If you add a new source kind, keep that dispatch in `player.js:openVideo` consistent. `thumbnail` may be a URL string (bundled/online) or a Blob captured from a canvas (uploads, CORS-friendly direct links); `library.js` owns the object URLs for Blob thumbnails and revokes them on refresh.

### Module responsibilities and data flow

- `js/app.js` is the only entry point (`index.html` loads it as a module). It opens the DB, seeds bundled videos, then calls each module's `init*()` with the DOM elements it needs plus callbacks. Modules do not query the DOM for each other's elements; wiring happens here. It also owns theme, the storage meter, global keyboard shortcuts (`/`, `U`, `A`) and `#video=<id>` hash routing.
- `js/db.js` is the only module that talks to IndexedDB. All ops go through a single `run(mode, op)` transaction helper. `updateVideo(id, patch)` is a read-merge-put. `DB_VERSION` is 1 and `onupgradeneeded` only creates the store if missing, so a schema change (new index, store) needs a version bump plus an upgrade branch that handles existing users' data.
- `js/storage.js` is the only module that talks to localStorage (keys prefixed `vp:`): player settings (incl. `uploadTarget`), last video id, the set of seeded ids, the session, the analytics opt-out flag, the visitor id and the API offline queue.
- `js/library.js` holds in-memory library state (`state.videos`, query/source/sort), renders the grid with `innerHTML` templates (all user strings go through `escapeHtml`), and uses event delegation on the grid for play/rename/delete. `refreshLibrary()` re-reads the DB and must be called after any DB write made elsewhere; `getVideoById` reads this cache, not the DB. It also renders card progress bars and the "Continue watching" row (hidden while a search or filter is active) using the same resume rule as the player (more than 5 s in and more than 5 s from the end). app.js's `onLibraryChange` (the library's `onChange`) refreshes the storage meter and the "This browser" data-safety notice, whose dismissals are stored per notice id in `vp:notices`.
- `js/player.js` is a singleton (`current` record, module-level `els`). It persists `lastPosition` (throttled to every 5 s, never for embeds) and a newly discovered `duration` back to the DB while playing, resumes only when the saved position is more than 5 s from either end, and reports close via `onClose` (only after the final position write lands, so the library's refresh sees it), which app.js uses to clear the hash and refresh the library. Both `player.js` and `media.js` special-case `duration === Infinity` (MediaRecorder WebM) by seeking to a huge time and waiting for `durationchange`. Player keyboard shortcuts (space/K, J/L/arrows, M, F, P, Home/End) are handled in `player.js:onKeydown`, separate from app.js's global ones; they are ignored while focus is in a form field and are disabled entirely for embeds. It also counts only actually played seconds (`timeupdate` deltas ≤ 1.5 s × rate; seeks and paused time excluded) and emits `onPlaybackEvent` `open`/`heartbeat` (every 60 s and on pause, end, close, page hidden)/`close`/`play`/`pause`/`error`; embeds report only open/close (open time), never watch time.
- `js/upload.js` and `js/online.js` each build a record and insert it with `addVideo`, then call `onAdded` (= `onRecordAdded` in app.js, which tracks the event, POSTs online links to the Worker and marks them `synced` when signed in, then calls `refreshLibrary`). Both use `js/media.js`'s `probeMedia()` (a hidden `<video>` + canvas; always resolves, never rejects) to obtain duration/thumbnail. For direct online links it is tried with `crossOrigin` first and retried without on error, so a thumbnail only exists when the host sends CORS headers. `parseVideoUrl` also returns `kind: 'unsupported'` for share short-links (`vm.tiktok.com`, `fb.watch`) that a static site cannot resolve. `online.js` exports `parseVideoUrl`/`makeEmbed`/`embedUrl`/`embedThumbnail`/`providerLabel`/`isPortraitEmbed`, which `player.js`, `library.js` and `app.js` import, so `online.js` must stay free of imports from those modules to avoid a cycle.
- `js/cloudinary.js` is the only module that talks to Cloudinary: `uploadToCloudinary` (XHR for progress, chunked above `chunkBytes`, retries on network/5xx/429, abortable; unsigned preset, or `signed` params from the Worker's `/uploads/sign`), `thumbnailUrl`/`deliveryUrl`, `listByTag` (client-side resource list for `CLOUDINARY.defaultTag`; never rejects), `seedIdFor`, and `deleteByToken` (~10 min window). `upload.js` never chooses the transport: app.js injects `cloud: { mode, upload }`, where `mode()` is `'signed'` (Worker configured + signed in), `'unsigned'` (preset set and not signed in, with or without the Worker: anonymous uploads), `'signin'` (Worker configured, signed out, no preset: cloud needs sign-in) or `null`. `js/config.js` holds only public config. Never commit the Cloudinary API secret or session secret: `deploy.yml` publishes the repo root.
- `js/api.js` is the only module that sends requests to the Worker (`request` → `data` or `ApiError`; `send` = keepalive fire-and-forget with an offline queue in `storage.js`; `download` for CSV). It clears the session on 401. `js/auth.js` wraps Google Identity Services and stores `{token, user}` via `storage.js`.
- `js/analytics.js` owns the analytics state (on by default with no consent banner; `vp:analyticsConsent` = `'denied'` only after the visitor turns it off in Privacy settings; GPC/DNT are not honoured, by the owner's choice), the visitor id (`vp:visitorId`, created on first load while tracking), the visit id (sessionStorage, new after 30 min idle), active time and the event queue (`/t/events`). When turned off it sends only the anonymous `/t/ping`. Watch time has exactly one path: player `onPlaybackEvent` → app.js → `watchHeartbeat()` → `/watch/heartbeat` (signed in, or guest with analytics on); analytics events record only `video_open`/`video_close`. Other modules never import `analytics.js`; they expose callbacks (`onEvent`, `onPlaybackEvent`, `remote` hooks) that app.js forwards. Never log search text, full referrer URLs or anything secret in event details.
- `js/history.js` is the signed-in History dialog; `admin.html` + `js/admin.js` + `css/admin.css` is the admin visitor report (the Worker enforces `ADMIN_EMAILS` on every `/admin/*` route; the page only hides UI). `privacy.html` is the privacy notice: update it (and `Guide.md`) whenever what is collected or how long it is kept changes.
- `js/ui.js` provides toasts and promise-based `confirmDialog`/`promptDialog` built on `<dialog>`; `js/util.js` is pure helpers.

### Bundled video seeding

`data/library.json` is the file that changes most often (git history is mostly "Updated the playlist"). It is an array fetched on every load by `seedLibrary()` in `app.js`. Each entry is inserted once per browser: ids are recorded in `vp:seededIds` even if they already existed, so user deletions of bundled videos stick and re-adding requires a new `id`. Changing an entry's `url`/`title` for an id that was already seeded will NOT update existing users' libraries; to test a seed change locally, clear both IndexedDB and the `vp:seededIds` key.

Entry fields the seeder reads: `id`, and `url` or `cloudinary` (a Cloudinary public id; url and thumbnail are derived from it, `format` optional; ids follow `cloudinary-<publicId with / → ->`) (entries missing them are skipped); `title` (falls back to `id`), `thumbnail`, `duration` (seconds), `mimeType` (dropped for embeds) optional. Any other keys (the current entries carry `source: "Online"` and `videoId`) are ignored: the record's `source` is always `'bundled'`, `embed` is derived from `url` via `parseVideoUrl`/`makeEmbed`, and `thumbnail` falls back to `embedThumbnail(embed)` only when the entry gives none. `url` may be a direct file (absolute or relative) or a link to any `PROVIDERS` entry; embed links play in the iframe while keeping the `bundled` badge. Existing ids follow `youtube-<videoId>`; keep that convention and never reuse an id for a different video. JSON order is preserved as "oldest first" by faking `addedAt`. When `CLOUDINARY.defaultTag` is set, `seedFromCloudinaryTag()` runs after the first render and seeds tagged Cloudinary videos through the same `seedEntries()` path (same `vp:seededIds` rules; `library.json` ids win).

### Styling

CSS is split by concern (`base.css` tokens + reset, `layout.css`, `components.css`, `player.css`) and loaded in that order; `admin.html` loads `admin.css` instead of `player.css`. Theming is done entirely through CSS custom properties on `:root` with a `[data-theme="light"]` override; `app.js` toggles `document.documentElement.dataset.theme`. Add new colors as tokens in `base.css` rather than hard-coding.
