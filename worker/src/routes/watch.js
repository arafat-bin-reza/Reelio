// /watch/heartbeat, /watch/progress, /history/watch, /history/uploads

import { json, readJson, badRequest, isUuid, ref, str, num, page } from '../http.js';

const MAX_SLACK_S = 5;

/**
 * One heartbeat per minute of playback, plus open/pause/end/close/hidden. The owner is the signed-in user, or
 * the guest's visitor id (only sent by the client after analytics consent). The server caps `delta` at
 * elapsed × 2 + 5 s since the session's previous beat, so watch time cannot be inflated.
 */
export async function heartbeat(ctx) {
  await ctx.rateLimit('watch');
  const { env } = ctx;
  const session = await ctx.optionalSession();
  const body = await readJson(ctx.request);

  if (!isUuid(body.sessionId)) throw badRequest('Invalid sessionId.');
  const videoRef = ref(body.videoRef, 'videoRef');
  const kind = body.kind === 'embed' ? 'embed' : 'video';
  const visitorId = isUuid(body.visitorId) ? body.visitorId : null;
  const visitId = isUuid(body.visitId) ? body.visitId : null;
  const userId = session?.userId || null;
  if (!userId && !visitorId) throw badRequest('A session or visitor id is required.');
  if (!userId) {
    // Guest heartbeats need a known (consented) visitor.
    const known = await env.DB.prepare('SELECT 1 FROM visitors WHERE id = ?').bind(visitorId).first();
    if (!known) throw badRequest('Unknown visitor.');
  }
  const owner = userId ? `u:${userId}` : `v:${visitorId}`;

  const now = Date.now();
  const title = str(body.title, 200);
  const source = str(body.source, 20);
  const position = num(body.position, { min: 0, max: 1e6, fallback: 0 });
  const duration = num(body.duration, { min: 0, max: 1e6 });
  const ended = !!body.ended;

  const existing = await env.DB.prepare('SELECT * FROM watch_sessions WHERE id = ?').bind(body.sessionId).first();
  if (existing && existing.owner !== owner) throw badRequest('Session belongs to someone else.');

  const sinceLast = existing ? (now - existing.last_beat_at) / 1000 : 0;
  const cap = existing ? sinceLast * 2 + MAX_SLACK_S : MAX_SLACK_S;
  const delta = kind === 'embed' ? 0 : num(body.delta, { min: 0, max: cap, fallback: 0 });
  const completed = ended || (duration && position >= duration * 0.9) ? 1 : 0;
  const isOpen = !existing;

  const statements = [];
  if (existing) {
    statements.push(
      env.DB.prepare(
        `UPDATE watch_sessions SET last_beat_at = ?, watched_seconds = watched_seconds + ?, last_position = ?,
           max_position = MAX(COALESCE(max_position, 0), ?), duration = COALESCE(?, duration), completed = MAX(completed, ?),
           user_id = COALESCE(user_id, ?) WHERE id = ?`
      ).bind(now, delta, position, position, duration, completed, userId, body.sessionId)
    );
  } else {
    statements.push(
      env.DB.prepare(
        `INSERT INTO watch_sessions (id, owner, user_id, visitor_id, visit_id, video_ref, title, source, kind, started_at, last_beat_at,
           watched_seconds, last_position, max_position, duration, completed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(body.sessionId, owner, userId, visitorId, visitId, videoRef, title, source, kind, now, now, delta, position, position, duration, completed)
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO watch_progress (owner, user_id, visitor_id, video_ref, title, kind, last_position, duration, watched_seconds, play_count,
         completed, first_watched_at, last_watched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner, video_ref) DO UPDATE SET
         title = COALESCE(excluded.title, title),
         last_position = CASE WHEN ? THEN 0 ELSE excluded.last_position END,
         duration = COALESCE(excluded.duration, duration),
         watched_seconds = watched_seconds + excluded.watched_seconds,
         play_count = play_count + excluded.play_count,
         completed = MAX(completed, excluded.completed),
         last_watched_at = excluded.last_watched_at`
    ).bind(
      owner,
      userId,
      visitorId,
      videoRef,
      title,
      kind,
      ended ? 0 : position,
      duration,
      delta,
      isOpen ? 1 : 0,
      completed,
      now,
      now,
      ended ? 1 : 0
    )
  );
  await env.DB.batch(statements);
  return json({ ok: true, counted: delta });
}

export async function progress(ctx) {
  const user = await ctx.requireUser();
  const { limit, offset, next } = page(ctx.url, 200, 500);
  const { results } = await ctx.env.DB.prepare(
    'SELECT video_ref, last_position, last_watched_at FROM watch_progress WHERE owner = ? ORDER BY last_watched_at DESC LIMIT ? OFFSET ?'
  )
    .bind(`u:${user.id}`, limit + 1, offset)
    .all();
  return json({
    items: results.slice(0, limit).map((r) => ({ videoRef: r.video_ref, lastPosition: r.last_position, lastWatchedAt: r.last_watched_at })),
    nextCursor: next(results),
  });
}

export async function watchHistory(ctx) {
  const user = await ctx.requireUser();
  const { limit, offset, next } = page(ctx.url, 50);
  const { results } = await ctx.env.DB.prepare('SELECT * FROM watch_progress WHERE owner = ? ORDER BY last_watched_at DESC LIMIT ? OFFSET ?')
    .bind(`u:${user.id}`, limit + 1, offset)
    .all();
  return json({
    items: results.slice(0, limit).map((r) => ({
      videoRef: r.video_ref,
      title: r.title,
      kind: r.kind,
      watchedSeconds: r.watched_seconds,
      lastPosition: r.last_position,
      duration: r.duration,
      playCount: r.play_count,
      completed: !!r.completed,
      lastWatchedAt: r.last_watched_at,
    })),
    nextCursor: next(results),
  });
}

export async function uploadHistory(ctx) {
  const user = await ctx.requireUser();
  const { limit, offset, next } = page(ctx.url, 50);
  const { results } = await ctx.env.DB.prepare('SELECT * FROM videos WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
    .bind(user.id, limit + 1, offset)
    .all();
  return json({
    items: results.slice(0, limit).map((r) => ({
      id: r.id,
      title: r.title,
      source: r.source,
      status: r.status,
      size: r.size,
      duration: r.duration,
      error: r.error,
      createdAt: r.created_at,
    })),
    nextCursor: next(results),
  });
}
