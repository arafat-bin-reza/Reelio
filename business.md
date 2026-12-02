# Reelio: Business Overview and Improvement Plan

**Prepared:** 2 December 2026 (replaces the 17 November 2026 edition)
**Based on:** the Reelio repository on branch `feature/cloud-backend-analytics` (commit `3adcf64` plus uncommitted work): source code, `js/config.js`, `worker/`, `privacy.html`, `README.md`, `data/library.json` and the GitHub workflows.
**Scope:** Part A describes the product and business as they exist today. Part B tracks what the previous plan delivered and recommends what to do next.

There are no revenue, user or traffic figures in this document. The product can now measure usage, but the measuring backend is not deployed yet, so no figures exist.

---

## Part A: The business today

### 1. Summary

Reelio is a video library and player that runs in the browser. A visitor opens one web page and can add videos in four ways: keep a file in their own browser, upload a file to the cloud, paste a link to a video file, or paste a link from one of six video platforms. Everything plays from one library.

Reelio has grown from a purely static app into a **static app with optional, operator-controlled cloud services**. The operator turns each service on in `js/config.js`:

| Tier | What it adds | Needs | Running cost |
|---|---|---|---|
| **Local only** (the base) | Library, player, uploads stored in the visitor's browser, online links | GitHub Pages | Free |
| **Cloud uploads** | Videos up to 100 MB uploaded to the operator's Cloudinary account, playable from any device that has the link | Cloudinary account (free plan) | Free at small scale |
| **Accounts and sync** | Google sign-in, the same library and resume positions on every device, watch and upload History, permanent cloud deletes, an audit log | Cloudflare Worker + D1 database, Google OAuth client | Free at small scale |
| **Analytics** | Visitor analytics (on by default, opt-out) and an admin-only visitor report (`admin.html`) | The same Worker | Free at small scale |

Reelio is still a **free, open-source (MIT) product with no revenue**. It is no longer "zero-backend by definition". With the Worker on, it has accounts and holds personal data, and the operator becomes responsible for that data.

### 2. Deployment status

| | Status |
|---|---|
| Live site (`main`, GitHub Pages) | Local-only product as of 17 November: six platforms, no cloud, no accounts, no analytics. |
| This branch | All four tiers built. Not merged. |
| `js/config.js` on this branch | **Cloud uploads on**, including **anonymous uploads** through a public *unsigned* Cloudinary preset (`reelio_unsigned`). **Worker off** (`API_BASE = ''`), so there is no sign-in, no sync and no analytics. |

**Anonymous uploads are a deliberate product choice.** Any visitor can upload a video (up to 100 MB) to the cloud without an account, and this stays true after the Worker is turned on: signed-in users get signed uploads with a quota and permanent delete, and signed-out visitors keep using the unsigned preset. An anonymous upload has no quota and no server record. The uploader can delete it from the app only for about 10 minutes, and after that only the operator can remove it in the Cloudinary console. The upload dialog tells uploaders this. To require sign-in later, the operator sets `uploadPreset: ''` and deletes the preset.

### 3. What the product does

