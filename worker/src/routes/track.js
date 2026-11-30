// Analytics ingestion: /t/visit, /t/events, /t/ping, DELETE /t/me. No sign-in needed; a valid Bearer session links
// the visitor to the user. All data here is client-reported (labelled as analytics in the report), validated and capped.

import { json, readJson, badRequest, isUuid, str, num, detailJson } from '../http.js';
import { parseUserAgent, ipPrefix } from '../ua.js';
import { visitorDeleteStatements } from './account.js';

const EVENT_TYPES = new Set([
  'view',
  'search',
  'filter',
  'sort',
  'video_open',
  'video_close',
  'upload_local',
  'upload_cloud',
  'url_added',
  'video_renamed',
  'video_deleted',
  'error',
  'consent',
  'sign_in',
]);
const MAX_EVENTS_PER_BATCH = 50;
const MAX_EVENTS_PER_VISIT = 2000;
const MAX_ACTIVE_PER_BATCH = 120; // seconds; the client flushes every 15 s

function referrerHost(referrer, ownHost) {
  try {
    const host = new URL(referrer).host;
    return host && host !== ownHost ? host.slice(0, 200) : null;
  } catch {
    return null;
  }
}

export async function visit(ctx) {
  await ctx.rateLimit('t');
  const { env, cf } = ctx;
  const body = await readJson(ctx.request);
  if (!isUuid(body.visitorId) || !isUuid(body.visitId)) throw badRequest('Invalid visitor or visit id.');
  const session = await ctx.optionalSession();
  const userId = session?.userId || null;
  const client = body.client && typeof body.client === 'object' ? body.client : {};
  const ua = parseUserAgent(ctx.userAgent, client.uaData, { webdriver: client.webdriver, touch: client.touch });
  const now = Date.now();
  const origin = ctx.request.headers.get('Origin');
  const ownHost = origin ? new URL(origin).host : '';
  const refHost = referrerHost(body.referrer, ownHost);
  const utm = body.utm && typeof body.utm === 'object' ? detailJson(body.utm, 500) : null;

  const existing = await env.DB.prepare('SELECT visitor_id FROM visits WHERE id = ?').bind(body.visitId).first();
  if (existing && existing.visitor_id !== body.visitorId) throw badRequest('Visit belongs to another visitor.');

  const statements = [
    env.DB.prepare(
      `INSERT INTO visitors (id, user_id, first_seen_at, last_seen_at, visit_count, first_country, first_referrer, is_bot)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at, user_id = COALESCE(excluded.user_id, user_id)`
    ).bind(body.visitorId, userId, now, now, cf.country || null, refHost, ua.isBot ? 1 : 0),
  ];
  if (existing) {
    // Page reload within the same visit: refresh the client details and link the user if newly signed in.
    statements.push(
      env.DB.prepare('UPDATE visits SET last_seen_at = ?, user_id = COALESCE(?, user_id), viewport = ?, theme = ? WHERE id = ?').bind(
        now,
        userId,
        str(client.viewport, 20),
        str(client.theme, 10),
        body.visitId
      )
    );
  } else {
    statements.push(
      env.DB.prepare(
        `INSERT INTO visits (id, visitor_id, user_id, started_at, last_seen_at, active_seconds, entry_view, referrer_host, utm_json,
           ip, ip_prefix, country, region, city, postal, timezone, continent, latitude, longitude, asn, as_org, colo,
           user_agent, browser, browser_version, os, os_version, device_type, device_model,
           screen, viewport, dpr, languages, browser_tz, color_scheme, theme, touch, connection, standalone, is_bot)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        body.visitId,
        body.visitorId,
        userId,
        now,
        now,
        body.entryView === 'video' ? 'video' : 'library',
        refHost,
        utm,
        ctx.ip || null,
        ipPrefix(ctx.ip) || null,
        cf.country || null,
        cf.region || null,
        cf.city || null,
        cf.postalCode || null,
        cf.timezone || null,
        cf.continent || null,
        num(cf.latitude),
        num(cf.longitude),
        num(cf.asn),
        cf.asOrganization || null,
        cf.colo || null,
        ctx.userAgent || null,
        ua.browser,
        ua.browserVersion,
        ua.os,
        ua.osVersion,
        ua.deviceType,
        ua.deviceModel || null,
        str(client.screen, 20),
        str(client.viewport, 20),
        num(client.dpr, { min: 0, max: 10 }),
        str(client.languages, 100),
        str(client.tz, 60),
        client.colorScheme === 'light' ? 'light' : client.colorScheme === 'dark' ? 'dark' : null,
        str(client.theme, 10),
        client.touch ? 1 : 0,
        str(client.connection, 10),
        client.standalone ? 1 : 0,
        ua.isBot ? 1 : 0
      ),
      env.DB.prepare('UPDATE visitors SET visit_count = visit_count + 1, is_bot = MAX(is_bot, ?) WHERE id = ?').bind(ua.isBot ? 1 : 0, body.visitorId)
    );
  }
  await env.DB.batch(statements);
  return json({ ok: true });
}

export async function events(ctx) {
  await ctx.rateLimit('t');
  const { env } = ctx;
  const body = await readJson(ctx.request);
  if (!isUuid(body.visitorId) || !isUuid(body.visitId)) throw badRequest('Invalid visitor or visit id.');
  const visitRow = await env.DB.prepare('SELECT visitor_id, (SELECT COUNT(*) FROM events WHERE visit_id = visits.id) AS n FROM visits WHERE id = ?')
    .bind(body.visitId)
    .first();
  // The visit row may be missing when /t/visit was lost; ignore the batch rather than inventing a visit.
  if (!visitRow || visitRow.visitor_id !== body.visitorId) return json({ ok: false, reason: 'unknown_visit' });

  const session = await ctx.optionalSession();
  const userId = session?.userId || null;
  const now = Date.now();
  const list = Array.isArray(body.events) ? body.events.slice(0, MAX_EVENTS_PER_BATCH) : [];
  const room = Math.max(0, MAX_EVENTS_PER_VISIT - (visitRow.n || 0));

  const statements = [];
  for (const e of list.slice(0, room)) {
    if (!e || !EVENT_TYPES.has(e.type)) continue;
    const clientAt = num(e.at, { min: now - 7 * 24 * 3600 * 1000, max: now + 60000 });
    statements.push(
      env.DB.prepare(
        'INSERT INTO events (visit_id, visitor_id, user_id, at, client_at, type, video_ref, value, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        body.visitId,
        body.visitorId,
        userId,
        // Queued (offline) batches keep their client time so the timeline stays in order.
        body.queued && clientAt ? clientAt : now,
        clientAt,
        e.type,
        str(e.videoRef, 200),
        num(e.value, { min: -1e12, max: 1e12 }),
        detailJson(e.detail)
      )
    );
  }
  const active = num(body.activeSeconds, { min: 0, max: MAX_ACTIVE_PER_BATCH, fallback: 0 });
  statements.push(
    env.DB.prepare('UPDATE visits SET last_seen_at = ?, active_seconds = active_seconds + ?, user_id = COALESCE(?, user_id) WHERE id = ?').bind(
      now,
      active,
      userId,
      body.visitId
    ),
    env.DB.prepare('UPDATE visitors SET last_seen_at = ?, user_id = COALESCE(?, user_id) WHERE id = ?').bind(now, userId, body.visitorId)
  );
  await env.DB.batch(statements);
  return json({ ok: true, stored: statements.length - 2 });
}

/** No-consent counter: no id, no IP stored. Only day, country and device class. */
export async function ping(ctx) {
  await ctx.rateLimit('t');
  const body = await readJson(ctx.request);
  const device = ['desktop', 'mobile', 'tablet'].includes(body.device) ? body.device : 'unknown';
  if (parseUserAgent(ctx.userAgent).isBot) return json({ ok: true });
  const day = new Date().toISOString().slice(0, 10);
  await ctx.env.DB.prepare(
    `INSERT INTO anon_pings (day, country, device_type, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (day, country, device_type) DO UPDATE SET count = count + 1`
  )
    .bind(day, ctx.cf.country || '', device)
    .run();
  return json({ ok: true });
}

/** Erases one visitor's analytics (or, when signed in, every visitor id linked to the account). */
export async function forgetMe(ctx) {
  await ctx.rateLimit('t');
  const { env } = ctx;
  const body = await readJson(ctx.request);
  const session = await ctx.optionalSession();
  const ids = new Set();
  if (isUuid(body.visitorId)) ids.add(body.visitorId);
  if (session) {
    const { results } = await env.DB.prepare('SELECT id FROM visitors WHERE user_id = ?').bind(session.userId).all();
    results.forEach((r) => ids.add(r.id));
  }
  if (!ids.size) throw badRequest('Nothing to delete.');
  const statements = [];
  for (const id of ids) statements.push(...visitorDeleteStatements(env, id));
  await env.DB.batch(statements);
  return json({ ok: true, visitors: ids.size });
}
