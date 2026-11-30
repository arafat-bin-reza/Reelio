// Per-request context: session lookup, current user, admin check, audit writes, rate limiting.

import { readSession, isAdminEmail } from './session.js';
import { unauthorized, forbidden, HttpError, clientIp, detailJson } from './http.js';

export function createContext(request, env, executionCtx) {
  const url = new URL(request.url);
  let sessionPromise = null;
  const ctx = {
    request,
    env,
    url,
    cf: request.cf || {},
    ip: clientIp(request),
    userAgent: (request.headers.get('User-Agent') || '').slice(0, 500),
    waitUntil: (p) => executionCtx?.waitUntil?.(p),

    /** { userId, email } or null. Throws 401 for an invalid token. */
    session() {
      if (!sessionPromise) sessionPromise = readSession(request, env);
      return sessionPromise;
    },

    /** Like session(), but an invalid token counts as signed out (for open endpoints). */
    async optionalSession() {
      try {
        return await ctx.session();
      } catch {
        return null;
      }
    },

    async requireUser() {
      const s = await ctx.session();
      if (!s) throw unauthorized();
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(s.userId).first();
      if (!user) throw unauthorized('Account not found. Sign in again.');
      return user;
    },

    async requireAdmin() {
      const user = await ctx.requireUser();
      if (!isAdminEmail(env, user.email)) throw forbidden('Admins only.');
      return user;
    },

    /** Inserts an audit row (INSERT only; the log has no update or delete routes). */
    audit(userId, action, targetId = null, detail = null) {
      return env.DB.prepare(
        'INSERT INTO audit_log (at, user_id, action, target_id, detail_json, country, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(Date.now(), userId, action, targetId, detailJson(detail), ctx.cf.country || null, ctx.userAgent || null)
        .run();
    },

    /** Per-IP rate limit; a no-op when the RATE_LIMITER binding is not configured. */
    async rateLimit(bucket) {
      if (!env.RATE_LIMITER?.limit) return;
      const { success } = await env.RATE_LIMITER.limit({ key: `${bucket}:${ctx.ip || 'unknown'}` });
      if (!success) throw new HttpError(429, 'rate_limited', 'Too many requests. Try again in a minute.');
    },
  };
  return ctx;
}

export function publicUser(env, user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    picture: user.picture,
    isAdmin: isAdminEmail(env, user.email),
  };
}