| Area | Capability |
|---|---|
| **Library** | Thumbnail grid with title, duration and source badge (Bundled / Uploaded / Cloud / Online or the platform name). Search, filter by source, and sort by date, title or length. Rename and delete. A **Continue watching** row, progress bars on cards and a "Watched" marker (set at 90 % or at the end). |
| **Upload: this browser** | File picker or drag-and-drop, several files at once (MP4, WebM, Ogg, MOV, M4V). Stored in IndexedDB and never leaves the device. The app checks free space and asks the browser to keep storage persistent. A dismissible **data-safety notice** explains that these videos live only in this browser, with a stronger warning and a "Keep my videos" button when storage is not persistent. |
| **Upload: cloud** | Up to 100 MB per file to Cloudinary, with progress, cancel, retry and chunking for large files. Signed in: the Worker signs each upload, enforces size and a **daily quota (20 uploads per user)**, verifies completion, and deletes the file from Cloudinary when the user deletes it. Not signed in: **anonymous upload** through the unsigned preset, with no account needed and delete possible only within about 10 minutes (see section 2). |
| **Online videos** | Direct file links play in Reelio's own player. Links from **YouTube, Vimeo, TikTok, Facebook, Instagram and Google Drive** play in the platform's embedded player, with a portrait stage for TikTok and Instagram. Share short-links (`vm.tiktok.com`, `fb.watch`) are rejected with a clear message. |
| **Starter catalogue** | The operator lists videos in `data/library.json`, and they appear in every new visitor's library. The catalogue still holds 4 YouTube music videos. Alternatively, videos tagged in Cloudinary can be published to every visitor without a commit (`CLOUDINARY.defaultTag`, currently off). |
| **Player** | Custom controls, buffered progress, volume, speed, picture-in-picture, fullscreen and keyboard shortcuts. Resumes uploaded, cloud and direct-link videos. With an account, the resume position follows the user across devices. Embeds get no resume or watch-time tracking. |
| **Accounts** (Worker on) | Google sign-in. Synced library, a History view of what was watched and uploaded, and one-click account deletion that also removes the user's Cloudinary files. Signed-in libraries are removed from the browser on sign-out. |
| **Analytics** (Worker on) | **On by default for every visitor, with no consent banner** (an owner decision, 2 December 2026). Visitors can turn analytics off in Privacy settings, after which only an anonymous daily count is sent. Do Not Track and Global Privacy Control are not honoured. Recorded: visits, IP address, device, approximate location, feature events and watch time. Search text, full referrers and secrets are never recorded. Admins see a visitor report with CSV export. |
| **Experience** | Light/dark theme, storage meter, `#video=<id>` deep links, global shortcuts (`/` search, `U` upload, `A` add URL), and a privacy notice (`privacy.html`). |

### 4. How it is built and delivered

- **Front end:** plain HTML, CSS and JavaScript modules. No frameworks, packages or build step. About 4,300 lines of JavaScript across 17 modules, up from about 1,750 lines in 10 modules.
- **Backend (optional):** a Cloudflare Worker with a D1 (SQLite) database, about 2,000 lines, with no npm packages. A nightly job rolls up statistics, shortens stored IP addresses and enforces retention limits.
- **Hosting:** GitHub Pages for the site, Cloudflare for the Worker, Cloudinary for cloud video.
- **Delivery:** each push to `main` publishes the site. A **catalogue validator** checks `data/library.json` first (valid JSON, unique ids, supported URLs, no stray spaces), and a broken file blocks the deploy. The same check runs on pull requests. A separate workflow migrates the database and deploys the Worker when `worker/` changes and Cloudflare credentials are configured.
- **Licence:** MIT.
- **Maintenance pattern:** 13 commits since 1 November 2026. Most early ones are "Updated the playlist". The 30 November commit added the whole cloud, account and analytics layer.

### 5. Where data lives

| Content | Stored in | Visible to | Kept for |
|---|---|---|---|
| Videos saved to "This browser", settings, local watch positions | Visitor's browser (IndexedDB, localStorage) | That visitor, on that browser only | Until the visitor clears it |
| Cloud video files | Operator's Cloudinary account | Anyone with the file URL | Until deleted |
| Account profile, synced library, resume positions | Worker database | That user (and the operator) | Until the user deletes them or the account |
| Watch sessions and audit log | Worker database | That user (own records), admins | 180 days |
| Analytics visits and events (all visitors unless they opt out) | Worker database | Admins | 180 days. Raw IP addresses are shortened after 30 days |
| Anonymous daily totals | Worker database | Admins | Indefinitely |
| Starter catalogue | Public repository | Everyone | — |

**Business consequence:** in local-only mode the operator still holds nothing. With cloud uploads on, the operator **hosts user-supplied video** and is responsible for storage, bandwidth and what gets uploaded. With the Worker on, the operator is a **data controller** for account and analytics data. The privacy notice, opt-out and deletion tools are in place, but the operator now has obligations to meet, such as answering requests and keeping `privacy.html` accurate.

### 6. Value proposition

**For viewers**
- **Private by default.** "This browser" storage still never uploads anything. Cloud upload and sign-in are explicit choices.
- **No friction.** No install and no required sign-up. A link is enough.
- **One shelf for scattered video.** Local files, cloud files, direct links and six platforms side by side.
- **A library that follows you** (with an account). Same videos and resume positions on every device.
- **A better player than the browser default.** Resume, Continue watching, speed, PiP and keyboard control.

