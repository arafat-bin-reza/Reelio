// /auth/google, /auth/logout, /me (GET, DELETE), /audit

import { json, readJson, badRequest, page, parseJsonField } from '../http.js';
import { verifyGoogleIdToken, createSession, isAdminEmail } from '../session.js';
import { publicUser } from '../context.js';
import { deleteVideos } from '../cloudinary.js';

export async function signIn(ctx) {
  await ctx.rateLimit('auth');
  const { env } = ctx;
  const body = await readJson(ctx.request);
  if (typeof body.credential !== 'string') throw badRequest('Missing credential.');

  let claims;
  try {
    claims = await verifyGoogleIdToken(body.credential, env.GOOGLE_CLIENT_ID);
  } catch (err) {
    await ctx.audit(null, 'login_failed', null, { reason: String(err.message).slice(0, 200) });
    throw err;
  }

  const now = Date.now();
  const admin = isAdminEmail(env, claims.email) ? 1 : 0;
  let user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(claims.sub).first();
  if (user) {
    await env.DB.prepare('UPDATE users SET email = ?, name = ?, picture = ?, is_admin = ?, last_login_at = ? WHERE id = ?')
      .bind(claims.email || null, claims.name || null, claims.picture || null, admin, now, user.id)
      .run();
  } else {
    user = { id: crypto.randomUUID() };
    await env.DB.prepare(
      'INSERT INTO users (id, google_sub, email, name, picture, is_admin, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(user.id, claims.sub, claims.email || null, claims.name || null, claims.picture || null, admin, now, now)
      .run();
  }
  user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  await ctx.audit(user.id, 'login');
  return json({ token: await createSession(env, user), user: publicUser(env, user) });
}

export async function signOut(ctx) {
  const session = await ctx.optionalSession();
  if (session) await ctx.audit(session.userId, 'logout');
  return json({ ok: true });
}

export async function me(ctx) {
  const user = await ctx.requireUser();
  return json(publicUser(ctx.env, user));
}

/** Deletes the account: Cloudinary files, videos, watch data, analytics linked to the user, and the user row. */
export async function deleteMe(ctx) {
  const { env } = ctx;
  const user = await ctx.requireUser();
  const { results: cloud } = await env.DB.prepare(
    "SELECT public_id FROM videos WHERE user_id = ? AND public_id IS NOT NULL AND status != 'deleted'"
  )
    .bind(user.id)
    .all();
  if (cloud.length) await deleteVideos(env, cloud.map((r) => r.public_id));

  const owner = `u:${user.id}`;
  const { results: visitors } = await env.DB.prepare('SELECT id FROM visitors WHERE user_id = ?').bind(user.id).all();
  const statements = [
    env.DB.prepare('DELETE FROM videos WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM watch_progress WHERE owner = ?').bind(owner),
    env.DB.prepare('DELETE FROM watch_sessions WHERE owner = ? OR user_id = ?').bind(owner, user.id),
    env.DB.prepare('DELETE FROM events WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM visits WHERE user_id = ?').bind(user.id),
  ];
  for (const v of visitors) statements.push(...visitorDeleteStatements(env, v.id));
  // Erasure is the one case where audit rows are removed (they contain titles and the user id).
  statements.push(env.DB.prepare('DELETE FROM audit_log WHERE user_id = ?').bind(user.id));
  statements.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id));
  await env.DB.batch(statements);
  // Keep a minimal trace that the account existed and was deleted (no personal data).
  await ctx.audit(null, 'account_deleted', user.id, { cloudFiles: cloud.length });
  return json({ ok: true });
}

export function visitorDeleteStatements(env, visitorId) {
  const owner = `v:${visitorId}`;
  return [
    env.DB.prepare('DELETE FROM events WHERE visitor_id = ?').bind(visitorId),
    env.DB.prepare('DELETE FROM watch_sessions WHERE owner = ?').bind(owner),
    // Signed-in viewings are account history, not analytics: keep them but drop the link to the visitor.
    env.DB.prepare('UPDATE watch_sessions SET visitor_id = NULL, visit_id = NULL WHERE visitor_id = ?').bind(visitorId),
    env.DB.prepare('DELETE FROM watch_progress WHERE owner = ?').bind(owner),
    env.DB.prepare('DELETE FROM visits WHERE visitor_id = ?').bind(visitorId),
    env.DB.prepare('DELETE FROM visitors WHERE id = ?').bind(visitorId),
  ];
}

/** The user's own audit entries, or (admins, ?all=1) everyone's. */
export async function auditLog(ctx) {
  const { env, url } = ctx;
  const all = url.searchParams.get('all') === '1';
  const user = all ? await ctx.requireAdmin() : await ctx.requireUser();
  const { limit, offset, next } = page(url, 50);
  const stmt = all
    ? env.DB.prepare(
        'SELECT a.*, u.email AS user_email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?'
      ).bind(limit + 1, offset)
    : env.DB.prepare('SELECT * FROM audit_log WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ? OFFSET ?').bind(user.id, limit + 1, offset);
  const { results } = await stmt.all();
  return json({
    items: results.slice(0, limit).map((r) => ({
      at: r.at,
      action: r.action,
      targetId: r.target_id,
      detail: parseJsonField(r.detail_json),
      country: r.country,
      userId: r.user_id,
      userEmail: r.user_email || null,
    })),
    nextCursor: next(results),
  });
}
