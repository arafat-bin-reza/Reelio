// localStorage helpers for small user preferences and client state. Video data itself lives in IndexedDB (see db.js).

const SETTINGS_KEY = 'vp:settings';
const LAST_VIDEO_KEY = 'vp:lastVideoId';
const SEEDED_KEY = 'vp:seededIds';
const SESSION_KEY = 'vp:session'; // { token, user } from the Worker after Google sign-in
const VISITOR_KEY = 'vp:visitorId'; // random analytics id, created only after consent
const CONSENT_KEY = 'vp:analyticsConsent'; // 'granted' | 'denied'
const QUEUE_KEY = 'vp:apiQueue'; // undelivered keepalive requests (analytics, watch heartbeats)
const QUEUE_MAX = 50;
const NOTICES_KEY = 'vp:notices'; // { [noticeId]: true } for dismissed one-time notices

const DEFAULT_SETTINGS = Object.freeze({
  volume: 1,
  muted: false,
  playbackRate: 1,
  theme: 'dark',
  uploadTarget: 'cloud', // 'cloud' | 'local'; only used when cloud upload is available
});

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage may be unavailable (private mode); ignore */
  }
}

function remove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function loadSettings() {
  const stored = read(SETTINGS_KEY, {});
  return { ...DEFAULT_SETTINGS, ...(stored && typeof stored === 'object' ? stored : {}) };
}

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  write(SETTINGS_KEY, next);
  return next;
}

export function getLastVideoId() {
  return read(LAST_VIDEO_KEY, null);
}

export function setLastVideoId(id) {
  write(LAST_VIDEO_KEY, id);
}

export function getSeededIds() {
  const ids = read(SEEDED_KEY, []);
  return new Set(Array.isArray(ids) ? ids : []);
}

export function addSeededIds(ids) {
  const set = getSeededIds();
  ids.forEach((id) => set.add(id));
  write(SEEDED_KEY, [...set]);
}

// --- One-time notices

export function isNoticeDismissed(id) {
  const notices = read(NOTICES_KEY, {});
  return !!(notices && notices[id]);
}

export function dismissNotice(id) {
  const notices = read(NOTICES_KEY, {});
  write(NOTICES_KEY, { ...(notices && typeof notices === 'object' ? notices : {}), [id]: true });
}

// --- Session (sign-in)

export function getSession() {
  const s = read(SESSION_KEY, null);
  return s && typeof s.token === 'string' ? s : null;
}

export function setSession(session) {
  if (session) write(SESSION_KEY, session);
  else remove(SESSION_KEY);
}

// --- Analytics consent and visitor id

export function getConsent() {
  const value = read(CONSENT_KEY, null);
  return value === 'granted' || value === 'denied' ? value : null;
}

export function setConsent(value) {
  write(CONSENT_KEY, value);
}

export function getVisitorId() {
  return read(VISITOR_KEY, null);
}

export function setVisitorId(id) {
  if (id) write(VISITOR_KEY, id);
  else remove(VISITOR_KEY);
}

// --- Offline queue for keepalive requests

export function loadQueue() {
  const q = read(QUEUE_KEY, []);
  return Array.isArray(q) ? q : [];
}

export function saveQueue(items) {
  if (!items.length) remove(QUEUE_KEY);
  else write(QUEUE_KEY, items.slice(-QUEUE_MAX));
}
