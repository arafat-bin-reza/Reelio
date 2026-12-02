// Library state and grid rendering: search, filter, sort, rename, delete, "copy as default entry".

import { getAllVideos, deleteVideo as dbDeleteVideo, updateVideo } from './db.js';
import { formatTime, formatBytes, formatDate, escapeHtml, debounce } from './util.js';
import { toast, confirmDialog, promptDialog } from './ui.js';
import { providerLabel } from './online.js';
import { canDeleteFromCloud, deleteByToken, seedIdFor } from './cloudinary.js';

const PLACEHOLDER = './assets/thumbs/placeholder.svg';
const RESUME_MIN = 5; // same rule as player.js: resumable when more than 5 s in and more than 5 s from the end
const CONTINUE_MAX = 12;
const SOURCE_LABEL = { bundled: 'Bundled', upload: 'Uploaded', online: 'Online', cloud: 'Cloud' };

const PLAY_SVG =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

const state = {
  videos: [],
  query: '',
  source: 'all',
  sort: 'newest',
};

const thumbUrls = new Map(); // id -> object URL for Blob thumbnails
let els = null;
let onPlay = () => {};
let onChange = () => {};
let onEvent = () => {};
// Server-side hooks injected by app.js for signed-in users. Each may throw to cancel the local change.
//   rename(video, title), remove(video) → resolves true when the server also removed the Cloudinary file.
let remote = { rename: null, remove: null };

export function initLibrary(options) {
  els = {
    grid: options.grid,
    emptyState: options.emptyState,
    emptyTitle: options.emptyTitle,
    emptyText: options.emptyText,
    countLabel: options.countLabel,
    search: options.search,
    filterSource: options.filterSource,
    sortOrder: options.sortOrder,
    continueSection: options.continueSection || null,
    continueRow: options.continueRow || null,
  };
  onPlay = options.onPlay || onPlay;
  onChange = options.onChange || onChange;
  onEvent = options.onEvent || onEvent;
  remote = { ...remote, ...(options.remote || {}) };

  els.search.addEventListener(
    'input',
    debounce(() => {
      state.query = els.search.value.trim().toLowerCase();
      const shown = render();
      if (state.query) reportSearch(state.query.length, shown);
    }, 150)
  );
  els.filterSource.addEventListener('change', () => {
    state.source = els.filterSource.value;
    render();
    onEvent({ type: 'filter', detail: { value: state.source } });
  });
  els.sortOrder.addEventListener('change', () => {
    state.sort = els.sortOrder.value;
    render();
    onEvent({ type: 'sort', detail: { value: state.sort } });
  });

  // Event delegation for play / rename / delete / copy.
  els.grid.addEventListener('click', (event) => {
    const card = event.target.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    const actionBtn = event.target.closest('[data-action]');
    if (actionBtn) {
      handleAction(actionBtn.dataset.action, id);
      return;
    }
    if (event.target.closest('.card-thumb') || event.target.closest('.card-title')) {
      onPlay(id);
    }
  });

  // "Continue watching" row: compact cards that only play.
  els.continueRow?.addEventListener('click', (event) => {
    const item = event.target.closest('[data-id]');
    if (item) onPlay(item.dataset.id);
  });

  // Fallback to the placeholder when a thumbnail URL fails to load.
  const onImgError = (event) => {
    const img = event.target;
    if (img.tagName === 'IMG' && img.src !== new URL(PLACEHOLDER, location.href).href) {
      img.src = PLACEHOLDER;
    }
  };
  els.grid.addEventListener('error', onImgError, true);
  els.continueRow?.addEventListener('error', onImgError, true);
}

/** Resume fraction (0..1) for a partially watched direct video, or null. */
function resumeFraction(video) {
  if (video.embed || !video.duration || !(video.lastPosition > RESUME_MIN)) return null;
  if (video.lastPosition >= video.duration - RESUME_MIN) return null;
  return Math.min(1, video.lastPosition / video.duration);
}

function progressHtml(video) {
  const fraction = resumeFraction(video);
  if (fraction !== null) {
    return `<span class="card-progress" role="progressbar" aria-label="Watched ${Math.round(fraction * 100)}%" aria-valuenow="${Math.round(fraction * 100)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${(fraction * 100).toFixed(1)}%"></span></span>`;
  }
  if (video.completedAt && !video.embed) return '<span class="card-watched" title="Watched to the end">Watched</span>';
  return '';
}

