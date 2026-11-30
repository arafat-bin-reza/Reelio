// JSON responses, errors, CORS, body parsing and small validation helpers.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message, code = 'bad_request') => new HttpError(400, code, message);
export const unauthorized = (message = 'Sign in required.') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'Not allowed.') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found.') => new HttpError(404, 'not_found', message);

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

export function errorResponse(err) {
  const status = err instanceof HttpError ? err.status : 500;
  const code = err instanceof HttpError ? err.code : 'internal';
  const message = err instanceof HttpError ? err.message : 'Something went wrong on the server.';
  if (!(err instanceof HttpError)) console.error(err?.stack || err);
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// ---------------------------------------------------------------------------
// CORS

function originAllowed(env, origin) {
  if (!origin) return false;
  const list = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.some((entry) => {
    if (entry === origin) return true;
    if (entry.endsWith(':*')) return origin.startsWith(entry.slice(0, -1)) && /^\d+$/.test(origin.slice(entry.length - 1));
    return false;
  });
}

/** Returns CORS headers for an allowed Origin, null for a disallowed one, {} when there is no Origin (curl). */
export function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  if (!originAllowed(env, origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function withHeaders(response, headers) {
  const res = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers || {})) res.headers.set(k, v);
  return res;
}

// ---------------------------------------------------------------------------
// Body and validation

const MAX_BODY = 64 * 1024;

export async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'too_large', 'Request body too large.');
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw badRequest('Invalid JSON body.');
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Short identifier-ish strings (record ids, seed ids like youtube-xxxx). */
export function ref(value, field = 'id', max = 200) {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw badRequest(`Invalid ${field}.`);
  }
  return value;
}

export function str(value, max = 200, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).replace(/[\u0000-\u001f]/g, ' ').slice(0, max);
}

export function num(value, { min = -Infinity, max = Infinity, fallback = null } = {}) {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** JSON-encodes small detail objects, dropping anything over `max` bytes. */
export function detailJson(detail, max = 2048) {
  if (detail === null || detail === undefined) return null;
  try {
    const text = JSON.stringify(detail);
    return text.length <= max ? text : JSON.stringify({ truncated: true });
  } catch {
    return null;
  }
}

/** Offset-based pagination: `cursor` is the offset of the next page. */
export function page(url, defaultLimit = 50, maxLimit = 200) {
  const limit = Math.min(maxLimit, Math.max(1, Number(url.searchParams.get('limit')) || defaultLimit));
  const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
  return { limit, offset, next: (rows) => (rows.length > limit ? String(offset + limit) : null) };
}

export function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0].trim() || '';
}

export function parseJsonField(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
