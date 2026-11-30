// Google ID token verification (RS256 against Google's JWKS) and Reelio session tokens (HS256, 30 days).
// WebCrypto only; no dependencies.

import { unauthorized, forbidden } from './http.js';

const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const SESSION_TTL_S = 30 * 24 * 3600;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const jsonPart = (part) => JSON.parse(dec.decode(b64urlDecode(part)));

// ---------------------------------------------------------------------------
// Google

let jwksCache = { keys: null, expires: 0 };

async function googleKeys(forceRefresh = false) {
  if (!forceRefresh && jwksCache.keys && Date.now() < jwksCache.expires) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS);
  if (!res.ok) throw new Error(`Google JWKS HTTP ${res.status}`);
  const { keys } = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '')?.[1]) || 3600;
  jwksCache = { keys, expires: Date.now() + maxAge * 1000 };
  return keys;
}

/** Verifies a Google ID token and returns its claims. Throws 401 on any problem. */
export async function verifyGoogleIdToken(token, clientId) {
  if (!clientId) throw forbidden('Sign-in is not configured on the server (GOOGLE_CLIENT_ID).');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw unauthorized('Invalid Google credential.');
  let header;
  let claims;
  try {
    header = jsonPart(parts[0]);
    claims = jsonPart(parts[1]);
  } catch {
    throw unauthorized('Invalid Google credential.');
  }
  if (header.alg !== 'RS256' || !header.kid) throw unauthorized('Invalid Google credential.');

  let jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid); // keys rotated
  if (!jwk) throw unauthorized('Unknown Google signing key.');

  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw unauthorized('Invalid Google credential signature.');

  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== clientId) throw unauthorized('Google credential was issued for another app.');
  if (!GOOGLE_ISSUERS.includes(claims.iss)) throw unauthorized('Invalid Google credential issuer.');
  if (!claims.exp || claims.exp < now - 60) throw unauthorized('Google credential expired.');
  if (claims.email && claims.email_verified === false) throw unauthorized('Google email is not verified.');
  return claims;
}

// ---------------------------------------------------------------------------
// Sessions

async function hmacKey(secret) {
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET is missing or shorter than 32 characters.');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function createSession(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64urlEncode(enc.encode(JSON.stringify({ sub: user.id, email: user.email || '', iat: now, exp: now + SESSION_TTL_S })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env.SESSION_SECRET), enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64urlEncode(sig)}`;
}

/** Returns { userId, email } for a valid Bearer session, null when absent. Throws 401 when present but invalid. */
export async function readSession(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const parts = auth.slice(7).trim().split('.');
  if (parts.length !== 3) throw unauthorized('Invalid session. Sign in again.');
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(env.SESSION_SECRET), b64urlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  } catch {
    ok = false;
  }
  if (!ok) throw unauthorized('Invalid session. Sign in again.');
  const claims = jsonPart(parts[1]);
  if (!claims.exp || claims.exp < Math.floor(Date.now() / 1000)) throw unauthorized('Session expired. Sign in again.');
  return { userId: claims.sub, email: claims.email || '' };
}

export function isAdminEmail(env, email) {
  if (!email) return false;
  const admins = String(env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return admins.includes(String(email).toLowerCase());
}