**For the operator**
- **Still about zero running cost** at small scale. Every service fits a free plan.
- **Choose your own footprint.** Each tier is opt-in, and local-only mode remains fully supported.
- **Usage insight, if wanted.** First-party analytics with an admin report, and no third-party tracker.
- **Safer publishing.** Catalogue changes are validated before they go live.
- **Easy to white-label.** Name, colour tokens in `css/base.css`, starter catalogue and config.

### 7. Target audiences

1. **Individuals** who want a private place for their own clips and favourite online videos, now optionally across devices.
2. **Educators and trainers** who want a curated, pre-loaded set of lessons in a distraction-free player. Cloud hosting means lessons no longer have to live on YouTube.
3. **Small teams** that need a lightweight onboarding or demo "video shelf" without IT infrastructure.
4. **Social-media creators and marketers** collecting TikTok, Instagram, Facebook and YouTube pieces for review.
5. **Developers and agencies** looking for an MIT-licensed, framework-free player, now with a reference serverless backend.
6. **Privacy-sensitive users** reviewing footage locally. Local-only mode serves them unchanged.

### 8. Business model

| Dimension | Current state |
|---|---|
| Price | Free |
| Revenue | None |
| Users | Unknown. Measured for all visitors since 2 December 2026 (opt-out analytics) |
| Customer data held | None on the live site. Analytics (IP, location, device, activity) for every visitor; account and history data once sign-in is on |
| Running cost | About zero (GitHub Pages, Cloudflare and Cloudinary free plans). Cloudinary storage and bandwidth are the first limit to be reached |
| Development cost | Maintainer time |
| Distribution | Public GitHub Pages URL plus a forkable repository |

### 9. Competitive position

| Alternative | Reelio's advantage | Reelio's disadvantage |
|---|---|---|
| Desktop players (VLC, QuickTime) | No install. Mixes local, cloud and online videos in one library. | Limited by browser storage and codecs. |
| Cloud video (YouTube, Vimeo, Drive, Dropbox) | Aggregates across platforms. Local-only option with no account. | Small cloud limit (100 MB per file, 20 per day). No sharing or permissions. |
| Self-hosted servers (Plex, Jellyfin) | No server to run. Free hosting. | No transcoding or large-library capacity. Multi-user support is just separate accounts. |
| Bookmarks or a playlist doc | Playable library with thumbnails, search, resume and, with an account, sync. | — |

**Niche:** the private-by-default, zero-infrastructure video shelf that unifies local files, small cloud uploads and multi-platform links, with optional sync.

### 10. Constraints and risks

| Risk | Impact | Severity |
|---|---|---|
| **Anonymous uploads (by design).** Anyone can upload to the operator's Cloudinary account with no account, quota or server record. The preset name is public, so it can also be scripted from outside the app. Uploaders lose the ability to delete after about 10 minutes. | Free-plan quota exhaustion, unexpected cost, and hosting of unlawful or abusive content under the operator's account, with no record of who uploaded what. | **High**. Accepted in exchange for zero-friction uploads. Mitigations are Tier 0 items 1, 3 and 4 |
| **Personal-data obligations.** With the Worker on, the operator holds account, history and analytics data, including IP-derived location. | Legal exposure if retention, opt-out or deletion stop working as `privacy.html` says. | Medium–High |
| **Tracking without consent.** Analytics (IP address, location, device, activity) run for every visitor with no banner, and Do Not Track / Global Privacy Control are ignored. Only an opt-out in Privacy settings stops it. | In the EU/UK (GDPR, ePrivacy) and some US states, non-essential tracking and storing a visitor id generally need prior consent or must honour opt-out signals. Possible complaints or fines if the site gets visitors from those regions. | **High** (accepted by the owner). Mitigation: restore the banner for EU/UK visitors only, or drop IP/location from default tracking |
| **Data loss for local videos.** "This browser" videos are still lost when site data is cleared or evicted, and there is still no export. The safety notice now warns users. | Lost uploads and curated lists for local-only users. | Medium (was High) |
| **Content moderation.** Signed-in users can upload arbitrary video (20 per day, 100 MB each). There are no reporting or review tools. | Takedown requests or terms-of-service action against the operator's Cloudinary account. | Medium |
| **Free-plan ceilings.** Cloudinary storage and bandwidth, plus D1 and Worker request limits. | Uploads or playback fail when limits are hit, with no paid plan in place. | Medium |
| **Third-party embed dependence.** Six platforms control whether embeds keep working. | Silent breakage of saved links. | Medium |
| **Starter-catalogue positioning.** Still 4 YouTube music videos. | First impression reads as a music playlist, not a private library or training tool. | Medium |
| **Catalogue updates don't reach returning visitors.** Each entry is added once per browser. | Fixes only reach new visitors. The validator now warns when an id no longer matches its link. | Medium |
| **Unmerged, undeployed work.** Three new services exist only on a branch and have only been tested locally. | Integration problems on first deploy (OAuth origins, CORS, secrets). | Medium |
| **Codec limits.** WebM doesn't play in Safari, and there is no transcoding for local files. | Some uploads won't play for some users. Cloud videos can be delivered in other formats. | Low–Medium |
| **Shared links are not real sharing.** `#video=<id>` only works if the recipient already has the video. | Users may expect sharing that doesn't exist. | Low–Medium |