function renderContinue() {
  const { continueSection, continueRow } = els;
  if (!continueSection || !continueRow) return;
  const filtered = state.query || state.source !== 'all';
  const items = filtered
    ? []
    : state.videos
        .filter((v) => resumeFraction(v) !== null)
        .sort((a, b) => (b.positionAt || 0) - (a.positionAt || 0))
        .slice(0, CONTINUE_MAX);
  continueSection.hidden = items.length === 0;
  continueRow.innerHTML = items
    .map((v) => {
      const title = escapeHtml(v.title || 'Untitled');
      const left = formatTime(Math.max(0, v.duration - v.lastPosition));
      return `<button type="button" class="continue-card" data-id="${escapeHtml(v.id)}" aria-label="Resume ${title}, ${left} left">
        <span class="continue-thumb"><img src="${escapeHtml(thumbSrc(v))}" alt="" loading="lazy" decoding="async">${progressHtml(v)}</span>
        <span class="continue-title" title="${title}">${title}</span>
        <span class="continue-meta">${left} left</span>
      </button>`;
    })
    .join('');
}

// Searches are reported once typing settles: only the query length and the number of matches, never the text.
const reportSearch = debounce((length, matches) => onEvent({ type: 'search', detail: { length, matches } }), 1500);

export async function refreshLibrary() {
  state.videos = await getAllVideos();
  // Drop object URLs for records that no longer exist.
  for (const [id, url] of thumbUrls) {
    if (!state.videos.some((v) => v.id === id)) {
      URL.revokeObjectURL(url);
      thumbUrls.delete(id);
    }
  }
  render();
  onChange(state.videos);
}

export function getVideoById(id) {
  return state.videos.find((v) => v.id === id) || null;
}

export function getVideos() {
  return state.videos.slice();
}

function thumbSrc(video) {
  const thumb = video.thumbnail;
  if (!thumb) return PLACEHOLDER;
  if (typeof thumb === 'string') return thumb;
  if (thumb instanceof Blob) {
    if (!thumbUrls.has(video.id)) thumbUrls.set(video.id, URL.createObjectURL(thumb));
    return thumbUrls.get(video.id);
  }
  return PLACEHOLDER;
}

function visibleVideos() {
  let list = state.videos;
  if (state.source !== 'all') list = list.filter((v) => v.source === state.source);
  if (state.query) list = list.filter((v) => (v.title || '').toLowerCase().includes(state.query));

  const sorted = list.slice();
  switch (state.sort) {
    case 'oldest':
      sorted.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      break;
    case 'title':
      sorted.sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }));
      break;
    case 'duration':
      sorted.sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1));
      break;
    case 'newest':
    default:
      sorted.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  }
  return sorted;
}

function metaLine(video) {
  const parts = [];
  if (video.embed) parts.push(providerLabel(video.embed.provider));
  if (video.size) parts.push(formatBytes(video.size));
  if (video.addedAt) parts.push(formatDate(video.addedAt));
  return parts.join(' · ');
}

function cardHtml(video) {
  const title = escapeHtml(video.title || 'Untitled');
  const duration = video.duration ? `<span class="card-duration">${formatTime(video.duration)}</span>` : '';
  const badgeClass = `badge badge-${escapeHtml(video.source)}`;
  const badge = escapeHtml(SOURCE_LABEL[video.source] || video.source);
  const copyBtn =
    video.source === 'cloud' && video.cloud?.publicId
      ? '<button class="btn btn-sm" type="button" data-action="copy-default" title="Copy a data/library.json entry for this video">Copy as default</button>'
      : '';

  return `
    <article class="card" data-id="${escapeHtml(video.id)}">
      <button class="card-thumb" type="button" aria-label="Play ${title}">
        <img src="${escapeHtml(thumbSrc(video))}" alt="" loading="lazy" decoding="async">
        <span class="${badgeClass}">${badge}</span>
        ${duration}
        ${progressHtml(video)}
        <span class="play-icon">${PLAY_SVG}</span>
      </button>
      <div class="card-body">
        <h3 class="card-title" title="${title}">${title}</h3>
        <div class="card-meta">${escapeHtml(metaLine(video))}</div>
        <div class="card-actions">
          <button class="btn btn-sm" type="button" data-action="rename">Rename</button>
          ${copyBtn}
          <button class="btn btn-sm btn-danger" type="button" data-action="delete">Delete</button>
        </div>
      </div>
    </article>`;
}

