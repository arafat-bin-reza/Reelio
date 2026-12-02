# Guide: checking Reelio analytics

This guide explains where Reelio's visitor analytics are stored and the three ways to read them:

1. **The visitor report** (`admin.html`): the normal way. Charts, tables and CSV export in the browser.
2. **SQL queries against the database** with `wrangler`. Works before Google sign-in is set up.
3. **The Cloudflare dashboard**: step by step, read the visitor data in the browser (D1 console) and check the Worker's health (requests, errors, logs). See [section 4](#4-cloudflare-dashboard-step-by-step).

---

## 1. How analytics are collected

Analytics only exist while the Worker is configured (`API_BASE` in `js/config.js`). The Worker is deployed at `https://reelio-api.mixtape-audit-collector.workers.dev`, and its data is in the Cloudflare D1 database `reelio`.

| Visitor's choice | What is recorded |
|---|---|
| **Default** (every visitor; there is no consent banner) | Visits, visitor id, approximate location (country/region/city from the IP), device, browser, OS, screen, language, referrer site, UTM campaign, active time, feature events (uploads, links added, renames, deletes, errors), videos opened/closed and seconds watched |
| **Turned analytics off** in Privacy settings | Only an anonymous daily count per country and device type (`anon_pings`). No id, no IP |
| **Signed in** (whether analytics are on or off) | Watch history and upload history for their own account, plus the account audit log |

Never recorded: search text, full referrer URLs, secrets.

**Retention** (enforced by the nightly job at 00:15 UTC): raw IP addresses 30 days (then shortened to /24); visits, events, watch sessions and audit log 180 days; daily totals (`daily_stats`) indefinitely. Reports for ranges older than 180 days therefore show totals only, not distinct-visitor counts.

**Timing:** past days come from the nightly roll-up, and today is computed live, so a visit appears in the report within seconds.

---

## 2. The visitor report (`admin.html`)

### Before you can use it

| Requirement | Status |
|---|---|
| Worker deployed and `API_BASE` set | Done |
| Your email in the Worker secret `ADMIN_EMAILS` | Done (a secret, so it is not published with the repo) |
| `GOOGLE_CLIENT_ID` set in **both** `js/config.js` and `worker/wrangler.toml` | **Still needed.** Without it the page says *"Not configured"* |
| Site published (branch merged to `main`) | Needed for the live URL; locally you can use `http://localhost:8080` |

### Open it

- Live: `https://arafat-bin-reza.github.io/Reelio/admin.html`
- Local: run `python -m http.server 8080` in the repo root and open `http://localhost:8080/admin.html`

Sign in with your admin Google account (the email in `ADMIN_EMAILS`). Any other account sees *"Not authorised"*; the Worker checks the admin list on every request, so hiding the page is not the only protection.

### Filters (top bar)

- **Range**: Today, Last 7 / 30 (default) / 90 days, Last 12 months, or Custom (from–to dates).
- **Include bots**: bots are excluded by default. Tick to include them.
- **Refresh** reloads the report with the chosen filters.
- **Export CSV**: choose *Visits*, *Events*, *Watch sessions* or *Video stats* and download the raw rows for the selected range.
- **Print / PDF**: prints the report (choose "Save as PDF" in the print dialog).

Days are UTC; the note next to the filters shows this.

### Sections

| Section | What it shows | How to read it |
|---|---|---|
| **Overview** | Tiles: Visits (plus visits with analytics turned off), Unique visitors (new / returning), Bounce rate, Watch time and viewers, Plays and completion rate, Embed opens and open time, Cloud uploads, Local uploads, Failed uploads | Start here. *more with analytics off* is the anonymous count from visitors who turned analytics off, so total traffic ≈ visits + that number |
| **Trends** | Daily bar charts of visits, unique visitors and watch time; a weekday × hour heatmap | Spot growth, drops and the busiest times |
| **Videos** | Per video: plays, unique viewers, watch time, completion rate. Sortable. Click a video's row to see its drop-off curve (how far into the video viewers got) | Which videos people watch, and where they stop. Embeds (YouTube etc.) show open time, not watch time |
| **Uploads** | Each upload: time, title, size, destination (Cloud / Browser), result | Upload volume and failures. Anonymous cloud uploads appear here only if the visitor allowed analytics |
| **Audience** | Countries, regions, cities, languages, referrers, campaigns, landing view | Where visitors come from |
| **Technology** | Device type, OS, browser, device model, screen size, connection | What to design and test for |
| **Visitors** | One row per visitor; search by visitor id, email, IP or city; *Load more* | Click a row for that visitor's visits, events timeline, watch sessions and account (if signed in) |

