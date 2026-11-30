// Admin-only visitor report: /admin/report/*, /admin/visitors, /admin/visitors/:id, /admin/export.csv

import { json, badRequest, notFound, page, parseJsonField, isUuid, num } from '../http.js';
import { DAY_MS, dayOf, dayStart, daysInRange, DIMENSIONS, metricsForRange, sumMetric, sumByDim } from '../stats.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parses ?from=YYYY-MM-DD&to=YYYY-MM-DD (UTC, inclusive). Defaults to the last 30 days. Max 400 days. */
function range(url) {
  const today = dayOf(Date.now());
  let to = url.searchParams.get('to') || today;
  let from = url.searchParams.get('from') || dayOf(Date.now() - 29 * DAY_MS);
  if (!DAY_RE.test(from) || !DAY_RE.test(to)) throw badRequest('Use from/to as YYYY-MM-DD.');
  if (to > today) to = today;
  if (from > to) [from, to] = [to, from];
  if ((dayStart(to) - dayStart(from)) / DAY_MS > 400) throw badRequest('The range is limited to 400 days.');
  return { from, to, start: dayStart(from), end: dayStart(to) + DAY_MS };
}

const botFilter = (url) => (url.searchParams.get('bots') === '1' ? '' : ' AND is_bot = 0');

// ---------------------------------------------------------------------------

