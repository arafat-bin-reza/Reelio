# Reelio: Business Overview and Improvement Plan

**Prepared:** 17 November 2026
**Based on:** the Reelio repository as of commit `e83d747` (source code, `README.md`, `data/library.json`, deployment workflow).
**Scope:** Part A describes the product and business as they exist today. Part B recommends improvements, ranked by value and effort.

There are no revenue, user or traffic figures in this document because the product doesn't collect or record any.

> **Update, 30 November 2026.** Part A describes the zero-backend product. The code now also ships optional features, each switched on by the operator in `js/config.js` (see `summarize_plan.md`): cloud uploads to Cloudinary; an optional Cloudflare Worker + D1 backend with Google sign-in, a synced library and watch history; and consent-based visitor analytics with an admin report. **When the Worker is enabled, Reelio has accounts and stores personal data** (account profile, watch and upload history, and, only for visitors who allow analytics, IP addresses, location, device details and activity). Retention: raw IP addresses 30 days, raw analytics, watch sessions and the audit log 180 days, anonymous daily totals indefinitely. Users can withdraw consent, delete their analytics data, and delete their account (which also removes their Cloudinary files); the details are in `privacy.html`. Running costs stay within the Cloudflare and Cloudinary free plans at small scale, but the "operator holds no user data" statement below no longer holds once the backend is enabled.

---

## Part A: The business today

### 1. Summary

Reelio is a video library and player that runs entirely in the browser. A visitor opens one web page and can add videos in three ways: upload files from their device, paste a link to a video file, or paste a link from one of six video platforms. Everything plays from one tidy library.

The defining business fact is that **Reelio has no backend**. Every video, setting and watch position is stored in the visitor's own browser. The operator hosts only static files on GitHub Pages, which is free. Each push to `main` deploys automatically. So the operator pays nothing to run it, holds no user data, and has no servers to maintain.

Reelio is currently a **free, open-source (MIT) product with no revenue, no accounts and no analytics**. Its value today is as a working showcase and a reusable foundation.

### 2. What the product does

| Area | Capability |
|---|---|
| **Library** | Thumbnail grid with title, duration and source badge (Bundled / Uploaded / Online or the platform name). Search, filter by source, and sort by date, title or length. Rename and delete. |
| **Upload** | File picker or drag-and-drop, several files at once. Accepts MP4, WebM, Ogg, MOV and M4V. Files are stored in the browser (IndexedDB) and never leave the device. The app warns above 500 MB, checks free space before saving, and asks the browser to keep storage persistent. |
| **Online videos** | Direct file links play in Reelio's own player. Links from **YouTube, Vimeo, TikTok, Facebook, Instagram and Google Drive** play in the platform's embedded player. TikTok and Instagram get a portrait (9:16) stage. Share short-links (`vm.tiktok.com`, `fb.watch`) are rejected with a clear message. |
| **Starter catalogue** | The operator lists videos in `data/library.json`, and they appear in every new visitor's library on the first visit. The catalogue currently holds 4 YouTube music videos. |
| **Player** | Custom controls with a buffered-progress bar, volume, playback speed, picture-in-picture, fullscreen and keyboard shortcuts. It resumes where you left off for uploaded videos and direct-link videos. |
| **Experience** | Light/dark theme, storage-usage meter, `#video=<id>` deep links, and global shortcuts (`/` search, `U` upload, `A` add URL). |

### 3. How it is built and delivered

- **Technology:** plain HTML, CSS and JavaScript modules. There are no frameworks, packages or build step. That is about 1,750 lines of JavaScript across 10 modules.
- **Hosting:** GitHub Pages. A GitHub Actions workflow publishes the repository on every push to `main`.
- **Licence:** MIT. Anyone may use, modify, rebrand and resell it.
- **Maintenance pattern:** 11 commits since 1 November 2026. Most are "Updated the playlist", so in practice the operator's main recurring activity is curating the starter catalogue.

### 4. Where data lives

| Content | Stored in | Visible to |
|---|---|---|
| Uploaded video files and thumbnails | Visitor's browser (IndexedDB) | That visitor, on that browser and device only |
| Online links, titles, watch positions | Visitor's browser (IndexedDB) | That visitor only |
| Settings (volume, speed, theme, last video) | Visitor's browser (localStorage) | That visitor only |
| Starter catalogue | Public repository | Everyone |

**Business consequence:** the operator has no storage or bandwidth bills for user content and no data-protection liability. The operator also has no channel to its users: no accounts, no email and no usage data.

### 5. Value proposition

