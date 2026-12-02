// Entry point: wires modules together, seeds bundled videos, handles theme, storage meter, hash routing,
// and (when config.js enables them) cloud uploads, sign-in and library sync, analytics consent and history.

import { openDB, getAllVideos, addVideo, putVideo, updateVideo, deleteVideo } from './db.js';
import { loadSettings, saveSettings, getSeededIds, addSeededIds, isNoticeDismissed, dismissNotice } from './storage.js';
import { initLibrary, refreshLibrary, getVideoById, getVideos } from './library.js';
import { initPlayer, openVideo, closePlayer, isOpen as playerIsOpen } from './player.js';
import { initUpload, refreshUploadTarget } from './upload.js';
import { initUrlDialog, parseVideoUrl, makeEmbed, embedThumbnail } from './online.js';
import { toast, confirmDialog, closeOnBackdropClick, wireCloseButtons } from './ui.js';
import { formatBytes, escapeHtml, $ } from './util.js';
import { CLOUD_ENABLED, CLOUDINARY, isCloudConfigured, isCloudListEnabled, isAuthConfigured, isApiConfigured } from './config.js';
import { uploadToCloudinary, deliveryUrl, thumbnailUrl, listByTag, seedIdFor } from './cloudinary.js';
import { initApi, request } from './api.js';
import { initAuth, renderSignInButton, signOut, deleteAccount, getUser, isSignedIn } from './auth.js';
import {
  initAnalytics,
  track,
  trackError,
  setPlaying,
  watchHeartbeat,
  needsConsentPrompt,
  consentState,
  privacySignal,
  setConsentChoice,
  deleteMyData,
} from './analytics.js';
import { initHistory, openHistory } from './history.js';

const SEED_URL = './data/library.json';

// ---------------------------------------------------------------------------
// Theme

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function initTheme() {
  applyTheme(loadSettings().theme);
  $('#btn-theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
    saveSettings({ theme: next });
  });
}

// ---------------------------------------------------------------------------
// Seed bundled videos from data/library.json (once per id, so user deletions stick),
// plus optional Cloudinary videos carrying CLOUDINARY.defaultTag.

/** Inserts seed entries not seen before in this browser. Returns the number added. */
async function seedEntries(entries) {
  const seeded = getSeededIds();
  const existing = new Set((await getAllVideos()).map((v) => v.id));
  const base = Date.now() - entries.length * 1000;
  let added = 0;

  for (const [i, entry] of entries.entries()) {
    if (!entry?.id || (!entry.url && !entry.cloudinary) || seeded.has(entry.id) || existing.has(entry.id)) continue;

    // `cloudinary: "<publicId>"` is a shortcut for a Cloudinary-hosted file: url and thumbnail are derived from it.
    const url = entry.url || deliveryUrl(entry.cloudinary, entry.format);
    // Seed entries may be direct files (absolute or relative like ./assets/videos/clip.mp4)
    // or links to any supported embed provider. Embed links play in the iframe player like "online" videos do.
    const embed = makeEmbed(parseVideoUrl(url));

    const record = {
      id: entry.id,
      title: entry.title || entry.id,
      source: 'bundled',
      url,
      embed,
      blob: null,
      mimeType: embed ? null : entry.mimeType || null,
      size: null,
      duration: Number.isFinite(entry.duration) ? entry.duration : null,
      thumbnail: entry.thumbnail || (embed ? embedThumbnail(embed) : entry.cloudinary ? thumbnailUrl(entry.cloudinary) : null),
      addedAt: base + i * 1000, // keep the order as "oldest first"
      lastPosition: 0,
    };
    try {
      await addVideo(record);
      added += 1;
    } catch (err) {
      console.warn('Seed insert failed for', entry.id, err);
    }
  }
  // Remember every seed id, even ones that already existed, so they are never re-added.
  addSeededIds(entries.map((e) => e?.id).filter(Boolean));
  return added;
}