### What the main numbers mean

- **Visit**: one session. A new visit starts after 30 minutes of inactivity.
- **Unique visitor**: one browser (a random id created on the first visit; removed if the visitor turns analytics off).
- **Bounce**: a visit with no real interaction: nothing beyond page views, turning analytics on/off, sorting, filtering or errors (no play, upload, link, search, rename or delete).
- **Watch time**: seconds actually played (seeking and paused time excluded). Recorded for signed-in users and for guests who allowed analytics. Not counted for embeds.
- **Play**: one opening of a video in Reelio's own player. Embeds are counted separately as *Embed opens*.
- **Completion**: a play that reached 90 % or the end.

---

## 3. SQL queries with wrangler

Use this before sign-in is configured, or for questions the report does not answer. Run from the `worker` folder; `--remote` reads the live database.

```powershell
cd "D:\TN-99461\Personal Demo\Reelio\worker"
npx wrangler d1 execute reelio --remote --command "<SQL>"
```

All times are milliseconds since 1970 (UTC). Useful queries:

**Visits and unique visitors in the last 7 days**
```sql
SELECT COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visitors
FROM visits WHERE is_bot = 0 AND started_at > (strftime('%s','now') - 7*86400) * 1000;
```

**Visits per day**
```sql
SELECT date(started_at/1000, 'unixepoch') AS day, COUNT(*) AS visits
FROM visits WHERE is_bot = 0 GROUP BY day ORDER BY day DESC LIMIT 30;
```

**Anonymous visits per day** (visitors who turned analytics off)
```sql
SELECT day, SUM(count) AS visits FROM anon_pings GROUP BY day ORDER BY day DESC LIMIT 30;
```

**Top countries**
```sql
SELECT COALESCE(country, '?') AS country, COUNT(*) AS visits
FROM visits WHERE is_bot = 0 GROUP BY country ORDER BY visits DESC LIMIT 10;
```

**Most-watched videos**
```sql
SELECT title, COUNT(*) AS plays, ROUND(SUM(watched_seconds)/60.0, 1) AS minutes
FROM watch_sessions GROUP BY video_ref ORDER BY minutes DESC LIMIT 10;
```

**Event counts by type**
```sql
SELECT type, COUNT(*) AS n FROM events GROUP BY type ORDER BY n DESC;
```

**Latest 20 events**
```sql
SELECT datetime(at/1000, 'unixepoch') AS time, type, video_ref, detail_json
FROM events ORDER BY at DESC LIMIT 20;
```

Add `--json` to get machine-readable output. Only run `SELECT` queries here: the same command can change or delete live data.

---

## 4. Cloudflare dashboard, step by step

Cloudflare holds two kinds of information:

- **Visitor analytics** (who visited, what they watched) are rows in the **D1 database `reelio`**. Cloudflare does not chart them for you, so you read them with SQL in the D1 **Console** (steps 2–4).
- **Worker health** (how many API requests, errors, response times) is charted by Cloudflare automatically on the **Worker `reelio-api`** (steps 5–8).

Cloudflare renames menu items from time to time. If a label differs, look for the closest match; the order of steps stays the same.

### Step 1: Sign in to the right account

1. Open **https://dash.cloudflare.com** and sign in with your Cloudflare login.
2. If you have more than one account, choose the account where Reelio was deployed. The `reelio` database and the `reelio-api` Worker are both there.

