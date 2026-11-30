-- Visitor analytics (only for visitors who allowed analytics), the no-consent counter, and nightly rollups.

CREATE TABLE visitors (
  id              TEXT PRIMARY KEY,          -- client UUID (vp:visitorId)
  user_id         TEXT,                      -- set when a signed-in user is seen on this visitor id
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  visit_count     INTEGER NOT NULL DEFAULT 0,
  first_country   TEXT,
  first_referrer  TEXT,
  is_bot          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX visitors_user ON visitors (user_id);
CREATE INDEX visitors_last_seen ON visitors (last_seen_at);
CREATE INDEX visitors_first_seen ON visitors (first_seen_at);

CREATE TABLE visits (
  id              TEXT PRIMARY KEY,          -- client UUID per visit
  visitor_id      TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
  user_id         TEXT,
  started_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  active_seconds  REAL NOT NULL DEFAULT 0,
  entry_view      TEXT,
  referrer_host   TEXT,
  utm_json        TEXT,
  ip              TEXT,                      -- raw; cleared after IP_RETENTION_DAYS
  ip_prefix       TEXT,                      -- IPv4 /24 or IPv6 /48
  country TEXT, region TEXT, city TEXT, postal TEXT, timezone TEXT, continent TEXT,
  latitude REAL, longitude REAL,             -- city-level, from request.cf
  asn INTEGER, as_org TEXT, colo TEXT,
  user_agent      TEXT,
  browser TEXT, browser_version TEXT, os TEXT, os_version TEXT,
  device_type     TEXT CHECK (device_type IN ('desktop','mobile','tablet','tv','bot','unknown')),
  device_model    TEXT,
  screen TEXT, viewport TEXT, dpr REAL, languages TEXT, browser_tz TEXT, color_scheme TEXT, theme TEXT,
  touch INTEGER, connection TEXT, standalone INTEGER,
  is_bot          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX visits_visitor ON visits (visitor_id, started_at DESC);
CREATE INDEX visits_started ON visits (started_at);
CREATE INDEX visits_user ON visits (user_id, started_at DESC);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id    TEXT NOT NULL,
  visitor_id  TEXT NOT NULL,
  user_id     TEXT,
  at          INTEGER NOT NULL,              -- server time
  client_at   INTEGER,                       -- client time (ordering within a batch)
  type        TEXT NOT NULL,
  video_ref   TEXT,
  value       REAL,                          -- e.g. played seconds, bytes
  detail_json TEXT                           -- validated, size-capped (2 KB)
);
CREATE INDEX events_visit ON events (visit_id, at);
CREATE INDEX events_visitor ON events (visitor_id, at);
CREATE INDEX events_type_at ON events (type, at);
CREATE INDEX events_video ON events (video_ref, at);

CREATE TABLE anon_pings (                     -- no-consent counter: no ids, no IP
  day TEXT NOT NULL, country TEXT NOT NULL DEFAULT '', device_type TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, country, device_type)
);

CREATE TABLE daily_stats (                    -- rolled up nightly by the cron; never purged
  day TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL DEFAULT '', value REAL NOT NULL,
  PRIMARY KEY (day, metric, dim)
);