let seedJsonIds = new Set();

async function seedLibrary() {
  let entries;
  try {
    const res = await fetch(SEED_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    entries = await res.json();
  } catch (err) {
    console.warn('Could not load seed library:', err);
    return;
  }
  if (!Array.isArray(entries)) return;
  seedJsonIds = new Set(entries.map((e) => e?.id).filter(Boolean));
  await seedEntries(entries);
}

/** Cloudinary tag pass. Runs after the first render so a slow list never delays startup. */
async function seedFromCloudinaryTag() {
  if (!isCloudListEnabled()) return;
  const items = await listByTag(CLOUDINARY.defaultTag);
  const entries = items
    .map((item) => ({
      id: seedIdFor(item.publicId),
      title: item.caption || item.publicId.split('/').pop(),
      cloudinary: item.publicId,
      format: item.format,
      duration: item.duration,
    }))
    .filter((entry) => !seedJsonIds.has(entry.id));
  if (entries.length && (await seedEntries(entries))) await refreshLibrary();
}

// ---------------------------------------------------------------------------
// Storage meter

/** Whether the browser promised not to evict this site's storage. Unknown (no API) counts as persisted. */
async function storagePersisted() {
  try {
    return navigator.storage?.persisted ? await navigator.storage.persisted() : true;
  } catch {
    return true;
  }
}

async function updateStorageMeter(videos = getVideos()) {
  const label = $('#storage-label');
  label.title = '';
  if (!navigator.storage?.estimate) {
    label.textContent = '';
    return;
  }
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    let text = quota
      ? `Storage: ${formatBytes(usage)} of ~${formatBytes(quota)} (${(usage / quota) * 100 < 1 ? '<1' : Math.round((usage / quota) * 100)}%)`
      : `Storage used: ${formatBytes(usage)}`;
    if (videos.some((v) => v.source === 'upload') && !(await storagePersisted())) {
      text += ' · not persistent';
      label.title = 'Your browser may delete videos saved in this browser when the device runs low on space.';
    }
    label.textContent = text;
    if (quota && (usage / quota) * 100 > 90) toast('Browser storage is almost full. Delete some uploaded videos to free space.', 'warning', 6000);
  } catch {
    label.textContent = '';
  }
}

// ---------------------------------------------------------------------------
// Data-safety notice: videos saved to "This browser" live only on this device.

async function updateSafetyNotice(videos = getVideos()) {
  const box = $('#safety-notice');
  const local = videos.filter((v) => v.source === 'upload');
  if (!local.length) {
    box.hidden = true;
    return;
  }
  const persisted = await storagePersisted();
  // Separate ids so the stronger "not persistent" warning still appears if the milder note was dismissed.
  const id = persisted ? 'local-only' : 'not-persistent';
  if (isNoticeDismissed(id)) {
    box.hidden = true;
    return;
  }
  const one = local.length === 1;
  let text = `${one ? 'The video' : `The ${local.length} videos`} you saved to “This browser” ${one ? 'is' : 'are'} stored only on this device. Clearing this site's data deletes ${one ? 'it' : 'them'}, and ${one ? 'it does' : 'they do'} not appear on your other devices.`;
  if (!persisted) text += ` Your browser has not granted persistent storage, so it may also delete ${one ? 'it' : 'them'} on its own when space runs low.`;
  const mode = cloudMode();
  if (mode === 'signed' || mode === 'unsigned') text += ' Choose Cloud when uploading to keep a copy online.';
  else if (mode === 'signin') text += ' Sign in to upload to the cloud and keep a copy online.';
  $('#safety-text').textContent = text;
  $('#safety-persist').hidden = persisted || !navigator.storage?.persist;
  box.dataset.notice = id;
  box.hidden = false;
}

