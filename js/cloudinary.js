// Cloudinary: video upload (unsigned preset, or parameters signed by the Worker), delete-by-token, delivery and
// thumbnail URLs, and tag listing for default videos. No API secret is ever used or stored here.
// Uploads use XMLHttpRequest (fetch has no upload progress) and are chunked above CLOUDINARY.chunkBytes.
// Must stay free of imports from player.js / library.js / upload.js.

import { CLOUDINARY, isCloudConfigured } from './config.js';
import { uuid, formatBytes } from './util.js';

const MIN_CHUNK_BYTES = 5 * 1024 * 1024; // Cloudinary rejects smaller non-final chunks
const MAX_RETRIES = 2; // per request, for network errors, 5xx and 429
// delete_by_token works for 10 minutes after upload; stop offering it a little earlier.
const DELETE_TOKEN_TTL_MS = 9.5 * 60 * 1000;

export class CloudUploadError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'CloudUploadError';
    this.status = status;
    this.retryable = retryable;
  }
}

const apiBase = () => `https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY.cloudName)}`;

const abortError = () => new DOMException('Upload cancelled.', 'AbortError');

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One POST to the video upload endpoint. Resolves the parsed JSON response. */
function send({ body, headers = {}, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${apiBase()}/video/upload`);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);

    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn, value) => {
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded);
    };
    xhr.onload = () => {
      const json = parseJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300 && json) return finish(resolve, json);
      const message = json?.error?.message || `Cloudinary returned HTTP ${xhr.status}.`;
      finish(reject, new CloudUploadError(message, { status: xhr.status, retryable: xhr.status >= 500 || xhr.status === 429 }));
    };
    xhr.onerror = () => finish(reject, new CloudUploadError('Network error while uploading.', { retryable: true }));
    xhr.onabort = () => finish(reject, abortError());
    xhr.send(body);
  });
}

async function sendWithRetry(makeBody, { signal, ...opts }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send({ ...opts, signal, body: makeBody() });
    } catch (err) {
      if (err.name === 'AbortError' || !err.retryable || attempt >= MAX_RETRIES) throw err;
      await sleep(1000 * 2 ** attempt, signal);
    }
  }
}

/**
 * Uploads a video File/Blob. onProgress(fraction 0..1) is called as bytes are sent; abort with `signal`.
 * Without `signed`, the unsigned preset from config.js is used. With `signed` (from the Worker's
 * POST /uploads/sign: { apiKey, timestamp, signature, params }), the signed parameters are sent instead;
 * `params` holds exactly the extra fields that were signed (asset_folder, public_id, ...).
 * Resolves { url, publicId, duration, bytes, format, width, height, deleteToken, deleteTokenExpires }.
 * Rejects with CloudUploadError, or a DOMException named 'AbortError' when cancelled.
 */
export async function uploadToCloudinary(file, { onProgress, signal, signed = null } = {}) {
  if (!signed && !isCloudConfigured()) throw new CloudUploadError('Cloud upload is not configured.');
  const total = file.size;
  if (total > CLOUDINARY.maxBytes) {
    throw new CloudUploadError(`File is larger than the ${formatBytes(CLOUDINARY.maxBytes)} cloud upload limit.`);
  }

  const name = file.name || 'video';
  const chunkBytes = Math.max(MIN_CHUNK_BYTES, CLOUDINARY.chunkBytes);
  const report = (sent) => onProgress?.(total ? Math.min(1, sent / total) : 0);
  const form = (blob) => {
    const body = new FormData();
    body.append('file', blob, name);
    if (signed) {
      body.append('api_key', signed.apiKey);
      body.append('timestamp', String(signed.timestamp));
      body.append('signature', signed.signature);
      for (const [key, value] of Object.entries(signed.params || {})) body.append(key, String(value));
    } else {
      body.append('upload_preset', CLOUDINARY.uploadPreset);
    }
    return body;
  };

  let result;
  if (total <= chunkBytes) {
    result = await sendWithRetry(() => form(file), { signal, onProgress: report });
  } else {
    // Chunked upload: same X-Unique-Upload-Id for every chunk; the last chunk's response is the final result.
    const uploadId = uuid();
    for (let start = 0; start < total; start += chunkBytes) {
      const end = Math.min(start + chunkBytes, total);
      result = await sendWithRetry(() => form(file.slice(start, end)), {
        signal,
        headers: { 'X-Unique-Upload-Id': uploadId, 'Content-Range': `bytes ${start}-${end - 1}/${total}` },
        onProgress: (loaded) => report(start + loaded),
      });
    }
  }

  if (!result?.secure_url || !result.public_id) {
    throw new CloudUploadError('Cloudinary did not return a video URL.');
  }
  report(total);
  return {
    url: result.secure_url,
    publicId: result.public_id,
    duration: Number.isFinite(result.duration) ? result.duration : null,
    bytes: Number.isFinite(result.bytes) ? result.bytes : total,
    format: result.format || null,
    width: result.width || null,
    height: result.height || null,
    deleteToken: result.delete_token || null,
    deleteTokenExpires: result.delete_token ? Date.now() + DELETE_TOKEN_TTL_MS : null,
  };
}

const encodePath = (publicId) => String(publicId).split('/').map(encodeURIComponent).join('/');
const deliveryBase = () => `https://res.cloudinary.com/${encodeURIComponent(CLOUDINARY.cloudName)}/video`;

/** Thumbnail image URL for an uploaded video (a frame at 1 s, via CLOUDINARY.thumbnailTransformation). */
export function thumbnailUrl(publicId) {
  return `${deliveryBase()}/upload/${CLOUDINARY.thumbnailTransformation}/${encodePath(publicId)}.jpg`;
}

/** Playable URL for a video by public id (used for library.json entries that give only `cloudinary`). */
export function deliveryUrl(publicId, format = 'mp4') {
  return `${deliveryBase()}/upload/${encodePath(publicId)}.${encodeURIComponent(format || 'mp4')}`;
}

/** Turns a public id into a seed id: `cloudinary-<publicId>` with `/` replaced by `-`. */
export function seedIdFor(publicId) {
  return `cloudinary-${String(publicId).replace(/\//g, '-')}`;
}

/**
 * Lists videos carrying `tag` via Cloudinary's client-side resource list
 * (res.cloudinary.com/<cloud>/video/list/<tag>.json; needs "Resource list" unrestricted).
 * Resolves [{ publicId, format, duration, caption, createdAt }] sorted oldest first. Never rejects:
 * any failure (list disabled → 404, offline, bad JSON) resolves [] and logs a warning.
 */
export async function listByTag(tag) {
  if (!tag) return [];
  try {
    const res = await fetch(`${deliveryBase()}/list/${encodeURIComponent(tag)}.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const items = Array.isArray(json?.resources) ? json.resources : [];
    return items
      .filter((r) => r && typeof r.public_id === 'string')
      .map((r) => ({
        publicId: r.public_id,
        format: r.format || 'mp4',
        duration: Number.isFinite(r.duration) ? r.duration : null,
        caption: r.context?.custom?.caption || r.context?.custom?.alt || null,
        createdAt: Date.parse(r.created_at) || 0,
      }))
      .sort((a, b) => a.createdAt - b.createdAt);
  } catch (err) {
    console.warn(`Could not list Cloudinary videos tagged "${tag}":`, err);
    return [];
  }
}

/** True while a record's delete token can still remove the file from Cloudinary. */
export function canDeleteFromCloud(cloud) {
  return !!cloud?.deleteToken && Number.isFinite(cloud.deleteTokenExpires) && Date.now() < cloud.deleteTokenExpires;
}

/** Deletes an uploaded file with its delete token (only valid ~10 minutes after upload). Throws on failure. */
export async function deleteByToken(token) {
  const body = new FormData();
  body.append('token', token);
  let res;
  try {
    res = await fetch(`${apiBase()}/delete_by_token`, { method: 'POST', body });
  } catch {
    throw new CloudUploadError('Network error while deleting from the cloud.', { retryable: true });
  }
  const json = parseJson(await res.text());
  if (!res.ok || json?.result !== 'ok') {
    throw new CloudUploadError(json?.error?.message || `Cloud delete failed (HTTP ${res.status}).`, { status: res.status });
  }
}
