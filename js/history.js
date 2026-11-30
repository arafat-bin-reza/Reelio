// History dialog for signed-in users: Watched, Uploads, Activity (own audit log) and, for admins, Audit (all users).
// Data comes from the Worker through api.js; every response is { items, nextCursor }.

import { request } from './api.js';
import { formatTime, formatBytes, escapeHtml } from './util.js';
import { wireCloseButtons, closeOnBackdropClick } from './ui.js';

const TABS = {
  watched: { path: '/history/watch', empty: 'Nothing watched yet.', row: watchedRow, head: ['Video', 'Watched', 'Progress', 'Last watched'] },
  uploads: { path: '/history/uploads', empty: 'No uploads or added videos yet.', row: uploadRow, head: ['Video', 'Type', 'Status', 'Size', 'Added'] },
  activity: { path: '/audit', empty: 'No activity yet.', row: auditRow, head: ['When', 'Action', 'Item', 'Where'] },
  audit: { path: '/audit?all=1', empty: 'No audit entries.', row: auditRow, head: ['When', 'User', 'Action', 'Item', 'Where'], admin: true },
};

let els = null;
let onPlay = () => {};
let current = { tab: 'watched', cursor: null, loading: false };

const dateTime = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

function watchedRow(item) {
  const progress = item.duration
    ? `${Math.min(100, Math.round(((item.completed ? item.duration : item.lastPosition || 0) / item.duration) * 100))}%`
    : item.kind === 'embed'
      ? 'Embed (open time only)'
      : formatTime(item.lastPosition || 0);
  return `<tr>
    <td><button type="button" class="link" data-play="${escapeHtml(item.videoRef)}">${escapeHtml(item.title || item.videoRef)}</button></td>
    <td>${formatTime(item.watchedSeconds || 0)}${item.playCount > 1 ? ` <span class="muted">· ${item.playCount} plays</span>` : ''}</td>
    <td>${escapeHtml(progress)}${item.completed ? ' <span class="pill pill-ok">Completed</span>' : ''}</td>
    <td>${escapeHtml(dateTime(item.lastWatchedAt))}</td>
  </tr>`;
}

function uploadRow(item) {
  const statusClass = item.status === 'ready' ? 'pill-ok' : item.status === 'failed' ? 'pill-err' : '';
  return `<tr>
    <td>${escapeHtml(item.title || item.id)}${item.error ? `<div class="muted">${escapeHtml(item.error)}</div>` : ''}</td>
    <td>${item.source === 'cloud' ? 'Cloud upload' : 'Online link'}</td>
    <td><span class="pill ${statusClass}">${escapeHtml(item.status)}</span></td>
    <td>${item.size ? formatBytes(item.size) : ''}</td>
    <td>${escapeHtml(dateTime(item.createdAt))}</td>
  </tr>`;
}

const ACTION_LABEL = {
  login: 'Signed in',
  login_failed: 'Sign-in failed',
  logout: 'Signed out',
  upload_signed: 'Upload started',
  upload_ready: 'Upload finished',
  upload_failed: 'Upload failed',
  video_added: 'Video added',
  video_renamed: 'Video renamed',
  video_deleted: 'Video deleted',
  cloud_destroyed: 'Cloud file deleted',
  account_deleted: 'Account deleted',
  admin_viewed_visitor: 'Viewed a visitor',
};

function auditRow(item) {
  const showUser = current.tab === 'audit';
  return `<tr>
    <td>${escapeHtml(dateTime(item.at))}</td>
    ${showUser ? `<td>${escapeHtml(item.userEmail || item.userId || '—')}</td>` : ''}
    <td>${escapeHtml(ACTION_LABEL[item.action] || item.action)}</td>
    <td>${escapeHtml(item.detail?.title || item.targetId || '')}</td>
    <td>${escapeHtml(item.country || '')}</td>
  </tr>`;
}

export function initHistory({ dialog, onPlay: play }) {
  onPlay = play || onPlay;
  els = {
    dialog,
    tabs: dialog.querySelector('.tabs'),
    body: dialog.querySelector('.history-body'),
    more: dialog.querySelector('.history-more'),
  };
  wireCloseButtons(dialog);
  closeOnBackdropClick(dialog);

  els.tabs.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]');
    if (btn) selectTab(btn.dataset.tab);
  });
  els.more.addEventListener('click', () => load(false));
  els.body.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-play]');
    if (!btn) return;
    dialog.close();
    onPlay(btn.dataset.play);
  });
}

export function openHistory({ isAdmin = false } = {}) {
  if (!els) return;
  els.tabs.querySelector('[data-tab="audit"]').hidden = !isAdmin;
  els.dialog.showModal();
  selectTab('watched');
}

function selectTab(tab) {
  current = { tab, cursor: null, loading: false };
  els.tabs.querySelectorAll('[data-tab]').forEach((btn) => btn.setAttribute('aria-selected', String(btn.dataset.tab === tab)));
  const def = TABS[tab];
  els.body.innerHTML = `<table class="data-table"><thead><tr>${def.head
    .map((h) => `<th>${escapeHtml(h)}</th>`)
    .join('')}</tr></thead><tbody></tbody></table><p class="muted history-status">Loading…</p>`;
  load(true);
}

async function load(first) {
  if (current.loading) return;
  const { tab } = current;
  const def = TABS[tab];
  current.loading = true;
  els.more.hidden = true;
  const status = els.body.querySelector('.history-status');
  try {
    const sep = def.path.includes('?') ? '&' : '?';
    const data = await request(`${def.path}${current.cursor ? `${sep}cursor=${encodeURIComponent(current.cursor)}` : ''}`);
    if (tab !== current.tab) return; // switched tabs meanwhile
    const items = data?.items || [];
    els.body.querySelector('tbody').insertAdjacentHTML('beforeend', items.map(def.row).join(''));
    current.cursor = data?.nextCursor || null;
    els.more.hidden = !current.cursor;
    status.textContent = first && !items.length ? def.empty : '';
  } catch (err) {
    if (tab === current.tab) status.textContent = `Could not load: ${err.message}`;
  } finally {
    if (tab === current.tab) current.loading = false;
  }
}