**For viewers**
- **Private by design.** Personal footage is never uploaded anywhere.
- **No friction.** No sign-up, install or app store. A link is enough.
- **One shelf for scattered video.** Local files, direct links and six social/video platforms sit side by side.
- **A better player than the browser default.** Resume, speed, PiP and keyboard control.

**For the operator**
- **About zero running cost** at any number of users.
- **About zero operations.** There is nothing to scale, patch, back up or monitor.
- **No data liability.**
- **Trivial publishing.** Edit `data/library.json`, push, and the site updates.
- **Easy to white-label.** Change the name, the colour tokens in `css/base.css` and the starter catalogue.

### 6. Target audiences

1. **Individuals** who want a private place to collect their own clips and favourite online videos.
2. **Educators and trainers** who want to send learners a link that opens a curated, pre-loaded set of lessons in a distraction-free player.
3. **Small teams** that need a lightweight onboarding or demo "video shelf" without IT infrastructure.
4. **Social-media creators and marketers** who want to gather TikTok, Instagram, Facebook and YouTube pieces in one place for review. The newly added portrait support suits this group.
5. **Developers and agencies** looking for an MIT-licensed, framework-free player to fork or embed.
6. **Privacy-sensitive users** (journalists, clinicians, field staff) reviewing footage locally.

### 7. Business model

| Dimension | Current state |
|---|---|
| Price | Free |
| Revenue | None |
| Users | Unknown (no analytics, no accounts) |
| Customer data held | None |
| Running cost | About zero (free static hosting) |
| Development cost | Maintainer time |
| Distribution | Public GitHub Pages URL plus a forkable repository |

### 8. Competitive position

| Alternative | Reelio's advantage | Reelio's disadvantage |
|---|---|---|
| Desktop players (VLC, QuickTime) | No install. Mixes local files and online links in one library. | Limited by browser storage and codecs. |
| Cloud video (YouTube, Vimeo, Drive, Dropbox) | Nothing uploaded, no account. Aggregates across platforms. | No sync across devices and no private sharing. |
| Self-hosted servers (Plex, Jellyfin) | No server to run. | No transcoding, multi-user support or large-library capacity. |
| Bookmarks or a playlist doc | Playable library with thumbnails, search and resume. | Same: links are still per-browser. |

**Niche:** the private, zero-infrastructure video shelf that unifies local files and multi-platform links.

### 9. Constraints and risks

| Risk | Impact | Severity |
|---|---|---|
| **Data loss.** Clearing site data, switching browsers or Safari's storage eviction removes the whole library. There is no export or backup. | Users lose uploads and curated lists with no warning or recovery. | **High** |
| **No cross-device access.** The library lives in one browser on one device. | Limits the "my library" promise. | High |
| **No usage insight.** | The operator can't tell whether anyone uses the product or which features matter. | High (for any growth decision) |
| **Third-party embed dependence.** Six platforms control whether their embeds keep working. Private, region-locked or age-restricted content fails. | Silent breakage of links already saved. | Medium |
| **Starter-catalogue positioning.** The default content is 4 YouTube music videos. | First impression reads as a music playlist, not a private library or training tool. Embedding is permitted, but the catalogue depends on those uploads staying public. | Medium |
| **Catalogue updates don't reach returning visitors.** Each entry is added once per browser. Editing an existing entry changes nothing for people who already have it. | Fixes to titles or links only reach new visitors. | Medium |
| **Codec limits.** WebM doesn't play in Safari, and there is no transcoding. | Some uploads won't play for some users. | Low–Medium |
| **Shared links are not real sharing.** `#video=<id>` only works if the recipient already has that video, which in practice means bundled items only. | Users may expect sharing that doesn't exist. | Low–Medium |
| **Out-of-date documentation.** Parts of `README.md` predate the four newest platforms. | Confuses forkers and stakeholders. | Low |

---

## Part B: Recommended improvements

The recommendations are grouped by goal and tagged with **impact** and **effort**. Every item in tiers 1–2 keeps the zero-backend, zero-cost model intact.

### Tier 1: Protect users and learn from them (do first)

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 1 | **Export / import library** to a file. Links and metadata always; uploaded files optionally, as a zip. | Removes the biggest risk (data loss). Also gives a manual way to move a library between devices and to share a curated list. | High | Medium |
| 2 | **Privacy-respecting, cookieless analytics** (for example Plausible, GoatCounter or Cloudflare Web Analytics) counting page views and key events such as upload, add-URL and play by provider. Disclose this in a short privacy note. | Without numbers, no later decision can be justified. A cookieless tool preserves the privacy promise. | High | Low |
| 3 | **Data-safety messaging**: a one-time notice that videos live only in this browser, a reminder to export, and a visible warning when persistent storage was not granted. | Sets correct expectations and reduces surprise losses. | Medium | Low |
| 4 | **Refresh the documentation**: bring `README.md` up to date with all six platforms. | Accurate docs are the product's storefront for forkers. | Low | Low |

