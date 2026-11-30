// Cloudinary server-side helpers: upload signatures, Admin API resource lookup, and deletes.
// Uses CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY (vars) and CLOUDINARY_API_SECRET (secret).

import { HttpError } from './http.js';

const ALLOWED_FORMATS = 'mp4,webm,mov,m4v,ogv';

function config(env) {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new HttpError(503, 'cloud_not_configured', 'Cloud uploads are not configured on the server.');
  }
  return { cloud: env.CLOUDINARY_CLOUD_NAME, key: env.CLOUDINARY_API_KEY, secret: env.CLOUDINARY_API_SECRET };
}

async function sha1Hex(text) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Cloudinary signature: SHA-1 of the alphabetically sorted "key=value" pairs joined with "&", plus the secret. */
export async function signParams(params, secret) {
  const toSign = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return sha1Hex(toSign + secret);
}

/** Parameters for one signed upload. The client sends `params` unchanged with api_key, timestamp and signature. */
export async function uploadSignature(env, { userId, videoId }) {
  const { key, secret } = config(env);
  const timestamp = Math.floor(Date.now() / 1000);
  const params = {
    allowed_formats: ALLOWED_FORMATS,
    asset_folder: `reelio/${userId}`,
    public_id: `reelio/${userId}/${videoId}`,
  };
  const signature = await signParams({ ...params, timestamp }, secret);
  return { apiKey: key, timestamp, signature, params };
}

export const expectedPublicId = (userId, videoId) => `reelio/${userId}/${videoId}`;

const basicAuth = ({ key, secret }) => `Basic ${btoa(`${key}:${secret}`)}`;

/** Admin API: the stored resource, or null when it does not exist. */
export async function getVideoResource(env, publicId) {
  const cfg = config(env);
  const path = publicId.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloud}/resources/video/upload/${path}`, {
    headers: { Authorization: basicAuth(cfg) },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, 'cloudinary_error', `Cloudinary Admin API returned HTTP ${res.status}.`);
  return res.json();
}

/** Deletes one video (signed Upload API destroy). Resolves true when deleted or already gone. */
export async function destroyVideo(env, publicId) {
  const cfg = config(env);
  const timestamp = Math.floor(Date.now() / 1000);
  const params = { invalidate: 'true', public_id: publicId, timestamp };
  const body = new FormData();
  for (const [k, v] of Object.entries(params)) body.append(k, String(v));
  body.append('api_key', cfg.key);
  body.append('signature', await signParams(params, cfg.secret));
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloud}/video/destroy`, { method: 'POST', body });
  const json = await res.json().catch(() => ({}));
  return res.ok && (json.result === 'ok' || json.result === 'not found');
}

/** Deletes many videos (Admin API, up to 100 public ids per call). */
export async function deleteVideos(env, publicIds) {
  const cfg = config(env);
  for (let i = 0; i < publicIds.length; i += 100) {
    const qs = publicIds
      .slice(i, i + 100)
      .map((id) => `public_ids[]=${encodeURIComponent(id)}`)
      .join('&');
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloud}/resources/video/upload?${qs}&invalidate=true`, {
      method: 'DELETE',
      headers: { Authorization: basicAuth(cfg) },
    });
    if (!res.ok) throw new HttpError(502, 'cloudinary_error', `Cloudinary delete returned HTTP ${res.status}.`);
  }
}

export function thumbnailFor(env, publicId) {
  const path = publicId.split('/').map(encodeURIComponent).join('/');
  return `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/video/upload/so_1,w_480,c_fill/${path}.jpg`;
}
