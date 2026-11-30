# Plan: Cloudinary storage for uploads and Cloudinary-hosted default videos

## Goal

1. **Cloud uploads.** When the user uploads a file from their device, Reelio can store the video on Cloudinary instead of putting the whole file in IndexedDB. The library keeps a small record that points at the Cloudinary URL.
2. **Cloudinary default videos.** The videos everyone sees on first visit (today `data/library.json`) can be hosted on Cloudinary, either by listing them in `library.json` or by tagging them in the Cloudinary console.

Scope: **client only, no server.** It uses the existing unsigned-preset `js/cloudinary.js` (Phase 1 of `plan.md`, already done). This plan is the "no backend" version. It is designed so that `plan.md` (Cloudflare Worker, signed uploads, accounts) can replace the upload and delete steps later without changing the record shape or the player.

## What already works and what is missing

| Piece | State today |
|---|---|
| `js/cloudinary.js` | Done: `uploadToCloudinary` (progress, chunking above 20 MB, retries, abort, 100 MB limit), `thumbnailUrl(publicId)`, `canDeleteFromCloud(cloud)`, `deleteByToken`. Not imported anywhere. |
| `js/config.js` | `cloudName` (`jdef8ixr`) and `uploadPreset` (`reelio_unsigned`, Unsigned, created 2026-11-30) are set. `CLOUD_ENABLED` is still `false`, so `isCloudConfigured()` is false until Phase 2 wires the upload UI. |
| Player | Already plays any record with `url` set and no `embed`/`blob` (`player.js:openVideo`). A Cloudinary `secure_url` is a plain MP4/WebM URL, so **no player changes are needed**. |
| Seeder | `seedLibrary()` already accepts a direct file URL in `library.json`. A Cloudinary URL with a `thumbnail` already works as a default video today. What's missing is a shortcut (`publicId` instead of two full URLs) and tag-based defaults. |
| Upload UI | `upload.js` only saves to IndexedDB. There is no destination choice, progress bar or cancel. |
| Library | Knows the sources `bundled`, `upload` and `online`. Delete removes only the IndexedDB row. |

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Record shape | New `source: 'cloud'`. `url` = Cloudinary `secure_url`, `blob: null`, `thumbnail` = `thumbnailUrl(publicId)` (string), `duration`/`size` from the Cloudinary response. Add one optional field: `cloud: { publicId, deleteToken, deleteTokenExpires }`. | Fits the existing single record shape. The player's data dispatch already handles it (`url` → `<video>`). `canDeleteFromCloud` already expects `record.cloud`. No IndexedDB index or version change is needed: `source` is already indexed and extra fields are free. |
| Destination choice | A segmented control in the upload dialog: **Cloud** / **This browser**. Shown only when `isCloudConfigured()`. Remembered in settings as `uploadTarget` through `storage.js`. Default: Cloud when configured. | Users keep the private, offline option. With cloud off, the dialog looks exactly as it does today. |
| Files over 100 MB | Not sent to the cloud. The item shows "Too large for cloud (max 100 MB)" with a **Save in this browser instead** button. | Cloudinary free plan limit (`CLOUDINARY.maxBytes`). |
| Local probe | Before a cloud upload, still run `probeMedia` on an object URL to check the file plays and get a duration if Cloudinary doesn't return one. The thumbnail comes from Cloudinary (`thumbnailUrl`), not the canvas. | Catches broken files before spending upload time and quota. The Cloudinary thumbnail is a small string, so no Blob is stored. |
| Progress and cancel | Each upload list item gets a progress bar (`onProgress` fraction) and a **Cancel** button backed by an `AbortController`. Files are uploaded one at a time, as today. | `uploadToCloudinary` already supports both. One at a time keeps chunked uploads within rate limits. |
| Upload failure | Show the error from `CloudUploadError` and offer **Retry** and **Save in this browser instead**. Nothing is written to IndexedDB until the upload succeeds. | No half-finished records in the library. |
| Delete | Library delete for a `cloud` record: if `canDeleteFromCloud(video.cloud)`, call `deleteByToken` first and then remove the row. After the token expires (~10 min), the confirm dialog says: "The file stays in your Cloudinary account. Delete it from the Media Library (folder `reelio`) if you no longer need it." and the row is removed locally. | Unsigned uploads cannot be deleted later without the API secret. Being honest about it is better than a silent leak. `plan.md` Phase 3 fixes this with a server-side `destroy`. |
| Cross-device | Cloud uploads appear only in the browser that uploaded them (the record lives in that browser's IndexedDB). To share one with everyone, promote it to a default video (below). | Without accounts there is no per-user library on the server. That is `plan.md`'s job. |
| Defaults in `library.json` | New optional entry field `cloudinary: "<publicId>"`. When present and `url` is missing, the seeder builds `url` and `thumbnail` from it. Id convention: `cloudinary-<publicId>` with `/` replaced by `-` (for example `cloudinary-reelio-intro`). | One short field instead of two long URLs. Same once-per-browser seeding rules as today (`vp:seededIds`), so user deletions stick. |
| Defaults by tag | Optional `CLOUDINARY.defaultTag` (for example `reelio-default`) in `config.js`. On load the seeder also fetches `https://res.cloudinary.com/<cloud>/video/list/<tag>.json` and seeds each resource as `cloudinary-<publicId>`. Title comes from the resource's `context.custom.caption` (set in the Media Library), falling back to the file name. | Lets you add a default video from the Cloudinary console (upload, then add the tag) without a commit. Needs "Resource list" enabled under Settings → Security; this list is public by design, so tag only videos meant to be public. |
| Promote an upload to a default | A **Copy as default entry** card action on `cloud` records. It copies a ready-to-paste `library.json` object (`id`, `title`, `cloudinary`, `duration`) to the clipboard. Optionally the user also adds the tag in the console. | Fastest path from "I uploaded it" to "everyone sees it" without a server. |
| Badge and filter | Label `cloud` as **Cloud** in `SOURCE_LABEL` and add `<option value="cloud">Cloud</option>` to `#filter-source`. Add `.badge-cloud` using a new color token in `base.css`. Cloudinary-hosted *defaults* keep `source: 'bundled'` and the Bundled badge, as other seeded videos do. | Consistent with CLAUDE.md: `source` drives badges and filtering, the player ignores it. |

## Changes by file

- **`js/config.js`**: set `uploadPreset`, add `defaultTag: ''` (empty = off), and leave `CLOUD_ENABLED` as the master switch. Add `isCloudListEnabled()` (cloud name and tag set; no preset needed, since listing doesn't upload).
- **`js/cloudinary.js`**:
  - `deliveryUrl(publicId, format = 'mp4')`: builds `https://res.cloudinary.com/<cloud>/video/upload/<publicId>.<format>` (for `library.json` entries that give only a `publicId`).
  - `listByTag(tag)`: fetches the list JSON, returns `[{ publicId, format, duration?, caption?, createdAt }]`. Returns `[]` on any error (404 means the list is disabled or the tag is empty) and logs a warning. Never throws, like `probeMedia`.
  - No other changes. It must stay free of imports from `player.js`, `library.js` and `upload.js`.
- **`js/storage.js`**: add `uploadTarget: 'cloud'` to `DEFAULT_SETTINGS`.
- **`index.html`**: in `#upload-dialog`, a radio group "Save to: Cloud / This browser" (hidden by default; `upload.js` un-hides it when configured), plus a short note: "Cloud: up to 100 MB, plays on this device from Cloudinary. This browser: stays private and offline." Add the Cloud option to `#filter-source`.
- **`js/upload.js`**:
  - Split `processFile` into shared checks (`guessMime`, `canPlay`, probe) and two savers: `saveLocal(file, probe)` (today's code: size warning, quota check, `persist`, Blob record) and `saveCloud(file, probe, { onProgress, signal })` (upload, then build the `cloud` record and `addVideo`).
  - The 500 MB warning and `hasRoomFor` apply only to local saves.
  - The list item gets a `<progress>`, a Cancel button and, on failure, Retry / Save in this browser buttons. All user strings still go through `escapeHtml`.
  - Status text on success: `Uploaded to cloud · <size>`.
- **`js/library.js`**: `SOURCE_LABEL.cloud`; cloud-aware delete (described above); the **Copy as default entry** action (`navigator.clipboard.writeText`, toast on success, a `promptDialog` showing the JSON as a fallback when clipboard access is denied).
- **`js/app.js`**:
  - `seedLibrary()`: for entries with `cloudinary` and no `url`, use `deliveryUrl()` and `thumbnailUrl()`. A given `thumbnail` still wins.
  - After the `library.json` pass, if `isCloudListEnabled()`, merge `listByTag()` results as extra entries (ids `cloudinary-<publicId>`, skipping any id already in `library.json`). Run them through the same insert loop so `vp:seededIds` and the "oldest first" `addedAt` ordering apply. Tag results are sorted by `createdAt`.
  - The list fetch must not block startup: seed `library.json` first and render, then run the tag pass and call `refreshLibrary()` if anything was added.
- **`css/base.css` / `css/components.css`**: `--badge-cloud` token (dark and light), `.badge-cloud`, upload progress bar and the destination toggle.
- **`README.md`**: document the `cloudinary` field and id convention for `library.json`, tag-based defaults, and the Cloud upload option with its limits. Add `cloudinary.js` and `config.js` to the project structure.
- **`CLAUDE.md`**: the `cloud` source and the `cloud` field in the record shape, the seeder's new field and the tag pass, and update the `cloudinary.js` bullet (now wired into the UI).

## Phases

### Phase 0: Cloudinary setup (you, in the console)
1. **Upload preset** (Settings → Upload → Upload presets → Add): Signing mode **Unsigned**; Asset folder `reelio`; resource type Video; allowed formats `mp4,webm,mov,m4v,ogv`; max file size 100 MB; **Return delete token** on; "Use filename" on, "Unique filename" on. Put its name in `config.js` → `uploadPreset`.
2. **Thumbnail**: optionally create the named transformation `reelio_thumb` (`so_1,w_480,c_fill`) and switch `thumbnailTransformation` to `t_reelio_thumb` (see the comment in `config.js`).
3. **Tag defaults (optional)**: Settings → Security → uncheck "Resource list" under *Restricted media types*. Upload the default videos to `reelio/defaults`, give each the tag `reelio-default` and a Caption (used as the title). Set `defaultTag` in `config.js`.
4. Set `CLOUD_ENABLED = true` only after Phases 1–2 are merged.

### Phase 1: Defaults from Cloudinary (smallest, no upload UI)
- `deliveryUrl`, `listByTag`, `isCloudListEnabled`, `defaultTag`.
- Seeder support for the `cloudinary` field and the tag pass.
- README and CLAUDE.md seeding sections.
- Can ship with `CLOUD_ENABLED = false`: the defaults don't need the upload preset.

### Phase 2: Cloud uploads
- Settings key, dialog toggle, `saveCloud`, progress, cancel, retry and fallback to local.
- `cloud` source: badge, filter option, token.

### Phase 3: Delete and promote
- Cloud-aware delete with the token window and the honest message after it.
- **Copy as default entry** action.

### Phase 4: Docs
- README (upload option, defaults, limits) and CLAUDE.md (record shape, module bullets).

## Security and cost

- **The unsigned preset name is public** (it ships in `config.js`), so anyone who reads the source can upload to the account through that preset. Limit the damage with the preset settings above (video only, 100 MB, fixed folder). Watch usage in the Cloudinary dashboard, and rename the preset if it is abused. The real fix is signed uploads through the Worker in `plan.md` Phases 2–4. This plan keeps the record shape compatible with that.
- **Never put the API secret in the repo.** `deploy.yml` publishes the repo root, and `.gitignore` already covers `.env*`.
- **Resource list** exposes every resource carrying the tag, so tag only public videos.
- **Free plan budget**: storage and monthly bandwidth/transformation credits are shared by uploads, defaults and thumbnails. Each play streams from Cloudinary, so popular default videos cost bandwidth. Check the current numbers on Cloudinary's pricing page before tagging many defaults.
- Cloudinary sends CORS headers, so `probeMedia` with `crossOrigin` and canvas thumbnails also work for these URLs if they're ever needed.

## Testing (manual, in the browser)

Serve with `npx serve .`. For a fresh state, clear site data, or IndexedDB plus the `vp:seededIds` key.

1. **Cloud off** (`CLOUD_ENABLED = false`, no tag): the upload dialog and the library look and behave exactly as today. The Network panel shows no Cloudinary requests.
2. **Defaults via `library.json`**: add an entry with only `id`, `title` and `cloudinary`. After a fresh load it appears with a Bundled badge and a Cloudinary thumbnail, plays, seeks (Cloudinary supports Range requests) and resumes. Deleting it and reloading does not bring it back.
3. **Defaults via tag**: tag a video in the console and reload. It appears after the first render without delaying startup. Remove "Resource list" access again: the app still loads, with one console warning.
4. **Cloud upload**: upload a small file (single request) and a 30–60 MB file (chunked). The progress bar moves; the card shows a Cloud badge, Cloudinary thumbnail and duration. In IndexedDB the record has `blob: null`, a `url` and a `cloud` field. The storage meter barely changes.
5. **Cancel and failure**: cancel mid-upload, then go offline mid-upload. No record is created; Retry and Save in this browser both work.
6. **Over 100 MB**: refused for the cloud and offered locally.
7. **Delete**: within 10 minutes the asset disappears from the Media Library. After 10 minutes the dialog shows the manual-delete message and only the local row goes.
8. **Copy as default entry**: paste the copied JSON into `library.json`, clear seeding state, reload: the video appears as a default.
9. **Both themes**: check the badge, progress bar and toggle in dark and light.

## Open questions

1. Should a cloud upload also **keep a local copy** (Blob) for offline play, or is the URL enough? (The plan assumes the URL is enough.)
2. Are tag-based defaults wanted, or is editing `library.json` enough? (Tags need "Resource list" made public.)
3. Should Cloudinary-hosted defaults get their own badge (for example "Featured") instead of Bundled?
4. Is it acceptable that, until `plan.md`'s Worker exists, cloud files can't be deleted from the app after 10 minutes?