---

## Part B: Progress and recommended improvements

### What the previous plan delivered

| # (Nov plan) | Item | Status |
|---|---|---|
| 2 | Privacy-respecting analytics | **Done.** First-party, via the Worker rather than a hosted tool. Since 2 December 2026 on by default (opt-out, no banner). |
| 3 | Data-safety messaging | **Done.** One-time notice plus a non-persistent-storage warning. |
| 4 | Refresh the documentation | **Done.** `README.md` covers all platforms, cloud, accounts and analytics. |
| 8 | Continue watching and progress indicators | **Done.** |
| 13 | Catalogue validation in CI | **Done.** Blocks the deploy. It also fixed the `"Majboor "` title. |
| Tier 4 | Opt-in sync | **Built** (free), as accounts with a synced library rather than bring-your-own storage. |
| 1, 5–7, 9–12, 14, 15 | Export/import, PWA, playlists, subtitles, collections, link previews, accessibility, catalogue versioning, catalogue re-positioning, broken-embed detection | Not started. |

### Tier 0: Launch the new layer safely (do first)

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 1 | **Harden the anonymous upload preset** in the Cloudinary console: allow video formats only, set the maximum file size to 100 MB, keep a fixed folder (`reelio`) so anonymous files are easy to review, and turn on Cloudinary's moderation add-on if the budget allows. | Anonymous uploads stay, so the preset settings are the only guard on them. | High | Low |
| 2 | **Deploy the Worker and run an end-to-end check** on the real origin: Google sign-in, signed upload and delete, sync across two devices, nightly job, admin report. | The services are unproven outside local development. | High | Low–Medium |
| 3 | **Set Cloudinary usage alerts** and record which free-plan limits apply. | The first cost or outage will come from Cloudinary, not hosting. | Medium | Low |
| 4 | **Basic abuse handling**: a contact or report address in `privacy.html`, and a regular review of the anonymous `reelio` folder in the Cloudinary Media Library. | Hosting anonymous user video brings takedown obligations, and those uploads leave no server record to search. | Medium | Low |
| 4b | **Worker-signed guest uploads** (later, if abuse or cost appears): signed-out uploads go through the Worker with a per-visitor/IP daily quota and a server record, and the uploader can delete from that browser at any time. This allows the public preset to be deleted while keeping anonymous uploads. | Keeps the no-account upload but closes the open preset. | Medium | Medium |

### Tier 1: Protect users and learn from them

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 5 | **Export / import library** to a file (links and metadata always, local files optionally as a zip). | Still the only protection for local-only users, who are the privacy-first core audience. | High | Medium |
| 6 | **Define 3–5 success metrics** in the admin report (weekly returning visitors, uploads by target, plays by provider, sign-in rate). | Analytics exist, so decisions can now use data. Decide what to watch before the data arrives. | High | Low |
| 7 | **Accessibility review** of dialogs, the player and both themes. | Required for education and public-sector use. More dialogs exist now. | Medium | Low–Medium |