/** Renders the grid; returns the number of visible videos. */
function render() {
  const list = visibleVideos();
  els.grid.innerHTML = list.map(cardHtml).join('');
  renderContinue();

  const total = state.videos.length;
  const hasFilters = state.query || state.source !== 'all';
  els.countLabel.textContent =
    total === 0 ? '' : hasFilters ? `${list.length} of ${total} video${total === 1 ? '' : 's'}` : `${total} video${total === 1 ? '' : 's'}`;

  const showEmpty = list.length === 0;
  els.emptyState.classList.toggle('hidden', !showEmpty);
  els.grid.classList.toggle('hidden', showEmpty);
  if (showEmpty) {
    if (total === 0) {
      els.emptyTitle.textContent = 'No videos yet';
      els.emptyText.textContent = 'Upload a video from your device or add one by URL to get started.';
    } else {
      els.emptyTitle.textContent = 'No matches';
      els.emptyText.textContent = 'Try a different search or clear the source filter.';
    }
  }
  return list.length;
}

/** The ready-to-paste data/library.json entry for a cloud video. */
function defaultEntryFor(video) {
  const entry = { id: seedIdFor(video.cloud.publicId), title: video.title || video.cloud.publicId, cloudinary: video.cloud.publicId };
  if (Number.isFinite(video.duration)) entry.duration = Math.round(video.duration);
  return JSON.stringify(entry, null, 2);
}

function deleteMessage(video, cloudDeletable) {
  const base = `"${video.title}" will be removed from your library.`;
  if (video.source === 'upload') return `${base} The uploaded file will be removed from this browser.`;
  if (video.source !== 'cloud') return base;
  if (cloudDeletable) return `${base} The file will also be deleted from Cloudinary.`;
  return `${base} The file stays in your Cloudinary account. Delete it from the Media Library (folder "reelio") if you no longer need it.`;
}

async function handleAction(action, id) {
  const video = getVideoById(id);
  if (!video) return;

  if (action === 'rename') {
    const title = await promptDialog({ title: 'Rename video', label: 'New title', value: video.title || '' });
    if (!title || title === video.title) return;
    try {
      if (remote.rename) await remote.rename(video, title);
      await updateVideo(id, { title });
      await refreshLibrary();
      toast('Title updated.', 'success');
      onEvent({ type: 'video_renamed', videoRef: id, detail: { source: video.source } });
    } catch (err) {
      toast(`Could not rename: ${err.message}`, 'error');
    }
    return;
  }

  if (action === 'copy-default') {
    const text = defaultEntryFor(video);
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied. Paste it into data/library.json to show this video to every visitor.', 'success', 5000);
    } catch {
      // Clipboard access denied: show the entry so it can be selected and copied by hand.
      await confirmDialog({ title: 'Copy this entry into data/library.json', message: text.replace(/\s*\n\s*/g, ' '), okText: 'Close' });
    }
    return;
  }

  if (action === 'delete') {
    // Signed-in users' signed uploads are destroyed by the server; unsigned ones only within the token window.
    const serverDeletes = video.source === 'cloud' && !!video.cloud?.signed && !!remote.remove;
    const tokenDeletes = video.source === 'cloud' && !video.cloud?.signed && canDeleteFromCloud(video.cloud);
    const ok = await confirmDialog({
      title: 'Delete video?',
      message: deleteMessage(video, serverDeletes || tokenDeletes),
      okText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      if (remote.remove) await remote.remove(video);
      if (tokenDeletes) {
        try {
          await deleteByToken(video.cloud.deleteToken);
        } catch (err) {
          toast(`The file could not be deleted from Cloudinary (${err.message}). Delete it in the Media Library.`, 'warning', 6000);
        }
      }
      await dbDeleteVideo(id);
      await refreshLibrary();
      toast('Video deleted.', 'success');
      onEvent({ type: 'video_deleted', videoRef: id, detail: { source: video.source, cloudDeleted: serverDeletes || tokenDeletes } });
    } catch (err) {
      toast(`Could not delete: ${err.message}`, 'error');
    }
  }
}
