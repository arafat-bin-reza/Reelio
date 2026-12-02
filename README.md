# Reelio

Reelio is a lightweight video player built with HTML, CSS, and JavaScript. Upload videos from your device, save them to your library, or add online videos by link. Clean interface, no backend needed, and ready to deploy on GitHub Pages.

## Features

- **Library grid** with thumbnails, duration, source badges, search, filter and sort.
- **Custom player**: play/pause, seek with buffered indicator, volume, playback speed, picture‑in‑picture, fullscreen, keyboard shortcuts, and resume‑where‑you‑left‑off, with a **Continue watching** row, progress bars on cards and a "Watched" marker.
- **Upload from your device**: file picker or drag‑and‑drop. Choose **This browser** (the file is stored as a Blob in IndexedDB and never leaves your machine) or **Cloud** (the file is uploaded to Cloudinary, up to 100 MB, with progress, cancel and retry).
- **Optional accounts** (Google sign-in through a small Cloudflare Worker): the same library and resume positions on every device, permanent cloud deletes, and a History view of what you watched and uploaded.
- **Optional visitor analytics** (on by default, no consent banner; visitors can turn them off in *Privacy settings*) with an admin-only visitor report (`admin.html`).
- **Add online videos by URL**: direct MP4/WebM links play in the HTML5 player; YouTube, Vimeo, TikTok, Facebook, Instagram and Google Drive links play in an embedded player (public content only).
- **Bundled videos** listed in `data/library.json` appear on first visit. Entries can be local or hosted video files, or links to any of the embed providers above.
- Light / dark theme, storage usage meter, shareable `#video=<id>` links.

## How storage works

GitHub Pages only serves static files. By default everything you add is stored **in your browser**; cloud uploads go to Cloudinary, and accounts, history and analytics need the optional Worker (see [worker/README.md](worker/README.md)):

| Source   | What is stored                              | Where                 |
|----------|---------------------------------------------|-----------------------|
| Bundled  | URL + metadata from `data/library.json` (or a Cloudinary video) | IndexedDB |
| Online   | URL or provider video id + metadata          | IndexedDB (+ your account when signed in) |
| Uploaded | The video file itself (Blob) + thumbnail     | IndexedDB             |
| Cloud    | The video file on Cloudinary; a record pointing at it | Cloudinary + IndexedDB (+ your account when signed in) |
| Settings | Volume, mute, speed, theme, upload destination, last video | localStorage |

Videos saved to *This browser* are only available in the browser and device where you added them; clearing site data removes them. Cloud videos uploaded while signed in follow your account to any device. Without signing in, a cloud video can be deleted from Cloudinary from the app only within about 10 minutes of uploading; after that, delete it in the Cloudinary Media Library (folder `reelio`).

## Configuration

All settings are public values in `js/config.js` (never put secrets there: the repo root is published):

| Setting | Effect |
|---|---|
| `CLOUD_ENABLED`, `CLOUDINARY.cloudName`, `CLOUDINARY.uploadPreset` | Cloud uploads with an **unsigned** preset (no server). With the Worker on, the preset is used for anonymous (signed-out) uploads; leave it empty to require sign-in. |
| `CLOUDINARY.defaultTag` | Videos with this tag in Cloudinary become default videos for every visitor. |
| `API_BASE`, `GOOGLE_CLIENT_ID` | Turn on the Worker: sign-in, signed uploads, sync, history, analytics, visitor report. Signed-in uploads are signed by the Worker (quota, permanent delete); signed-out visitors still upload anonymously while `uploadPreset` is set. |

## Privacy

When the Worker is configured, analytics are on for every visitor by default (there is no consent banner): visits, device, approximate location, IP address and what is watched and uploaded are recorded for the admin report (raw IPs for 30 days, other raw data for 180 days). Visitors can turn analytics off (after which only an anonymous page-load counter is sent) or delete their data under *Privacy settings*; see [privacy.html](privacy.html).

## Project structure

```
index.html            # Single page: header, library grid, player and dialogs
admin.html            # Admin-only visitor report
privacy.html          # Privacy notice
css/                  # base (tokens/reset), layout, components, player, admin
js/
  app.js              # Entry point: wiring, seeding, theme, storage meter, hash routing, sync, privacy panel
  config.js           # Public configuration (Cloudinary, Worker URL, Google client id)
  db.js               # IndexedDB wrapper
  library.js          # Library state and grid rendering
  player.js           # Custom player controls, keyboard shortcuts, watch-time accounting
  upload.js           # File picker, drag-and-drop, validation, browser or cloud destination
  online.js           # URL parsing, embed providers (YouTube, Vimeo, TikTok, Facebook, Instagram, Google Drive), Add URL dialog
  cloudinary.js       # Cloudinary uploads, delivery/thumbnail URLs, tag listing
  api.js              # The only module that calls the Worker
  auth.js             # Google sign-in
  analytics.js        # Opt-out state, visitor/visit ids, events, watch heartbeats
  history.js          # History dialog (signed-in users)
  admin.js            # Visitor report page
  media.js            # Duration + thumbnail probe via a hidden <video>
  storage.js          # localStorage settings and client state
  ui.js               # Toasts, confirm and prompt dialogs
  util.js             # Formatting helpers
worker/               # Optional Cloudflare Worker + D1 backend (see worker/README.md)
data/library.json     # Bundled videos shown on first visit
assets/               # Icons, thumbnails, bundled sample clip
```