### Step 2: Open the database console

1. In the left sidebar, open **Storage & Databases → D1 SQL Database**.
2. Click **reelio** in the list. (The other database, `mixtape-audit`, belongs to a different project; ignore it.)
3. The database page shows its size, region (APAC) and table count. Click the **Console** tab.

### Step 3: Run a report query

1. Paste one query from the list below into the console box.
2. Click **Execute**. The result appears as a table under the box.
3. To change the period, edit the number of days (`7` in the examples).

**Overview for the last 7 days** (visits, unique visitors, average active minutes)
```sql
SELECT COUNT(*) AS visits,
       COUNT(DISTINCT visitor_id) AS unique_visitors,
       ROUND(AVG(active_seconds) / 60.0, 1) AS avg_active_minutes
FROM visits
WHERE is_bot = 0 AND started_at > (strftime('%s','now') - 7*86400) * 1000;
```

**Visits per day, tracked and anonymous side by side**
```sql
SELECT d.day,
       (SELECT COUNT(*) FROM visits v
         WHERE v.is_bot = 0 AND date(v.started_at/1000, 'unixepoch') = d.day) AS tracked_visits,
       (SELECT COALESCE(SUM(count), 0) FROM anon_pings a WHERE a.day = d.day) AS anonymous_visits
FROM (SELECT DISTINCT date(started_at/1000, 'unixepoch') AS day FROM visits
      UNION SELECT DISTINCT day FROM anon_pings) d
ORDER BY d.day DESC LIMIT 30;
```

**Where visitors come from**
```sql
SELECT COALESCE(country, '?') AS country, COALESCE(city, '?') AS city, COUNT(*) AS visits
FROM visits WHERE is_bot = 0
GROUP BY country, city ORDER BY visits DESC LIMIT 20;
```

**Devices and browsers**
```sql
SELECT device_type, browser, os, COUNT(*) AS visits
FROM visits WHERE is_bot = 0
GROUP BY device_type, browser, os ORDER BY visits DESC LIMIT 20;
```

**Referrer sites**
```sql
SELECT COALESCE(referrer_host, '(direct)') AS referrer, COUNT(*) AS visits
FROM visits WHERE is_bot = 0
GROUP BY referrer ORDER BY visits DESC LIMIT 20;
```

**Most-watched videos**
```sql
SELECT title, kind, COUNT(*) AS plays,
       ROUND(SUM(watched_seconds) / 60.0, 1) AS watched_minutes,
       SUM(completed) AS completions
FROM watch_sessions
GROUP BY video_ref ORDER BY watched_minutes DESC LIMIT 20;
```

**Uploads and added links per day**
```sql
SELECT date(at/1000, 'unixepoch') AS day, type, COUNT(*) AS n
FROM events
WHERE type IN ('upload_cloud', 'upload_local', 'url_added')
GROUP BY day, type ORDER BY day DESC, type;
```

**Latest 20 events (live activity)**
```sql
SELECT datetime(at/1000, 'unixepoch') AS time_utc, type, video_ref, detail_json
FROM events ORDER BY at DESC LIMIT 20;
```

**Daily totals kept forever** (the nightly roll-up; use this for ranges older than 180 days)
```sql
SELECT day, metric, value FROM daily_stats
WHERE dim = '' AND metric IN ('visits', 'unique_visitors', 'plays', 'watch_seconds', 'anon_pings')
ORDER BY day DESC, metric LIMIT 100;
```

**Signed-in users**
```sql
SELECT email, name, datetime(created_at/1000, 'unixepoch') AS joined_utc
FROM users ORDER BY created_at DESC LIMIT 50;
```

Times in the database are milliseconds since 1970 in UTC; `datetime(x/1000, 'unixepoch')` turns them into readable UTC dates.

> **Read only.** The console runs any SQL against the live database. Only run `SELECT` queries. `UPDATE`, `DELETE` or `DROP` change or erase live data with no undo (other than Time Travel, step 4).

### Step 4: Check database size and backups

