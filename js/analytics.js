// Visitor analytics: consent, visitor/visit ids, active time and an event queue. Everything goes to the Worker
// through api.js. Nothing is sent unless config.js has API_BASE. Before consent (or with "No thanks", Global
// Privacy Control or Do Not Track) only one anonymous counter ping per page load is sent: no id, no events.
// Other modules never import this file: app.js forwards their callbacks here.

import { getConsent, setConsent, getVisitorId, setVisitorId } from './storage.js';
import { send, request, isApiConfigured } from './api.js';
import { uuid } from './util.js';

const VISIT_KEY = 'vp:visit'; // sessionStorage: { id, lastAt }
const VISIT_IDLE_MS = 30 * 60 * 1000; // a new visit starts after 30 min without activity
const FLUSH_MS = 15000;
const FLUSH_AT = 20; // events
const MAX_BATCH = 50;
const TICK_MS = 5000;
const ACTIVE_WINDOW_MS = 60000; // counts as active if there was input or playback in the last minute
const MAX_ERRORS_PER_PAGE = 5;

const state = {
  started: false,
  visitId: null,
  queue: [],
  activeMs: 0,
  lastInputAt: Date.now(),
  playing: false,
  errors: 0,
  timers: [],
};

// ---------------------------------------------------------------------------
// Consent

export function privacySignal() {
  return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1';
}

/** 'granted' | 'denied' | null (no choice yet). GPC/DNT always count as denied. */
export function consentState() {
  if (privacySignal()) return 'denied';
  return getConsent();
}

export function needsConsentPrompt() {
  return isApiConfigured() && consentState() === null;
}

export function isTracking() {
  return isApiConfigured() && consentState() === 'granted';
}

export function setConsentChoice(granted) {
  if (!isApiConfigured()) return;
  setConsent(granted ? 'granted' : 'denied');
  if (granted) {
    start();
    track('consent', { detail: { granted: true } });
  } else {
    if (state.started) {
      track('consent', { detail: { granted: false } });
      flush();
    }
    stop();
    setVisitorId(null);
    writeVisit(null);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle

export function initAnalytics() {
  if (!isApiConfigured()) return;
  if (isTracking()) start();
  else send('/t/ping', { device: deviceClass() });
}

function start() {
  if (state.started) return;
  state.started = true;
  if (!getVisitorId()) setVisitorId(uuid());
  ensureVisit(true);

  const onInput = () => {
    state.lastInputAt = Date.now();
  };
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((type) =>
    window.addEventListener(type, onInput, { passive: true, capture: true })
  );
  state.onInput = onInput;

  state.timers.push(
    setInterval(() => {
      const now = Date.now();
      if (document.visibilityState === 'visible' && (state.playing || now - state.lastInputAt < ACTIVE_WINDOW_MS)) {
        state.activeMs += TICK_MS;
      }
    }, TICK_MS),
    setInterval(flush, FLUSH_MS)
  );
  state.onHide = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', state.onHide);
  window.addEventListener('pagehide', flush);
}

function stop() {
  if (!state.started) return;
  state.started = false;
  state.timers.forEach(clearInterval);
  state.timers = [];
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((type) =>
    window.removeEventListener(type, state.onInput, { capture: true })
  );
  document.removeEventListener('visibilitychange', state.onHide);
  window.removeEventListener('pagehide', flush);
  state.queue = [];
  state.activeMs = 0;
  state.visitId = null;
}

// ---------------------------------------------------------------------------
// Visits

function readVisit() {
  try {
    return JSON.parse(sessionStorage.getItem(VISIT_KEY) || 'null');
  } catch {
    return null;
  }
}

function writeVisit(visit) {
  try {
    if (visit) sessionStorage.setItem(VISIT_KEY, JSON.stringify(visit));
    else sessionStorage.removeItem(VISIT_KEY);
  } catch {
    /* ignore */
  }
}

/** Keeps the visit id fresh; starts a new visit (and reports it) after 30 min idle or on first load. */
function ensureVisit(pageLoad = false) {
  const now = Date.now();
  let visit = readVisit();
  const expired = !visit || now - (visit.lastAt || 0) > VISIT_IDLE_MS;
  if (expired) {
    if (state.queue.length) flush();
    visit = { id: uuid(), lastAt: now };
  }
  visit.lastAt = now;
  writeVisit(visit);
  state.visitId = visit.id;
  if (expired || pageLoad) reportVisit(expired);
  return visit.id;
}

async function reportVisit(isNew) {
  const params = new URLSearchParams(location.search);
  const utm = {};
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
    if (params.get(key)) utm[key.slice(4)] = params.get(key).slice(0, 100);
  }
  send('/t/visit', {
    visitorId: getVisitorId(),
    visitId: state.visitId,
    isNew,
    entryView: /^#video=/.test(location.hash) ? 'video' : 'library',
    referrer: document.referrer || '',
    utm,
    client: await clientInfo(),
  });
}

function deviceClass() {
  const ua = navigator.userAgent || '';
  if (navigator.userAgentData?.mobile || /Mobi|Android.+Mobile|iPhone/i.test(ua)) return 'mobile';
  if (/iPad|Tablet|Android/i.test(ua)) return 'tablet';
  return 'desktop';
}

async function clientInfo() {
  let uaData = null;
  try {
    if (navigator.userAgentData?.getHighEntropyValues) {
      uaData = await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'model', 'fullVersionList', 'mobile']);
    }
  } catch {
    /* ignore */
  }
  return {
    screen: `${screen.width}x${screen.height}`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    languages: (navigator.languages || [navigator.language]).filter(Boolean).slice(0, 5).join(','),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
    colorScheme: window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark',
    theme: document.documentElement.dataset.theme || '',
    touch: navigator.maxTouchPoints > 0,
    connection: navigator.connection?.effectiveType || '',
    standalone: window.matchMedia?.('(display-mode: standalone)').matches || false,
    webdriver: !!navigator.webdriver,
    uaData,
  };
}