### Tier 2: Make the product stickier (no backend)

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 5 | **Installable app (PWA)**: web app manifest, icons and an offline shell via a service worker. | Home-screen presence and offline viewing of uploaded videos. This plays directly to the private-library strength. | High | Medium |
| 6 | **Playlists, tags and favourites.** | Turns a flat list into an organised library. Essential for the educator and creator audiences. | High | Medium |
| 7 | **Subtitles (WebVTT/SRT) for uploaded videos.** | Accessibility, language learning and training compliance. | Medium | Medium |
| 8 | **"Continue watching" row and watched/progress indicators** on cards. | Surfaces the existing resume feature, which is currently invisible until a video is opened. | Medium | Low |
| 9 | **Shareable curated collections**: encode a list of online links in a URL or a downloadable file that another visitor can import in one click. | Gives real sharing for online content without a server, and creates a word-of-mouth growth loop. | High | Medium |
| 10 | **Better link previews**: Open Graph / Twitter meta tags and a preview image. | Every shared Reelio link currently unfurls as plain text in chat and social apps. | Medium | Low |
| 11 | **Accessibility review**: keyboard focus order in dialogs, screen-reader labels on the player, colour-contrast check in both themes. | Required for education and public-sector use, and broadens the audience. | Medium | Low–Medium |

### Tier 3: Strengthen the operator's workflow

| # | Improvement | Why | Impact | Effort |
|---|---|---|---|---|
| 12 | **Catalogue versioning**: let a catalogue entry carry a version so updated titles, links or thumbnails propagate to existing visitors, while deletions by users are still respected. | Today the operator's main activity (curating the catalogue) only reaches new visitors. | Medium | Low–Medium |
| 13 | **Catalogue validation in CI**: a GitHub Action that checks `data/library.json` for valid JSON, unique ids, supported URLs and stray whitespace (one current title, `"Majboor "`, has a trailing space). | Prevents a broken push from blanking the starter library for everyone. | Medium | Low |
| 14 | **Re-position the starter catalogue** around the chosen audience: for example a short product tour, a sample upload, and one example per supported platform. | The first visit should demonstrate the product's range, not one genre of content. | Medium | Low |
| 15 | **Broken-embed detection**: flag saved embeds that no longer load and offer to remove or replace them. | Reduces silent breakage from third-party platforms. | Low–Medium | Medium |

### Tier 4: Optional monetisation (only once Tier 1 analytics show demand)

| Option | Description | Fits audience | Keeps privacy promise? |
|---|---|---|---|
| **Organisation catalogues (SaaS)** | Hosted, branded instances with a managed starter catalogue and simple admin UI for schools or teams. Playback stays client-side. | Educators, small teams | Yes |
| **Opt-in sync** | Paid sync across devices, or free "bring your own storage" (Google Drive, Dropbox, OneDrive). Local-only remains the default. | Individuals, creators | Yes, if opt-in and clearly disclosed |
| **White-label licensing and support** | Paid customisation, themes, integration into training portals or intranets. | Agencies, companies | Yes |
| **Sponsorship / donations** | GitHub Sponsors, Open Collective. | Developer community | Yes |

Advertising is **not** recommended. It conflicts with the privacy positioning, which is the product's main differentiator.

### Suggested roadmap

| Phase | Timeframe | Items | Success signal |
|---|---|---|---|
| **1. Foundation** | Weeks 1–3 | 1, 2, 3, 4, 13 | Analytics live. Export used. No reports of lost libraries. |
| **2. Retention** | Weeks 4–8 | 5, 6, 8, 10, 14 | Share of returning visitors rises. PWA installs observed. |
| **3. Growth** | Weeks 9–14 | 7, 9, 11, 12, 15 | Collections shared and imported. Traffic from shared links appears. |
| **4. Decide on monetisation** | After ~3 months of data | Tier 4 | Pick one model only if adoption justifies it. |

---

## Key facts at a glance

- **Product:** private, browser-based video library and player
- **Sources supported:** device uploads, direct video links, YouTube, Vimeo, TikTok, Facebook, Instagram, Google Drive
- **Stage:** working and deployed, MIT open source
- **Infrastructure / running cost:** static hosting only, about zero
- **User data held by operator:** none
- **Revenue / users:** none recorded
- **Biggest risk:** user libraries can be lost, with no export or backup
- **Highest-value next steps:** export/import, privacy-friendly analytics, installable app, playlists