### Tier 2: Make the product stickier

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 8 | **Playlists, tags and favourites** (synced when signed in). | Turns a flat list into an organised library. Essential for educators and creators. | High | Medium |
| 9 | **Shareable collections**: with an account, a public read-only link to a list of cloud and online videos. Without one, a URL or file with the links. | Real sharing, and a word-of-mouth growth loop. The backend now makes the public link possible. | High | Medium |
| 10 | **Installable app (PWA)** with an offline shell. | Home-screen presence and offline viewing of local videos. | High | Medium |
| 11 | **Subtitles (WebVTT/SRT)** for uploaded and cloud videos. | Accessibility, language learning and training compliance. | Medium | Medium |
| 12 | **Link previews** (Open Graph / Twitter meta tags and image). | Shared Reelio links still unfurl as plain text. | Medium | Low |

### Tier 3: Strengthen the operator's workflow

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 13 | **Re-position the starter catalogue** around the chosen audience, for example a product tour, a cloud sample and one example per platform. The Cloudinary tag feature allows this without commits. | The first visit should show the product's range. | Medium | Low |
| 14 | **Catalogue versioning** so updated entries reach existing visitors while user deletions are still respected. | Curation still only reaches new visitors. | Medium | Low–Medium |
| 15 | **Broken-embed detection.** | Reduces silent breakage from third-party platforms. | Low–Medium | Medium |
| 16 | **Automated Worker tests** (route smoke tests against `wrangler dev` in CI). | The backend handles personal data and deletes. It currently has only manual verification. | Medium | Medium |

### Tier 4: Optional monetisation (only once analytics show demand)

The account system and cloud storage now make paid tiers technically realistic.

| Option | Description | Fits audience | Keeps privacy promise? |
|---|---|---|---|
| **Paid storage tier** | Larger files, higher daily quota and more storage than the free limits, billed per user. Covers Cloudinary costs as usage grows. | Individuals, creators | Yes, if local-only stays free |
| **Organisation catalogues (SaaS)** | Hosted, branded instances with a managed catalogue, shared collections and the admin report. | Educators, small teams | Yes |
| **White-label licensing and support** | Customisation, themes, integration into training portals or intranets. | Agencies, companies | Yes |
| **Sponsorship / donations** | GitHub Sponsors, Open Collective. | Developer community | Yes |

Advertising is still **not** recommended. It conflicts with the privacy positioning and would need third-party tracking that the privacy positioning is meant to avoid.

### Suggested roadmap

| Phase | Timeframe | Items | Success signal |
|---|---|---|---|
| **0. Safe launch** | Week 1 | 1, 2, 3, 4 (4b only if needed) | Branch merged. Worker live. Preset hardened. Anonymous and signed-in uploads both work on the real site. |
| **1. Foundation** | Weeks 2–4 | 5, 6, 7 | Export used. First month of analytics collected. |
| **2. Retention** | Weeks 5–9 | 8, 10, 12, 13 | Returning visitors and sign-in rate rise. PWA installs observed. |
| **3. Growth** | Weeks 10–15 | 9, 11, 14, 15, 16 | Collections shared and opened. Traffic from shared links appears. |
| **4. Decide on monetisation** | After ~3 months of data | Tier 4 | Pick one model only if adoption justifies it, starting with the paid storage tier if Cloudinary usage nears free limits. |

---

## Key facts at a glance

- **Product:** private-by-default, browser-based video library and player with optional cloud storage, accounts and analytics
- **Sources supported:** browser-stored uploads, cloud uploads (Cloudinary, up to 100 MB, anonymous or signed in), direct video links, YouTube, Vimeo, TikTok, Facebook, Instagram, Google Drive
- **Stage:** local-only version live (MIT open source). Cloud, account and analytics layer built on a branch and not yet deployed
- **Infrastructure / running cost:** GitHub Pages + Cloudflare Worker/D1 + Cloudinary, all on free plans, about zero at small scale
- **User data held by operator:** none today. Analytics for every visitor (opt-out) since 2 December 2026; accounts and history once sign-in is on (retention 30/180 days, as listed in `privacy.html`)
- **Revenue / users:** none recorded yet. Measurement is ready to switch on
- **Biggest risk:** abuse and cost from anonymous cloud uploads (accepted by design). Next is the lack of export for local-only users
- **Highest-value next steps:** harden the anonymous upload preset, deploy and verify the Worker, export/import, playlists, shareable collections