No build step and no dependencies in the site. ES modules are loaded directly by the browser. Only `worker/` uses a tool (`npx wrangler`).

## Run locally

Because the app uses ES modules and `fetch()`, open it through a local web server rather than double‑clicking `index.html`:

```bash
npx serve .
# or
python -m http.server 8080
```

Then open `http://localhost:3000` (or `:8080`). The server must support HTTP Range requests for seeking to work; both of the above do.

## Deploy to GitHub Pages

1. Push to the `main` branch.
2. **Option A – branch deploy:** in the repo go to *Settings → Pages → Build and deployment → Source: Deploy from a branch*, choose `main` and `/ (root)`, then save.
3. **Option B – GitHub Actions:** the included `.github/workflows/deploy.yml` deploys automatically on every push to `main`. In *Settings → Pages* set *Source* to *GitHub Actions*.
4. The site will be available at `https://<your-user>.github.io/Reelio/`.

All asset paths are relative, so the app works from a repository sub‑path. The `.nojekyll` file stops GitHub from running Jekyll on the folder.

## Adding your own bundled videos

Edit `data/library.json`. Each entry needs a unique `id`, a `title` and a `url` (or a `cloudinary` public id, see below), and optionally `thumbnail`, `duration` (seconds) and `mimeType`. The `url` can be:

- a direct video file, absolute (`https://example.com/clip.mp4`) or relative (`./assets/videos/clip.mp4`);
- a YouTube or Vimeo link (`https://www.youtube.com/watch?v=...`, `https://youtu.be/...`, `https://vimeo.com/...`). These play in the embedded player. YouTube thumbnails are fetched automatically; for Vimeo supply a `thumbnail` or the placeholder is shown.
- a TikTok (`https://www.tiktok.com/@user/video/<id>`), Facebook (`.../videos/<id>`, `watch/?v=<id>`, `reel/<id>`), Instagram (`/p/<code>/`, `/reel/<code>/`) or Google Drive (`/file/d/<id>/view`) link. These also play in the embedded player and only work for publicly shared content. Google Drive thumbnails are fetched automatically; for the others supply a `thumbnail` or the placeholder is shown. Short share links (`vm.tiktok.com`, `fb.watch`) are not supported; paste the full URL.

```json
[
  { "id": "intro", "title": "Welcome", "url": "./assets/videos/intro.mp4", "duration": 42 },
  { "id": "yt-tour", "title": "Product tour", "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
  { "id": "vimeo-talk", "title": "Keynote", "url": "https://vimeo.com/76979871", "thumbnail": "https://example.com/keynote.jpg" }
]
```

**Cloudinary-hosted defaults.** Instead of `url`, an entry can give the Cloudinary public id in `cloudinary`; the video URL and thumbnail are built from it (add `format` if the file is not MP4). Use the id convention `cloudinary-<publicId>` with `/` replaced by `-`. The **Copy as default** button on a cloud video's card copies a ready-made entry:

```json
{ "id": "cloudinary-reelio-intro", "title": "Intro", "cloudinary": "reelio/intro", "duration": 42 }
```

Alternatively, set `CLOUDINARY.defaultTag` in `js/config.js` (for example `reelio-default`), unrestrict *Resource list* under Cloudinary Settings → Security, and tag videos in the Media Library: they are added for every visitor without a commit. The title comes from the video's Caption, falling back to the file name. The resource list is public, so tag only videos meant to be public.

Check the file before pushing (the deploy runs the same check and refuses to publish a broken file):

```bash
node .github/scripts/validate-library.mjs
```

It fails on invalid JSON, duplicate or missing ids, unsupported URLs, titles with stray spaces and wrongly typed fields, and warns about softer problems such as an id that does not match its YouTube link.

Entries are added to a visitor's library once per browser, keyed by `id`. Changing an existing entry will not update libraries that already contain it; give it a new `id` instead. Keep files committed to the repo small; GitHub blocks files over 100 MB.

## Keyboard shortcuts

| Key                  | Action                 |
|----------------------|------------------------|
| `Space` / `K`        | Play / pause           |
| `←` / `→` (`J`/`L`)  | Seek 5 s               |
| `↑` / `↓`            | Volume                 |
| `M`                  | Mute                   |
| `F`                  | Fullscreen             |
| `P`                  | Picture‑in‑picture     |
| `Esc`                | Close player           |
| `/`                  | Focus search (library) |
| `U` / `A`            | Open Upload / Add URL  |

## Browser notes

- MP4 (H.264/AAC) plays everywhere; WebM plays in Chrome, Firefox and Edge.
- Thumbnails for online direct links require the host to send CORS headers; otherwise a placeholder is shown.
- Safari may evict stored data after a period of inactivity. The app asks for persistent storage on first upload where supported.

## License

MIT – see [LICENSE](LICENSE).