export async function summary(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { from, to, start, end } = range(url);
  const byDay = await metricsForRange(env, from, to);
  const s = (m) => sumMetric(byDay, m);

  // Range-wide distinct counts and the duration distribution come from raw visits (kept RETENTION_DAYS).
  const bots = botFilter(url);
  const [agg, users] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT visitor_id) AS uniq, AVG(active_seconds) AS avg FROM visits WHERE started_at >= ? AND started_at < ?${bots}`
    ).bind(start, end),
    env.DB.prepare(
      'SELECT COUNT(DISTINCT user_id) AS n FROM (SELECT user_id FROM visits WHERE started_at >= ?1 AND started_at < ?2 AND user_id IS NOT NULL UNION SELECT user_id FROM watch_sessions WHERE started_at >= ?1 AND started_at < ?2 AND user_id IS NOT NULL)'
    ).bind(start, end),
  ]);
  const a = agg.results[0] || {};
  let median = 0;
  if (a.n) {
    const row = await env.DB.prepare(
      `SELECT active_seconds AS m FROM visits WHERE started_at >= ? AND started_at < ?${bots} ORDER BY active_seconds LIMIT 1 OFFSET ?`
    )
      .bind(start, end, Math.floor((a.n - 1) / 2))
      .first();
    median = row?.m || 0;
  }
  const retentionStart = dayOf(Date.now() - (Number(env.RETENTION_DAYS) || 180) * DAY_MS);
  const visits = s('visits');
  const plays = s('plays');

  return json({
    from,
    to,
    rawComplete: from >= retentionStart, // false: distinct counts only cover the retained raw data
    visits,
    uniqueVisitors: a.uniq || 0,
    newVisitors: s('new_visitors'),
    returningVisitors: Math.max(0, (a.uniq || 0) - s('new_visitors')),
    signedInUsers: users.results[0]?.n || 0,
    noConsentVisits: s('anon_pings'),
    avgVisitSeconds: a.avg || 0,
    medianVisitSeconds: median,
    bounceRate: visits ? s('bounces') / visits : 0,
    watchSeconds: s('watch_seconds'),
    plays,
    completions: s('completions'),
    completionRate: plays ? s('completions') / plays : 0,
    viewers: s('viewers'),
    embedOpens: s('embed_opens'),
    embedOpenSeconds: s('embed_open_seconds'),
    uploadsCloud: s('uploads_cloud'),
    uploadsLocal: s('uploads_local'),
    uploadBytesCloud: s('upload_bytes_cloud'),
    uploadBytesLocal: s('upload_bytes_local'),
    uploadsFailed: s('uploads_failed'),
    urlsAdded: s('urls_added'),
    standaloneVisits: s('standalone_visits'),
  });
}

const SERIES = ['visits', 'unique_visitors', 'new_visitors', 'watch_seconds', 'plays', 'uploads_cloud', 'uploads_local', 'urls_added', 'anon_pings', 'active_seconds'];

export async function timeseries(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { from, to, start, end } = range(url);
  const metrics = (url.searchParams.get('metrics') || 'visits,unique_visitors,watch_seconds').split(',').filter((m) => SERIES.includes(m));
  if (!metrics.length) throw badRequest('Unknown metric.');

  if (url.searchParams.get('bucket') === 'hour') {
    if (end - start > 2 * DAY_MS) throw badRequest('Hourly buckets are limited to 2 days.');
    const tz = num(url.searchParams.get('tz'), { min: -14 * 3600000, max: 14 * 3600000, fallback: 0 });
    const bots = botFilter(url);
    const [v, w] = await env.DB.batch([
      env.DB.prepare(
        `SELECT CAST((started_at + ?3) / 3600000 AS INTEGER) AS h, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS unique_visitors FROM visits
         WHERE started_at >= ?1 AND started_at < ?2${bots} GROUP BY h`
      ).bind(start, end, tz),
      env.DB.prepare(
        `SELECT CAST((started_at + ?3) / 3600000 AS INTEGER) AS h, COALESCE(SUM(CASE WHEN kind = 'video' THEN watched_seconds END), 0) AS watch_seconds,
           SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS plays FROM watch_sessions WHERE started_at >= ?1 AND started_at < ?2 GROUP BY h`
      ).bind(start, end, tz),
    ]);
    const byHour = new Map();
    for (const row of [...v.results, ...w.results]) byHour.set(row.h, { ...(byHour.get(row.h) || {}), ...row });
    const points = [];
    for (let t = start; t < end; t += 3600000) {
      const h = Math.floor((t + tz) / 3600000);
      const row = byHour.get(h) || {};
      points.push({ t: h * 3600000, ...Object.fromEntries(metrics.map((m) => [m, Number(row[m]) || 0])) });
    }
    return json({ bucket: 'hour', tz, points });
  }

  const byDay = await metricsForRange(env, from, to);
  const points = daysInRange(from, to).map((day) => {
    const rows = byDay.get(day) || [];
    const point = { day };
    for (const m of metrics) point[m] = rows.find((r) => r.metric === m && r.dim === '')?.value || 0;
    return point;
  });
  return json({ bucket: 'day', points });
}

export async function breakdown(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const dim = url.searchParams.get('dim');
  if (!DIMENSIONS[dim]) throw badRequest(`Unknown dimension. Use one of: ${Object.keys(DIMENSIONS).join(', ')}.`);
  const { from, to } = range(url);
  const byDay = await metricsForRange(env, from, to);
  const rows = sumByDim(byDay, `by_${dim}`);
  const total = rows.reduce((t, r) => t + r.value, 0);
  return json({ dim, total, items: rows.slice(0, Number(url.searchParams.get('limit')) || 50) });
}

/** Busy hours: visits by weekday × hour in the admin's time zone (tz = offset in ms). */
export async function heatmap(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { start, end } = range(url);
  const tz = num(url.searchParams.get('tz'), { min: -14 * 3600000, max: 14 * 3600000, fallback: 0 });
  const { results } = await env.DB.prepare(
    `SELECT CAST(strftime('%w', (started_at + ?3) / 1000, 'unixepoch') AS INTEGER) AS dow,
            CAST(strftime('%H', (started_at + ?3) / 1000, 'unixepoch') AS INTEGER) AS hour, COUNT(*) AS n
     FROM visits WHERE started_at >= ?1 AND started_at < ?2${botFilter(url)} GROUP BY dow, hour`
  )
    .bind(start, end, tz)
    .all();
  return json({ tz, items: results });
}

export async function videos(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { from, to, start, end } = range(url);
  const byDay = await metricsForRange(env, from, to);
  const stats = new Map();
  const add = (metric, key) => {
    for (const { dim, value } of sumByDim(byDay, metric)) {
      const s = stats.get(dim) || { videoRef: dim, watchSeconds: 0, openSeconds: 0, plays: 0, completions: 0 };
      s[key] += value;
      stats.set(dim, s);
    }
  };
  add('video_watch', 'watchSeconds');
  add('video_open', 'openSeconds');
  add('video_plays', 'plays');
  add('video_completions', 'completions');

  const { results } = await env.DB.prepare(
    `SELECT video_ref, MAX(title) AS title, MAX(kind) AS kind, MAX(source) AS source, COUNT(DISTINCT owner) AS viewers
     FROM watch_sessions WHERE started_at >= ? AND started_at < ? GROUP BY video_ref`
  )
    .bind(start, end)
    .all();
  for (const r of results) {
    const s = stats.get(r.video_ref) || { videoRef: r.video_ref, watchSeconds: 0, openSeconds: 0, plays: 0, completions: 0 };
    Object.assign(s, { title: r.title, kind: r.kind, source: r.source, viewers: r.viewers });
    stats.set(r.video_ref, s);
  }
  const sortKey = { watch: 'watchSeconds', plays: 'plays', completion: 'completionRate', viewers: 'viewers' }[url.searchParams.get('sort')] || 'watchSeconds';
  const items = [...stats.values()]
    .map((s) => ({
      ...s,
      viewers: s.viewers || 0,
      avgWatchSeconds: s.plays ? s.watchSeconds / s.plays : 0,
      completionRate: s.plays && s.kind !== 'embed' ? s.completions / s.plays : 0,
    }))
    .sort((a, b) => b[sortKey] - a[sortKey])
    .slice(0, 200);
  return json({ items });
}

/** Share of viewings that reached each 10 % of the video (direct videos only). */
export async function dropoff(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const videoRef = url.searchParams.get('videoRef');
  if (!videoRef) throw badRequest('videoRef is required.');
  const { start, end } = range(url);
  const { results } = await env.DB.prepare(
    `SELECT max_position, duration, completed FROM watch_sessions
     WHERE video_ref = ? AND kind = 'video' AND started_at >= ? AND started_at < ? AND duration > 0`
  )
    .bind(videoRef, start, end)
    .all();
  const marks = Array.from({ length: 11 }, (_, i) => i * 10);
  const reached = marks.map((pct) => results.filter((r) => r.completed || (r.max_position / r.duration) * 100 >= pct).length);
  return json({ sessions: results.length, points: marks.map((pct, i) => ({ pct, share: results.length ? reached[i] / results.length : 0 })) });
}

export async function uploads(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { start, end } = range(url);
  const [ev, vids] = await env.DB.batch([
    env.DB.prepare(
      `SELECT e.at, e.type, e.value, e.video_ref, e.detail_json, e.visitor_id, e.user_id, u.email, v.country, v.city, v.device_type, v.browser
       FROM events e LEFT JOIN visits v ON v.id = e.visit_id LEFT JOIN users u ON u.id = e.user_id
       WHERE e.type IN ('upload_local', 'upload_cloud') AND e.at >= ? AND e.at < ? ORDER BY e.at DESC LIMIT 1000`
    ).bind(start, end),
    env.DB.prepare(
      `SELECT x.id, x.title, x.size, x.duration, x.status, x.error, x.created_at, x.user_id, u.email
       FROM videos x LEFT JOIN users u ON u.id = x.user_id
       WHERE x.source = 'cloud' AND x.created_at >= ? AND x.created_at < ? ORDER BY x.created_at DESC LIMIT 1000`
    ).bind(start, end),
  ]);
  const items = [];
  const seen = new Set();
  const videoById = new Map(vids.results.map((r) => [r.id, r]));
  for (const r of ev.results) {
    const d = parseJsonField(r.detail_json) || {};
    const server = r.video_ref ? videoById.get(r.video_ref) : null;
    if (r.video_ref) seen.add(r.video_ref);
    items.push({
      at: r.at,
      destination: r.type === 'upload_cloud' ? 'cloud' : 'local',
      title: server?.title || d.title || null,
      size: r.value,
      duration: d.duration ?? server?.duration ?? null,
      result: d.result || 'unknown',
      reason: d.reason || null,
      uploadSeconds: d.seconds ?? null,
      visitorId: r.visitor_id,
      user: r.email || null,
      location: [r.city, r.country].filter(Boolean).join(', '),
      device: [r.device_type, r.browser].filter(Boolean).join(' · '),
    });
  }
  // Signed-in cloud uploads by users who did not allow analytics: from the server's own records.
  for (const r of vids.results) {
    if (seen.has(r.id)) continue;
    items.push({
      at: r.created_at,
      destination: 'cloud',
      title: r.title,
      size: r.size,
      duration: r.duration,
      result: r.status === 'ready' || r.status === 'deleted' ? 'ok' : r.status,
      reason: r.error,
      uploadSeconds: null,
      visitorId: null,
      user: r.email || null,
      location: '',
      device: '',
    });
  }
  items.sort((a, b) => b.at - a.at);
  return json({ items: items.slice(0, 1000) });
}

// ---------------------------------------------------------------------------
// Visitors

export async function visitorList(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { limit, offset, next } = page(url, 50, 200);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const bots = url.searchParams.get('bots') === '1' ? 1 : 0;
  const { results } = await env.DB.prepare(
    `SELECT vr.id, vr.first_seen_at, vr.last_seen_at, vr.is_bot, vr.user_id, u.email, u.name,
       (SELECT COUNT(*) FROM visits WHERE visitor_id = vr.id) AS visits,
       (SELECT COALESCE(SUM(active_seconds), 0) FROM visits WHERE visitor_id = vr.id) AS active_seconds,
       (SELECT COALESCE(SUM(watched_seconds), 0) FROM watch_sessions WHERE visitor_id = vr.id AND kind = 'video') AS watch_seconds,
       (SELECT COUNT(*) FROM events WHERE visitor_id = vr.id AND type IN ('upload_local', 'upload_cloud')
          AND json_extract(detail_json, '$.result') = 'ok') AS uploads,
       lv.city, lv.region, lv.country, lv.ip, lv.ip_prefix, lv.device_type, lv.device_model, lv.browser, lv.os
     FROM visitors vr
     LEFT JOIN users u ON u.id = vr.user_id
     LEFT JOIN visits lv ON lv.id = (SELECT id FROM visits WHERE visitor_id = vr.id ORDER BY started_at DESC LIMIT 1)
     WHERE (?1 = '' OR vr.id LIKE ?2 OR u.email LIKE ?2 OR u.name LIKE ?2
            OR EXISTS (SELECT 1 FROM visits x WHERE x.visitor_id = vr.id AND (x.ip LIKE ?2 OR x.ip_prefix LIKE ?2 OR x.city LIKE ?2)))
       AND (?3 = 1 OR vr.is_bot = 0)
     ORDER BY vr.last_seen_at DESC LIMIT ?4 OFFSET ?5`
  )
    .bind(q, like, bots, limit + 1, offset)
    .all();
  return json({
    items: results.slice(0, limit).map((r) => ({
      id: r.id,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      isBot: !!r.is_bot,
      user: r.user_id ? { id: r.user_id, email: r.email, name: r.name } : null,
      visits: r.visits,
      activeSeconds: r.active_seconds,
      watchSeconds: r.watch_seconds,
      uploads: r.uploads,
      lastLocation: [r.city, r.region, r.country].filter(Boolean).join(', '),
      lastIp: r.ip || r.ip_prefix || '',
      lastDevice: [r.device_type, r.device_model, r.os, r.browser].filter(Boolean).join(' · '),
    })),
    nextCursor: next(results),
  });
}

export async function visitorDetail(ctx, id) {
  const admin = await ctx.requireAdmin();
  const { env } = ctx;
  if (!isUuid(id)) throw badRequest('Invalid visitor id.');
  const visitor = await env.DB.prepare('SELECT vr.*, u.email, u.name FROM visitors vr LEFT JOIN users u ON u.id = vr.user_id WHERE vr.id = ?')
    .bind(id)
    .first();
  if (!visitor) throw notFound('Visitor not found.');
  const [visits, events, sessions] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM visits WHERE visitor_id = ? ORDER BY started_at DESC LIMIT 200').bind(id),
    env.DB.prepare('SELECT at, type, video_ref, value, detail_json, visit_id FROM events WHERE visitor_id = ? ORDER BY at DESC LIMIT 2000').bind(id),
    env.DB.prepare(
      `SELECT id, visit_id, video_ref, title, source, kind, started_at, last_beat_at, watched_seconds, max_position, duration, completed
       FROM watch_sessions WHERE visitor_id = ? OR owner = ? ORDER BY started_at DESC LIMIT 500`
    ).bind(id, `v:${id}`),
  ]);
  await ctx.audit(admin.id, 'admin_viewed_visitor', id);
  return json({
    visitor: {
      id: visitor.id,
      firstSeenAt: visitor.first_seen_at,
      lastSeenAt: visitor.last_seen_at,
      visitCount: visitor.visit_count,
      firstCountry: visitor.first_country,
      firstReferrer: visitor.first_referrer,
      isBot: !!visitor.is_bot,
      user: visitor.user_id ? { id: visitor.user_id, email: visitor.email, name: visitor.name } : null,
    },
    visits: visits.results.map((v) => ({
      id: v.id,
      startedAt: v.started_at,
      lastSeenAt: v.last_seen_at,
      activeSeconds: v.active_seconds,
      entryView: v.entry_view,
      referrer: v.referrer_host,
      utm: parseJsonField(v.utm_json),
      ip: v.ip,
      ipPrefix: v.ip_prefix,
      location: { city: v.city, region: v.region, country: v.country, postal: v.postal, timezone: v.timezone, latitude: v.latitude, longitude: v.longitude },
      network: { asn: v.asn, org: v.as_org, colo: v.colo },
      device: {
        type: v.device_type,
        model: v.device_model,
        os: [v.os, v.os_version].filter(Boolean).join(' '),
        browser: [v.browser, v.browser_version].filter(Boolean).join(' '),
        screen: v.screen,
        viewport: v.viewport,
        dpr: v.dpr,
        languages: v.languages,
        browserTz: v.browser_tz,
        colorScheme: v.color_scheme,
        touch: !!v.touch,
        connection: v.connection,
        standalone: !!v.standalone,
      },
      userAgent: v.user_agent,
      isBot: !!v.is_bot,
    })),
    events: events.results.map((e) => ({ at: e.at, type: e.type, videoRef: e.video_ref, value: e.value, detail: parseJsonField(e.detail_json), visitId: e.visit_id })),
    sessions: sessions.results.map((s) => ({
      id: s.id,
      visitId: s.visit_id,
      videoRef: s.video_ref,
      title: s.title,
      source: s.source,
      kind: s.kind,
      startedAt: s.started_at,
      lastBeatAt: s.last_beat_at,
      watchedSeconds: s.watched_seconds,
      maxPosition: s.max_position,
      duration: s.duration,
      completed: !!s.completed,
    })),
  });
}

// ---------------------------------------------------------------------------
// CSV export

function csv(rows, columns) {
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Neutralise spreadsheet formulas and quote when needed.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n');
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : '');

export async function exportCsv(ctx) {
  await ctx.requireAdmin();
  const { env, url } = ctx;
  const { from, to, start, end } = range(url);
  const table = url.searchParams.get('table') || 'visits';
  let body;
  if (table === 'visits') {
    const { results } = await env.DB.prepare(`SELECT * FROM visits WHERE started_at >= ? AND started_at < ?${botFilter(url)} ORDER BY started_at LIMIT 50000`)
      .bind(start, end)
      .all();
    const rows = results.map((r) => ({ ...r, started_at: iso(r.started_at), last_seen_at: iso(r.last_seen_at) }));
    body = csv(rows, Object.keys(results[0] || { id: 1, visitor_id: 1, started_at: 1 }));
  } else if (table === 'events') {
    const { results } = await env.DB.prepare(
      'SELECT id, at, visit_id, visitor_id, user_id, type, video_ref, value, detail_json FROM events WHERE at >= ? AND at < ? ORDER BY at LIMIT 100000'
    )
      .bind(start, end)
      .all();
    body = csv(
      results.map((r) => ({ ...r, at: iso(r.at) })),
      ['id', 'at', 'visit_id', 'visitor_id', 'user_id', 'type', 'video_ref', 'value', 'detail_json']
    );
  } else if (table === 'watch') {
    const { results } = await env.DB.prepare('SELECT * FROM watch_sessions WHERE started_at >= ? AND started_at < ? ORDER BY started_at LIMIT 50000')
      .bind(start, end)
      .all();
    const rows = results.map((r) => ({ ...r, started_at: iso(r.started_at), last_beat_at: iso(r.last_beat_at) }));
    body = csv(rows, Object.keys(results[0] || { id: 1, video_ref: 1, started_at: 1 }));
  } else if (table === 'videos') {
    const res = await videos(ctx);
    const { data } = await res.json();
    body = csv(data.items, ['videoRef', 'title', 'kind', 'source', 'viewers', 'plays', 'watchSeconds', 'openSeconds', 'avgWatchSeconds', 'completions', 'completionRate']);
  } else {
    throw badRequest('table must be visits, events, watch or videos.');
  }
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="reelio-${table}-${from}-to-${to}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}