function initSafetyNotice() {
  $('#safety-dismiss').addEventListener('click', () => {
    dismissNotice($('#safety-notice').dataset.notice);
    $('#safety-notice').hidden = true;
  });
  $('#safety-persist').addEventListener('click', async () => {
    let granted = false;
    try {
      granted = await navigator.storage.persist();
    } catch {
      /* ignore */
    }
    toast(
      granted
        ? 'Done. Your browser will keep these videos unless you clear this site’s data.'
        : 'Your browser declined. Browsers grant this more readily to sites you bookmark, install or visit often; a cloud copy is the safest option.',
      granted ? 'success' : 'warning',
      6000
    );
    updateSafetyNotice();
    updateStorageMeter();
  });
}

function onLibraryChange(videos) {
  updateStorageMeter(videos);
  updateSafetyNotice(videos);
}

// ---------------------------------------------------------------------------
// Hash routing: #video=<id> opens that video directly

function hashVideoId() {
  const match = location.hash.match(/^#video=([^&]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function setHash(id) {
  const url = id ? `#video=${encodeURIComponent(id)}` : location.pathname + location.search;
  history.replaceState(null, '', url);
}

async function playById(id) {
  const record = getVideoById(id);
  if (!record) {
    toast('That video is not in this library.', 'warning');
    setHash(null);
    return;
  }
  setHash(id);
  track('view', { detail: { view: 'player' } });
  await openVideo(record);
}

function routeFromHash() {
  const id = hashVideoId();
  if (id) playById(id);
  else if (playerIsOpen()) closePlayer();
}

// ---------------------------------------------------------------------------
// Cloud upload transport: signed through the Worker when signed in, else the unsigned preset (anonymous
// uploads, also allowed while the Worker is on as long as the preset is set).

/** 'signed' | 'unsigned' | 'signin' (cloud needs sign-in first) | null (cloud off). */
function cloudMode() {
  if (!CLOUD_ENABLED) return null;
  if (isAuthConfigured() && isSignedIn()) return 'signed';
  if (isCloudConfigured()) return 'unsigned';
  return isAuthConfigured() ? 'signin' : null;
}

async function cloudUpload(file, { onProgress, signal, meta }) {
  if (cloudMode() === 'unsigned') return uploadToCloudinary(file, { onProgress, signal });

  const signed = await request('/uploads/sign', { method: 'POST', body: meta });
  try {
    const info = await uploadToCloudinary(file, { onProgress, signal, signed });
    const done = await request(`/uploads/${encodeURIComponent(meta.id)}/complete`, {
      method: 'POST',
      body: { publicId: info.publicId },
    });
    return {
      ...info,
      url: done?.url || info.url,
      duration: done?.duration ?? info.duration,
      bytes: done?.size ?? info.bytes,
      deleteToken: null,
      deleteTokenExpires: null,
      signed: true,
    };
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'cancelled' : String(err?.message || err).slice(0, 200);
    request(`/uploads/${encodeURIComponent(meta.id)}/fail`, { method: 'POST', body: { error: reason } }).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Server library sync (signed-in users). Records mirrored from the server carry `synced: true`.

function serverToRecord(v, existing) {
  return {
    ...(existing || {}),
    id: v.id,
    title: v.title,
    source: v.source,
    url: v.url || null,
    embed: v.embed || null,
    blob: null,
    mimeType: v.mimeType || null,
    size: v.size ?? null,
    duration: v.duration ?? existing?.duration ?? null,
    thumbnail: v.thumbnail || (v.embed ? embedThumbnail(v.embed) : v.publicId ? thumbnailUrl(v.publicId) : null),
    addedAt: v.createdAt || existing?.addedAt || Date.now(),
    lastPosition: existing?.lastPosition || 0,
    cloud: v.publicId ? { publicId: v.publicId, signed: true } : existing?.cloud,
    synced: true,
  };
}

async function fetchAll(path) {
  const items = [];
  let cursor = '';
  for (let page = 0; page < 50; page += 1) {
    const sep = path.includes('?') ? '&' : '?';
    const data = await request(`${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''}`);
    items.push(...(data?.items || []));
    cursor = data?.nextCursor;
    if (!cursor) break;
  }
  return items;
}

async function syncLibrary() {
  if (!isSignedIn()) return;
  try {
    const [serverVideos, progress] = await Promise.all([fetchAll('/videos'), fetchAll('/watch/progress')]);
    const local = new Map((await getAllVideos()).map((v) => [v.id, v]));
    const serverIds = new Set();

    for (const v of serverVideos) {
      serverIds.add(v.id);
      await putVideo(serverToRecord(v, local.get(v.id)));
    }
    // Deleted on another device.
    for (const v of local.values()) {
      if (v.synced && !serverIds.has(v.id)) await deleteVideo(v.id);
    }
    // Resume positions: take the server's when it is newer than this browser's.
    for (const p of progress) {
      const record = local.get(p.videoRef) || (serverIds.has(p.videoRef) ? { id: p.videoRef } : null);
      if (!record) continue;
      if ((p.lastWatchedAt || 0) > (record.positionAt || 0)) {
        await updateVideo(p.videoRef, { lastPosition: p.lastPosition || 0, positionAt: p.lastWatchedAt }).catch(() => {});
      }
    }
    await refreshLibrary();
  } catch (err) {
    console.warn('Library sync failed:', err);
    if (err.status !== 401) toast(`Could not sync your library: ${err.message}`, 'warning');
  }
}

/** On sign-out, remove this account's synced copies so the next person on this browser does not see them. */
async function purgeSyncedRecords() {
  for (const v of await getAllVideos()) {
    if (v.synced) await deleteVideo(v.id);
  }
  await refreshLibrary();
}

async function onRecordAdded(record) {
  if (record.source === 'online') {
    let host = 'unknown';
    try {
      host = new URL(record.url).host;
    } catch {
      /* ignore */
    }
    track('url_added', { videoRef: record.id, detail: { provider: record.embed?.provider || 'direct', host } });
    if (isSignedIn()) {
      try {
        await request('/videos', {
          method: 'POST',
          body: {
            id: record.id,
            title: record.title,
            url: record.url,
            duration: record.duration,
            thumbnail: typeof record.thumbnail === 'string' ? record.thumbnail : null,
          },
        });
        await updateVideo(record.id, { synced: true });
      } catch (err) {
        toast(`Saved in this browser only; it could not be added to your account (${err.message}).`, 'warning', 6000);
      }
    }
  }
  if (record.source === 'cloud' && record.cloud?.signed) await updateVideo(record.id, { synced: true }).catch(() => {});
  await refreshLibrary();
}

const remoteHooks = {
  rename: async (video, title) => {
    if (video.synced && isSignedIn()) {
      await request(`/videos/${encodeURIComponent(video.id)}`, { method: 'PATCH', body: { title } });
    }
  },
  remove: async (video) => {
    if (video.synced && isSignedIn()) {
      await request(`/videos/${encodeURIComponent(video.id)}`, { method: 'DELETE' });
      return true;
    }
    return false;
  },
};

// ---------------------------------------------------------------------------
// Account menu in the header

function renderAccount(user) {
  const slot = $('#account');
  if (!isAuthConfigured()) {
    slot.hidden = true;
    return;
  }
  slot.hidden = false;
  if (!user) {
    slot.innerHTML = '<div id="signin-btn" class="signin-btn"></div>';
    renderSignInButton($('#signin-btn'));
    return;
  }
  const name = escapeHtml(user.name || user.email || 'Account');
  const avatar = user.picture
    ? `<img class="avatar" src="${escapeHtml(user.picture)}" alt="" referrerpolicy="no-referrer">`
    : `<span class="avatar avatar-fallback" aria-hidden="true">${escapeHtml((user.name || user.email || '?').charAt(0).toUpperCase())}</span>`;
  slot.innerHTML = `
    <details class="menu">
      <summary class="btn btn-icon menu-trigger" aria-label="Account menu" title="${name}">${avatar}</summary>
      <div class="menu-panel" role="menu">
        <div class="menu-head"><strong>${name}</strong>${user.email ? `<span class="muted">${escapeHtml(user.email)}</span>` : ''}</div>
        <button type="button" class="menu-item" data-menu="history" role="menuitem">History</button>
        ${user.isAdmin ? '<a class="menu-item" href="./admin.html" role="menuitem">Visitor report</a>' : ''}
        <button type="button" class="menu-item" data-menu="privacy" role="menuitem">Privacy</button>
        <button type="button" class="menu-item" data-menu="signout" role="menuitem">Sign out</button>
        <button type="button" class="menu-item danger" data-menu="delete" role="menuitem">Delete account…</button>
      </div>
    </details>`;
}

function initAccountMenu() {
  const slot = $('#account');
  slot.addEventListener('click', async (event) => {
    const item = event.target.closest('[data-menu]');
    if (!item) return;
    slot.querySelector('details')?.removeAttribute('open');
    const action = item.dataset.menu;
    if (action === 'history') {
      track('view', { detail: { view: 'history' } });
      openHistory({ isAdmin: !!getUser()?.isAdmin });
    } else if (action === 'privacy') {
      openPrivacy();
    } else if (action === 'signout') {
      await signOut();
      toast('Signed out.', 'success');
    } else if (action === 'delete') {
      const ok = await confirmDialog({
        title: 'Delete your account?',
        message:
          'This permanently deletes your account, your cloud videos (including the files on Cloudinary), your watch and upload history and your analytics data. Videos saved only in this browser are kept.',
        okText: 'Delete account',
        danger: true,
      });
      if (!ok) return;
      try {
        await deleteAccount();
        toast('Your account was deleted.', 'success');
      } catch (err) {
        toast(`Could not delete the account: ${err.message}`, 'error');
      }
    }
  });
  document.addEventListener('click', (event) => {
    const menu = slot.querySelector('details[open]');
    if (menu && !menu.contains(event.target)) menu.removeAttribute('open');
  });
}

let lastUserId = null;

async function onUserChanged(user) {
  renderAccount(user);
  refreshUploadTarget();
  updateSafetyNotice(); // its cloud hint depends on sign-in
  const id = user?.id || null;
  if (id === lastUserId) return;
  const previous = lastUserId;
  lastUserId = id;
  if (id) {
    toast(`Signed in as ${user.name || user.email}.`, 'success');
    track('sign_in');
    await syncLibrary();
  } else if (previous) {
    await purgeSyncedRecords();
  }
}

// ---------------------------------------------------------------------------
// Privacy: consent banner and panel

function updateConsentBanner() {
  $('#consent-banner').hidden = !needsConsentPrompt();
}

function privacyStatusText() {
  if (!isApiConfigured()) return 'This copy of Reelio does not collect any analytics. Everything stays in your browser.';
  if (privacySignal()) return 'Your browser sends a Global Privacy Control or Do Not Track signal, so analytics are off.';
  const state = consentState();
  if (state === 'granted') return 'Analytics are on: visits, device, approximate location, IP address and what you watch and upload are recorded.';
  if (state === 'denied') return 'Analytics are off. Only an anonymous visit counter (no id, no IP stored) is sent.';
  return 'You have not chosen yet. Until you do, only an anonymous visit counter is sent.';
}

function openPrivacy() {
  const dialog = $('#privacy-dialog');
  const state = consentState();
  $('#privacy-status').textContent = privacyStatusText();
  const canChoose = isApiConfigured() && !privacySignal();
  $('#privacy-allow').hidden = !canChoose || state === 'granted';
  $('#privacy-deny').hidden = !canChoose || state === 'denied';
  $('#privacy-delete').hidden = !isApiConfigured();
  track('view', { detail: { view: 'privacy' } });
  dialog.showModal();
}

function initPrivacy() {
  const banner = $('#consent-banner');
  const dialog = $('#privacy-dialog');
  wireCloseButtons(dialog);
  closeOnBackdropClick(dialog);

  const choose = (granted) => {
    setConsentChoice(granted);
    updateConsentBanner();
    if (dialog.open) openPrivacy();
    toast(granted ? 'Thanks. Analytics are on.' : 'Analytics are off.', 'success');
  };
  banner.querySelector('[data-consent="allow"]').addEventListener('click', () => choose(true));
  banner.querySelector('[data-consent="deny"]').addEventListener('click', () => choose(false));
  banner.querySelector('[data-consent="more"]').addEventListener('click', openPrivacy);
  $('#privacy-allow').addEventListener('click', () => choose(true));
  $('#privacy-deny').addEventListener('click', () => choose(false));
  $('#privacy-delete').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete my analytics data?',
      message: 'All visits and events recorded for this browser are deleted from the server. Account history (if you are signed in) is kept.',
      okText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteMyData();
      toast('Your analytics data was deleted.', 'success');
    } catch (err) {
      toast(`Could not delete: ${err.message}`, 'error');
    }
  });
  document.querySelectorAll('[data-open-privacy]').forEach((btn) => btn.addEventListener('click', openPrivacy));
  updateConsentBanner();
}

