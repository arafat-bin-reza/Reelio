// Daily metrics for the visitor report. computeDay() is used by the nightly rollup (stored in daily_stats) and,
// for days not rolled up yet (today), live by the report endpoints. Bots are excluded.

export const DAY_MS = 24 * 3600 * 1000;

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const dayStart = (day) => Date.parse(`${day}T00:00:00Z`);

export function daysInRange(from, to) {
  const days = [];
  for (let t = dayStart(from); t <= dayStart(to) && days.length < 3660; t += DAY_MS) days.push(dayOf(t));
  return days;
}

/** Visit breakdown dimensions → SQL expression over the visits table. */
export const DIMENSIONS = {
  country: "COALESCE(NULLIF(country, ''), 'Unknown')",
  city: "COALESCE(NULLIF(city, ''), 'Unknown') || ', ' || COALESCE(NULLIF(country, ''), '?')",
  region: "COALESCE(NULLIF(region, ''), 'Unknown') || ', ' || COALESCE(NULLIF(country, ''), '?')",
  device: "COALESCE(device_type, 'unknown')",
  browser: "COALESCE(browser, 'Other')",
  browser_version: "COALESCE(browser, 'Other') || ' ' || COALESCE(substr(browser_version, 1, instr(browser_version || '.', '.') - 1), '')",
  os: "COALESCE(os, 'Other') || CASE WHEN COALESCE(os_version, '') = '' THEN '' ELSE ' ' || substr(os_version, 1, instr(os_version || '.', '.') - 1) END",
  model: "COALESCE(NULLIF(device_model, ''), 'Unknown')",
  referrer: "COALESCE(referrer_host, '(direct)')",
  campaign: "COALESCE(json_extract(utm_json, '$.campaign'), '(none)')",
  isp: "COALESCE(NULLIF(as_org, ''), 'Unknown')",
  language: "lower(CASE WHEN instr(COALESCE(languages, ''), ',') > 0 THEN substr(languages, 1, instr(languages, ',') - 1) ELSE COALESCE(NULLIF(languages, ''), 'unknown') END)",
  screen: "COALESCE(NULLIF(screen, ''), 'unknown')",
  connection: "COALESCE(NULLIF(connection, ''), 'unknown')",
  entry: "COALESCE(entry_view, 'library')",
};

const VISIT_RANGE = 'started_at >= ?1 AND started_at < ?2 AND is_bot = 0';
const OK = "json_extract(detail_json, '$.result') = 'ok'";