1. On the **reelio** database page, open the **Metrics** tab: rows read and written per day, query count and storage size. The free plan allows 5 GB storage and 5 million rows read per day; this shows how close you are.
2. Open the **Settings** tab and find **Time Travel**: D1 keeps a restorable history of the database for the last 30 days (7 days on the free plan). Use it only if data was deleted by mistake.

### Step 5: Open the Worker

1. In the left sidebar, open **Compute (Workers) → Workers & Pages**.
2. Click **reelio-api**.
3. The **Overview** (or **Metrics**) tab opens.

### Step 6: Read the Worker metrics

Set the time range (top right: last 24 hours, 7 days, 30 days) and read:

| Chart | What it tells you | What to look for |
|---|---|---|
| **Requests** | All calls from the site to the API (analytics events, pings, heartbeats, sign-in, uploads) | Rough traffic trend. Each visit makes several requests, so this is higher than the visit count |
| **Errors** / **Success rate** | Requests that failed inside the Worker | Should stay near 0 %. A jump after a change means something broke |
| **CPU time** / **Wall time** | How long requests take | The free plan allows 10 ms CPU per request; slow growth is normal as data grows |
| **Subrequests** | Calls the Worker makes to Google and Cloudinary | Rises with sign-ins and cloud uploads |

The free plan allows 100,000 requests per day; the account's **Workers & Pages → Overview** page shows usage across all Workers.

### Step 7: Look at the logs

Logs show individual requests: the path (for example `/t/events`, `/admin/report/summary`), status code and any error message.

**In the dashboard**

1. On the **reelio-api** page, open the **Observability** (or **Logs**) tab.
2. If it says Workers Logs is off, click **Enable**. Logs are kept for a few days on the free plan.
3. Filter by status (e.g. `500`) or path to find failing requests.

**Live, from the terminal**

```powershell
cd "D:\TN-99461\Personal Demo\Reelio\worker"
npx wrangler tail
```
Open the site in a browser; each request appears in the terminal as it happens. Press `Ctrl+C` to stop.

### Step 8: Check the nightly job

1. On the **reelio-api** page, open **Settings → Trigger Events** (or **Triggers**).
2. You should see the cron `15 0 * * *` (every day at 00:15 UTC). It rolls up yesterday's totals, shortens old IP addresses and deletes data past its retention.
3. Past runs and their result appear under **Observability / Logs** filtered to *scheduled* events, or under the **Cron events** section on the same settings page.

To confirm the roll-up worked, run the `daily_stats` query from step 3: yesterday's date should appear after 00:15 UTC.

### Step 9: Cloud uploads (Cloudinary, not Cloudflare)

Storage, bandwidth and the number of uploaded files, including anonymous uploads, are not in Cloudflare. Open **https://console.cloudinary.com → Dashboard** for usage against the free-plan limits, and **Media Library → folder `reelio`** to review the uploaded videos.

---

## 5. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Report says **"Not configured"** | `API_BASE` or `GOOGLE_CLIENT_ID` is empty in `js/config.js` |
| **"Not authorised"** after signing in | The Google account is not in `ADMIN_EMAILS`. In the `worker` folder run `npx wrangler secret put ADMIN_EMAILS` and enter the comma-separated admin emails |
| Google sign-in button fails | The page's origin is not in the OAuth client's *Authorized JavaScript origins*, or the client id differs between `config.js` and `wrangler.toml` |
| Report is empty | No one has visited since the site went live, or the range is wrong. Check `anon_pings` and `visits` (section 3) |
| Unique visitors look low compared to traffic | Visitors who turned analytics off, and private windows that clear storage, are not counted as unique visitors |
| Older ranges show totals but no unique visitors | Raw data older than 180 days is deleted; only daily totals remain |
| Yesterday's numbers changed overnight | The nightly job rolled the day up; today's figures before that were computed live |
| Requests fail with CORS errors | The site's origin is missing from `ALLOWED_ORIGINS` in `worker/wrangler.toml`; add it and redeploy |