// ---------------------------------------------------------------------------
// Playback → analytics events and watch heartbeats

function onPlaybackEvent(e) {
  const ref = e.record.id;
  const base = {
    sessionId: e.sessionId,
    videoRef: ref,
    title: (e.record.title || '').slice(0, 200),
    kind: e.kind,
    source: e.record.source,
  };
  const signedIn = isSignedIn();
  switch (e.type) {
    case 'open':
      track('video_open', {
        videoRef: ref,
        detail: { title: base.title.slice(0, 120), source: e.record.source, provider: e.record.embed?.provider || null },
      });
      watchHeartbeat({ ...base, position: e.position || 0, delta: 0, duration: e.duration, opened: true }, { signedIn });
      break;
    case 'heartbeat':
      watchHeartbeat({ ...base, position: e.position, delta: e.delta || 0, duration: e.duration, ended: !!e.ended }, { signedIn });
      break;
    case 'close':
      setPlaying(false);
      track('video_close', {
        videoRef: ref,
        value: e.kind === 'embed' ? null : Math.round(e.played),
        detail: {
          kind: e.kind,
          openSeconds: Math.round(e.openSeconds),
          maxPosition: Math.round(e.maxPosition || 0),
          completed: !!e.completed,
          rate: e.rate,
        },
      });
      break;
    case 'play':
      setPlaying(true);
      break;
    case 'pause':
      setPlaying(false);
      break;
    case 'error':
      setPlaying(false);
      trackError(`Media error on ${e.record.source} video: ${e.message}`, e.code);
      break;
    default:
  }
}