// ---------------------------------------------------------------------------
// Events

/** Queues an analytics event. `detail` must be small, non-sensitive JSON. */
export function track(type, { videoRef = null, value = null, detail = null } = {}) {
  if (!isTracking()) return;
  if (!state.started) start();
  ensureVisit();
  state.queue.push({ type, at: Date.now(), videoRef, value, detail });
  if (state.queue.length >= FLUSH_AT) flush();
}

export function trackError(message, code = '') {
  if (state.errors >= MAX_ERRORS_PER_PAGE) return;
  state.errors += 1;
  track('error', { detail: { message: String(message).slice(0, 300), code: String(code).slice(0, 50) } });
}

/** Lets active-time tracking count playback without input as active. */
export function setPlaying(playing) {
  state.playing = !!playing;
}

function flush() {
  if (!state.started || !state.visitId) return;
  const activeSeconds = Math.round(state.activeMs / 1000);
  if (!state.queue.length && activeSeconds < 1) return;
  state.activeMs -= activeSeconds * 1000;
  let first = true;
  do {
    const events = state.queue.splice(0, MAX_BATCH);
    send('/t/events', { visitorId: getVisitorId(), visitId: state.visitId, activeSeconds: first ? activeSeconds : 0, events });
    first = false;
  } while (state.queue.length);
}

// ---------------------------------------------------------------------------
// Watch heartbeats (one path for watch time: POST /watch/heartbeat)

/**
 * Sends a playback heartbeat when the viewer is signed in, or is a guest who allowed analytics.
 * payload: { sessionId, videoRef, title, kind, source, position, delta, duration, ended, opened }
 */
export function watchHeartbeat(payload, { signedIn = false } = {}) {
  if (!isApiConfigured()) return;
  const tracking = isTracking();
  if (!signedIn && !tracking) return;
  send('/watch/heartbeat', {
    ...payload,
    visitorId: tracking ? getVisitorId() : null,
    visitId: tracking ? state.visitId : null,
  });
}

// ---------------------------------------------------------------------------
// Erasure

/** Deletes this browser's analytics data on the server and forgets the visitor id. */
export async function deleteMyData() {
  const visitorId = getVisitorId();
  if (isApiConfigured() && visitorId) {
    await request('/t/me', { method: 'DELETE', body: { visitorId } });
  }
  const wasTracking = state.started;
  stop();
  setVisitorId(null);
  writeVisit(null);
  if (wasTracking && isTracking()) start(); // consent is still granted: continue as a new visitor
}
