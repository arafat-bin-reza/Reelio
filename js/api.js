// The ONLY module that sends requests to the Cloudflare Worker (config.js → API_BASE).
// Responses are JSON { data } or { error: { code, message } }. The session token from sign-in (storage.js)
// is sent as a Bearer header. `send()` is fire-and-forget with keepalive and an offline queue, used for
// analytics and watch heartbeats so they survive page unloads and short network drops.

import { API_BASE, isApiConfigured } from './config.js';
import { getSession, setSession, loadQueue, saveQueue } from './storage.js';

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', retryable = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

let onUnauthorized = () => {};

export function initApi(options = {}) {
  onUnauthorized = options.onUnauthorized || onUnauthorized;
  if (!isApiConfigured()) return;
  window.addEventListener('online', flushQueue);
  flushQueue();
}

export { isApiConfigured };

/** JSON request. Resolves `data`; rejects with ApiError. */
export async function request(path, { method = 'GET', body, auth = true, keepalive = false, signal } = {}) {
  if (!isApiConfigured()) throw new ApiError('The server is not configured.');
  const headers = {};
  const token = auth ? getSession()?.token : null;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      keepalive,
      signal,
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError('Could not reach the server. Check your connection.', { retryable: true });
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    /* empty or non-JSON body */
  }

  if (res.status === 401 && token) {
    setSession(null);
    onUnauthorized();
  }
  if (!res.ok) {
    const message = json?.error?.message || `Server error (HTTP ${res.status}).`;
    throw new ApiError(message, {
      status: res.status,
      code: json?.error?.code || '',
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  return json?.data;
}

/** Authenticated GET of a non-JSON resource (e.g. CSV export). Resolves a Blob. */
export async function download(path) {
  if (!isApiConfigured()) throw new ApiError('The server is not configured.');
  const token = getSession()?.token;
  const res = await fetch(`${API_BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new ApiError(json?.error?.message || `Server error (HTTP ${res.status}).`, { status: res.status });
  }
  return res.blob();
}

/** Fire-and-forget POST with keepalive. Undelivered requests are queued and retried later. */
export function send(path, body) {
  if (!isApiConfigured()) return;
  request(path, { method: 'POST', body, keepalive: true }).catch((err) => {
    if (err.retryable) enqueue({ path, body });
  });
}

function enqueue(item) {
  const queue = loadQueue();
  queue.push({ ...item, queuedAt: Date.now() });
  saveQueue(queue);
}

let flushing = false;
async function flushQueue() {
  if (flushing || !navigator.onLine) return;
  const queue = loadQueue();
  if (!queue.length) return;
  flushing = true;
  saveQueue([]);
  const failed = [];
  for (const item of queue) {
    // Drop items older than a day; the server would reject or distort them.
    if (Date.now() - (item.queuedAt || 0) > 24 * 3600 * 1000) continue;
    try {
      await request(item.path, { method: 'POST', body: { ...item.body, queued: true } });
    } catch (err) {
      if (err.retryable) failed.push(item);
    }
  }
  if (failed.length) saveQueue([...failed, ...loadQueue()]);
  flushing = false;
}