// ---------------------------------------------------------------------------
// Boot

async function main() {
  initTheme();
  initApi({ onUnauthorized: () => onUserChanged(null) });
  initAnalytics();
  window.addEventListener('error', (event) => trackError(event.message || 'Script error', 'js'));
  window.addEventListener('unhandledrejection', (event) => trackError(String(event.reason?.message || event.reason), 'promise'));

  try {
    await openDB();
  } catch (err) {
    toast(`Storage unavailable: ${err.message}`, 'error', 8000);
    return;
  }

  await seedLibrary();

  initLibrary({
    grid: $('#library'),
    emptyState: $('#empty-state'),
    emptyTitle: $('#empty-title'),
    emptyText: $('#empty-text'),
    countLabel: $('#count-label'),
    search: $('#search'),
    filterSource: $('#filter-source'),
    sortOrder: $('#sort-order'),
    continueSection: $('#continue'),
    continueRow: $('#continue-row'),
    onPlay: playById,
    onChange: onLibraryChange,
    onEvent: (e) => track(e.type, e),
    remote: remoteHooks,
  });

  initPlayer(
    {
      dialog: $('#player-dialog'),
      stage: $('#player-stage'),
      video: $('#player-video'),
      iframe: $('#player-iframe'),
      controls: $('#player-controls'),
      title: $('#player-title'),
      closeBtn: $('#player-close'),
      playBtn: $('#btn-play'),
      muteBtn: $('#btn-mute'),
      pipBtn: $('#btn-pip'),
      fullscreenBtn: $('#btn-fullscreen'),
      seek: $('#seek'),
      seekBuffered: $('#seek-buffered'),
      volume: $('#volume'),
      speed: $('#speed'),
      timeCurrent: $('#time-current'),
      timeDuration: $('#time-duration'),
      hint: $('#player-hint'),
    },
    {
      onClose: () => {
        if (hashVideoId()) setHash(null);
        refreshLibrary(); // pick up updated duration / resume position
      },
      onPlaybackEvent,
    }
  );

  const uploadDialog = $('#upload-dialog');
  initUpload({
    dialog: uploadDialog,
    fileInput: $('#file-input'),
    browseBtn: $('#btn-browse'),
    dropZone: $('#drop-zone'),
    dropOverlay: $('#drop-overlay'),
    list: $('#upload-list'),
    target: $('#upload-target'),
    targetNote: $('#upload-target-note'),
    cloud: { mode: cloudMode, upload: cloudUpload },
    onAdded: onRecordAdded,
    onEvent: (e) => track(e.type, e),
  });
  uploadDialog.addEventListener('close', () => {
    $('#upload-list').innerHTML = '';
  });

  const urlDialog = $('#url-dialog');
  initUrlDialog({
    dialog: urlDialog,
    form: $('#url-form'),
    input: $('#url-input'),
    titleInput: $('#url-title'),
    hint: $('#url-hint'),
    submit: $('#url-submit'),
    onAdded: onRecordAdded,
  });

  initHistory({ dialog: $('#history-dialog'), onPlay: playById });
  initPrivacy();
  initSafetyNotice();
  initAccountMenu();

  // Open buttons (header + empty state)
  const openDialog = (dialog) => {
    dialog.showModal();
    refreshUploadTarget();
    track('view', { detail: { view: dialog.id.replace(/-dialog$/, '') } });
    const first = dialog.querySelector('input:not([type=hidden]):not([type=radio]), [tabindex="0"]');
    first?.focus();
  };
  $('#btn-upload').addEventListener('click', () => openDialog(uploadDialog));
  $('#btn-add-url').addEventListener('click', () => openDialog(urlDialog));
  document.querySelectorAll('[data-open]').forEach((btn) => {
    btn.addEventListener('click', () => openDialog($(`#${btn.dataset.open}`)));
  });
  [uploadDialog, urlDialog].forEach(closeOnBackdropClick);

  // Global shortcuts when no dialog is open
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    const tag = event.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (event.key === '/') {
      event.preventDefault();
      $('#search').focus();
    } else if (event.key === 'u' || event.key === 'U') {
      openDialog(uploadDialog);
    } else if (event.key === 'a' || event.key === 'A') {
      openDialog(urlDialog);
    }
  });

  await refreshLibrary(); // also updates the storage meter and safety notice via onChange
  track('view', { detail: { view: hashVideoId() ? 'player' : 'library' } });

  routeFromHash();
  window.addEventListener('hashchange', routeFromHash);

  // Account: render immediately from the stored session, then validate it and sync in the background.
  lastUserId = getUser()?.id || null;
  renderAccount(getUser());
  initAuth({ onUserChanged, onError: (err) => toast(err.message, 'error') }).then(() => {
    if (isSignedIn()) syncLibrary();
  });

  seedFromCloudinaryTag();
}

main().catch((err) => {
  console.error(err);
  toast(`Something went wrong while starting the app: ${err.message}`, 'error', 8000);
});