/** All metrics for one UTC day: [{ metric, dim, value }]. */
export async function computeDay(env, day) {
  const start = dayStart(day);
  const end = start + DAY_MS;
  const q = (sql, ...extra) => env.DB.prepare(sql).bind(start, end, ...extra);

  const dimNames = Object.keys(DIMENSIONS);
  const statements = [
    q(`SELECT COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS uniq, COALESCE(SUM(active_seconds), 0) AS active,
         COUNT(DISTINCT user_id) AS users, COALESCE(SUM(standalone), 0) AS standalone FROM visits WHERE ${VISIT_RANGE}`),
    q('SELECT COUNT(*) AS n FROM visitors WHERE first_seen_at >= ?1 AND first_seen_at < ?2 AND is_bot = 0'),
    q(`SELECT COUNT(*) AS n FROM visits v WHERE v.started_at >= ?1 AND v.started_at < ?2 AND v.is_bot = 0
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.visit_id = v.id AND e.type NOT IN ('view', 'consent', 'error', 'sort', 'filter'))`),
    q(`SELECT COALESCE(SUM(CASE WHEN kind = 'video' THEN watched_seconds END), 0) AS watch,
         COALESCE(SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END), 0) AS plays,
         COALESCE(SUM(CASE WHEN kind = 'embed' THEN 1 ELSE 0 END), 0) AS embeds,
         COALESCE(SUM(CASE WHEN kind = 'embed' THEN (last_beat_at - started_at) / 1000.0 END), 0) AS embed_open,
         COALESCE(SUM(CASE WHEN kind = 'video' THEN completed ELSE 0 END), 0) AS completions,
         COUNT(DISTINCT owner) AS viewers
       FROM watch_sessions WHERE started_at >= ?1 AND started_at < ?2`),
    q(`SELECT COUNT(*) AS n, COALESCE(SUM(value), 0) AS bytes FROM events WHERE type = 'upload_local' AND at >= ?1 AND at < ?2 AND ${OK}`),
    q(`SELECT COUNT(*) AS n, COALESCE(SUM(b), 0) AS bytes FROM (
         SELECT id, MAX(b) AS b FROM (
           SELECT video_ref AS id, value AS b FROM events
             WHERE type = 'upload_cloud' AND at >= ?1 AND at < ?2 AND ${OK} AND video_ref IS NOT NULL
           UNION ALL
           SELECT id, size AS b FROM videos WHERE source = 'cloud' AND status IN ('ready', 'deleted') AND created_at >= ?1 AND created_at < ?2
         ) GROUP BY id)`),
    q(`SELECT COUNT(*) AS n FROM events WHERE type IN ('upload_local', 'upload_cloud') AND at >= ?1 AND at < ?2
         AND json_extract(detail_json, '$.result') IN ('failed', 'cancelled')`),
    q(`SELECT COUNT(*) AS n FROM (
         SELECT video_ref AS id FROM events WHERE type = 'url_added' AND at >= ?1 AND at < ?2 AND video_ref IS NOT NULL
         UNION
         SELECT id FROM videos WHERE source = 'online' AND created_at >= ?1 AND created_at < ?2)`),
    env.DB.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM anon_pings WHERE day = ?').bind(day),
    q(`SELECT video_ref AS d,
         COALESCE(SUM(CASE WHEN kind = 'video' THEN watched_seconds ELSE 0 END), 0) AS w,
         COALESCE(SUM(CASE WHEN kind = 'embed' THEN (last_beat_at - started_at) / 1000.0 ELSE 0 END), 0) AS o,
         COUNT(*) AS p, COALESCE(SUM(completed), 0) AS c
       FROM watch_sessions WHERE started_at >= ?1 AND started_at < ?2 GROUP BY video_ref`),
    ...dimNames.map((name) =>
      q(`SELECT ${DIMENSIONS[name]} AS d, COUNT(*) AS n FROM visits WHERE ${VISIT_RANGE} GROUP BY d ORDER BY n DESC LIMIT 100`)
    ),
  ];

  const r = await env.DB.batch(statements);
  const first = (i) => r[i].results[0] || {};
  const v = first(0);
  const w = first(3);
  const rows = [
    ['visits', v.visits],
    ['unique_visitors', v.uniq],
    ['active_seconds', v.active],
    ['signed_in_users', v.users],
    ['standalone_visits', v.standalone],
    ['new_visitors', first(1).n],
    ['bounces', first(2).n],
    ['watch_seconds', w.watch],
    ['plays', w.plays],
    ['embed_opens', w.embeds],
    ['embed_open_seconds', w.embed_open],
    ['completions', w.completions],
    ['viewers', w.viewers],
    ['uploads_local', first(4).n],
    ['upload_bytes_local', first(4).bytes],
    ['uploads_cloud', first(5).n],
    ['upload_bytes_cloud', first(5).bytes],
    ['uploads_failed', first(6).n],
    ['urls_added', first(7).n],
    ['anon_pings', first(8).n],
  ].map(([metric, value]) => ({ metric, dim: '', value: Number(value) || 0 }));

  for (const row of r[9].results) {
    rows.push(
      { metric: 'video_watch', dim: row.d, value: row.w },
      { metric: 'video_open', dim: row.d, value: row.o },
      { metric: 'video_plays', dim: row.d, value: row.p },
      { metric: 'video_completions', dim: row.d, value: row.c }
    );
  }
  dimNames.forEach((name, i) => {
    for (const row of r[10 + i].results) rows.push({ metric: `by_${name}`, dim: String(row.d ?? ''), value: row.n });
  });
  return rows;
}

/** Stores one day's rollup (idempotent: replaces the day). */
export async function rollupDay(env, day) {
  const rows = await computeDay(env, day);
  rows.push({ metric: 'rolled_up', dim: '', value: Date.now() });
  const statements = [env.DB.prepare('DELETE FROM daily_stats WHERE day = ?').bind(day)];
  for (const row of rows) {
    statements.push(env.DB.prepare('INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, ?, ?)').bind(day, row.metric, row.dim, row.value));
  }
  // D1 batches are limited in size; insert in chunks.
  for (let i = 0; i < statements.length; i += 500) await env.DB.batch(statements.slice(i, i + 500));
  return rows.length;
}

/**
 * Metric rows for every day in [from, to]: rollups where they exist, live computation for days that are not
 * rolled up yet but still within raw-data retention. Returns Map(day → rows).
 */
export async function metricsForRange(env, from, to) {
  const days = daysInRange(from, to);
  const byDay = new Map(days.map((d) => [d, []]));
  const { results } = await env.DB.prepare('SELECT day, metric, dim, value FROM daily_stats WHERE day >= ? AND day <= ?').bind(from, to).all();
  const rolled = new Set();
  for (const row of results) {
    byDay.get(row.day)?.push(row);
    if (row.metric === 'rolled_up') rolled.add(row.day);
  }
  const retentionStart = dayOf(Date.now() - (Number(env.RETENTION_DAYS) || 180) * DAY_MS);
  const today = dayOf(Date.now());
  const missing = days.filter((d) => !rolled.has(d) && d >= retentionStart && d <= today);
  for (const day of missing.slice(-14)) byDay.set(day, await computeDay(env, day));
  return byDay;
}

export function sumMetric(byDay, metric, dim = '') {
  let total = 0;
  for (const rows of byDay.values()) for (const r of rows) if (r.metric === metric && r.dim === dim) total += r.value;
  return total;
}

/** Sums `metric` per dim over the range: [{ dim, value }] sorted descending. */
export function sumByDim(byDay, metric) {
  const totals = new Map();
  for (const rows of byDay.values()) {
    for (const r of rows) if (r.metric === metric) totals.set(r.dim, (totals.get(r.dim) || 0) + r.value);
  }
  return [...totals].map(([dim, value]) => ({ dim, value })).sort((a, b) => b.value - a.value);
}
