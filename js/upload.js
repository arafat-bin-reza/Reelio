// Upload from device: file picker, drag-and-drop, validation, then either save the file in this browser
// (IndexedDB Blob) or upload it to Cloudinary and save a small record that points at the cloud URL.
// The cloud transport (unsigned preset, or signed through the Worker) is injected by app.js as `cloud`.

import { addVideo, isQuotaError } from './db.js';
import { probeMedia } from './media.js';
import { loadSettings, saveSettings } from './storage.js';
import { thumbnailUrl } from './cloudinary.js';
import { CLOUDINARY } from './config.js';
import { uuid, formatBytes, escapeHtml } from './util.js';
import { toast, confirmDialog, wireCloseButtons } from './ui.js';

const WARN_BYTES = 500 * 1024 * 1024; // warn above 500 MB (local saves only)
const EXT_MIME = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  ogg: 'video/ogg',
  mov: 'video/quicktime',
};

class SkipError extends Error {
  constructor() {
    super('Skipped.');
    this.name = 'SkipError';
  }
}

let persistRequested = false;
let cloud = { mode: () => null, upload: null };
let onEvent = () => {};
let syncTargetUi = () => {};

/** Re-reads the cloud mode (e.g. after sign-in or sign-out) and updates the destination toggle. */
export function refreshUploadTarget() {
  syncTargetUi();
}

function guessMime(file) {
  if (file.type && file.type.startsWith('video/')) return file.type;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  return EXT_MIME[ext] || '';
}

function canPlay(mime) {
  if (!mime) return false;
  const probe = document.createElement('video');
  return probe.canPlayType(mime) !== '';
}

async function hasRoomFor(bytes) {
  if (!navigator.storage?.estimate) return true;
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    if (!quota) return true;
    return quota - usage > bytes * 1.05; // small margin for the thumbnail and metadata
  } catch {
    return true;
  }
}

async function requestPersistence() {
  if (persistRequested || !navigator.storage?.persist) return;
  persistRequested = true;
  try {
    await navigator.storage.persist();
  } catch {
    /* ignore */
  }
}

const titleOf = (file) => file.name.replace(/\.[a-z0-9]+$/i, '') || file.name;

/** Shared checks for both destinations. Resolves { mimeType, probe } or throws (SkipError when declined). */
async function prepare(file) {
  const mimeType = guessMime(file);
  if (!mimeType) throw new Error('Not a video file.');

  if (!canPlay(mimeType)) {
    const proceed = await confirmDialog({
      title: 'Format may not play',
      message: `"${file.name}" (${mimeType}) may not be playable in this browser. Save it anyway?`,
      okText: 'Save anyway',
    });
    if (!proceed) throw new SkipError();
  }

  const objectUrl = URL.createObjectURL(file);
  let probe;
  try {
    probe = await probeMedia(objectUrl, { timeoutMs: 20000 });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  return { mimeType, probe };
}

async function saveLocal(file, { mimeType, probe }) {
  if (file.size > WARN_BYTES) {
    const proceed = await confirmDialog({
      title: 'Large file',
      message: `"${file.name}" is ${formatBytes(file.size)}. Large files take longer to save and use a lot of browser storage. Continue?`,
      okText: 'Continue',
    });
    if (!proceed) throw new SkipError();
  }
  if (!(await hasRoomFor(file.size))) throw new Error('Not enough browser storage space for this file.');
  await requestPersistence();

  const record = {
    id: uuid(),
    title: titleOf(file),
    source: 'upload',
    url: null,
    embed: null,
    blob: file,
    mimeType,
    size: file.size,
    duration: probe.duration,
    thumbnail: probe.thumbnail,
    addedAt: Date.now(),
    lastPosition: 0,
  };
  try {
    await addVideo(record);
  } catch (err) {
    if (isQuotaError(err)) throw new Error('Browser storage quota exceeded.');
    throw err;
  }
  return record;
}

async function saveCloud(file, { mimeType, probe }, { onProgress, signal }) {
  const id = uuid();
  const title = titleOf(file);
  const info = await cloud.upload(file, { onProgress, signal, meta: { id, title, size: file.size, mimeType } });
  const record = {
    id,
    title,
    source: 'cloud',
    url: info.url,
    embed: null,
    blob: null,
    mimeType,
    size: info.bytes || file.size,
    duration: info.duration ?? probe.duration,
    thumbnail: thumbnailUrl(info.publicId),
    addedAt: Date.now(),
    lastPosition: 0,
    cloud: {
      publicId: info.publicId,
      deleteToken: info.deleteToken || null,
      deleteTokenExpires: info.deleteTokenExpires || null,
      signed: !!info.signed,
    },
  };
  await addVideo(record);
  return record;
}

// ---------------------------------------------------------------------------
// Destination toggle

function cloudMode() {
  try {
    return cloud.mode();
  } catch {
    return null;
  }
}

/** 'cloud' when the user chose cloud and it is usable right now, else 'local'. */
function currentTarget() {
  const mode = cloudMode();
  const usable = mode === 'signed' || mode === 'unsigned';
  return usable && loadSettings().uploadTarget === 'cloud' ? 'cloud' : 'local';
}

export function initUpload({ dialog, fileInput, browseBtn, dropZone, dropOverlay, list, target, targetNote, ...options }) {
  cloud = options.cloud || cloud;
  onEvent = options.onEvent || onEvent;
  const onAdded = options.onAdded || (() => {});
  wireCloseButtons(dialog);

  // --- Destination toggle (Cloud / This browser)
  const radios = target ? [...target.querySelectorAll('input[name="upload-target"]')] : [];
  const syncTarget = () => {
    if (!target) return;
    const mode = cloudMode();
    target.hidden = !mode;
    if (!mode) return;
    const cloudRadio = radios.find((r) => r.value === 'cloud');
    const usable = mode === 'signed' || mode === 'unsigned';
    cloudRadio.disabled = !usable;
    const chosen = currentTarget();
    radios.forEach((r) => {
      r.checked = r.value === chosen;
    });
    if (targetNote) {
      targetNote.textContent =
        mode === 'signin'
          ? 'Sign in to upload to the cloud. Without signing in, videos are saved in this browser only.'
          : chosen === 'cloud'
            ? `Cloud: up to ${formatBytes(CLOUDINARY.maxBytes)}, stored on Cloudinary and streamed from there.${
                mode === 'unsigned' ? ' Without signing in, you can delete it from the app only for about 10 minutes.' : ''
              }`
            : 'This browser: the file stays private on this device and works offline, but it is lost if this site’s data is cleared.';
    }
  };
  radios.forEach((r) =>
    r.addEventListener('change', () => {
      if (r.checked) saveSettings({ uploadTarget: r.value });
      syncTarget();
    })
  );
  syncTargetUi = syncTarget;
  dialog.addEventListener('toggle', syncTarget);
  syncTarget();

  // --- Picker and drop zone
  const openPicker = () => fileInput.click();
  browseBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    openPicker();
  });
  dropZone.addEventListener('click', openPicker);
  dropZone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  });

  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    if (files.length) handleFiles(files);
  });

  ['dragenter', 'dragover'].forEach((type) =>
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((type) =>
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.remove('dragover');
    })
  );
  dropZone.addEventListener('drop', (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) handleFiles(files);
  });

  // Whole-page drop: show an overlay while dragging files anywhere over the window.
  let dragDepth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    dragDepth += 1;
    dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (event) => {
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.target.closest && event.target.closest('#drop-zone')) return; // handled above
    const files = Array.from(event.dataTransfer.files || []);
    if (!files.length) return;
    if (!dialog.open) dialog.showModal();
    handleFiles(files);
  });

  // Files are processed one at a time; this chain keeps that order across separate drops.
  let chain = Promise.resolve();

  function handleFiles(files) {
    const videos = files.filter((f) => guessMime(f));
    const rejected = files.length - videos.length;
    if (rejected > 0) toast(`${rejected} file${rejected === 1 ? ' is' : 's are'} not video files and were skipped.`, 'warning');
    for (const file of videos) {
      const item = createItem(file);
      list.prepend(item.el);
      chain = chain.then(() => processItem(file, item, currentTarget()));
    }
  }

  async function processItem(file, item, target) {
    item.busy(target === 'cloud' ? 'Checking…' : 'Processing…');
    let prepared;
    try {
      prepared = await prepare(file);
    } catch (err) {
      item.fail(err);
      report(target, file, null, err);
      return;
    }
    if (target === 'cloud') await runCloud(file, item, prepared);
    else await runLocal(file, item, prepared);
  }

  async function runLocal(file, item, prepared) {
    item.busy('Saving…');
    try {
      const record = await saveLocal(file, prepared);
      item.done(`Saved in this browser · ${formatBytes(file.size)}`);
      report('local', file, prepared, null, {}, record.id);
      await onAdded(record);
    } catch (err) {
      item.fail(err);
      report('local', file, prepared, err);
    }
  }

  async function runCloud(file, item, prepared) {
    if (file.size > CLOUDINARY.maxBytes) {
      item.fail(new Error(`Too large for cloud (max ${formatBytes(CLOUDINARY.maxBytes)})`), [
        { label: 'Save in this browser instead', run: () => runLocal(file, item, prepared) },
      ]);
      report('cloud', file, prepared, new Error('too_large'));
      return;
    }
    const controller = new AbortController();
    const started = Date.now();
    item.uploading(() => controller.abort());
    try {
      const record = await saveCloud(file, prepared, {
        signal: controller.signal,
        onProgress: (fraction) => item.progress(fraction),
      });
      item.done(`Uploaded to cloud · ${formatBytes(file.size)}`);
      report('cloud', file, prepared, null, { seconds: Math.round((Date.now() - started) / 1000) }, record.id);
      await onAdded(record);
    } catch (err) {
      const cancelled = err?.name === 'AbortError';
      item.fail(cancelled ? new Error('Cancelled') : err, [
        { label: 'Retry', run: () => runCloud(file, item, prepared) },
        { label: 'Save in this browser instead', run: () => runLocal(file, item, prepared) },
      ]);
      report('cloud', file, prepared, cancelled ? new Error('cancelled') : err);
    }
  }

  function report(target, file, prepared, err, extra = {}, videoRef = null) {
    if (err instanceof SkipError) return;
    onEvent({
      type: target === 'cloud' ? 'upload_cloud' : 'upload_local',
      videoRef,
      value: file.size,
      detail: {
        title: titleOf(file).slice(0, 120),
        mime: prepared?.mimeType || guessMime(file),
        duration: prepared?.probe?.duration ?? null,
        chunked: target === 'cloud' && file.size > CLOUDINARY.chunkBytes,
        result: err ? (err.message === 'cancelled' ? 'cancelled' : 'failed') : 'ok',
        reason: err ? String(err.message || err).slice(0, 200) : undefined,
        ...extra,
      },
    });
  }
}

/** One row in the upload list, with status, optional progress bar, cancel and recovery buttons. */
function createItem(file) {
  const el = document.createElement('li');
  el.className = 'upload-item';
  el.innerHTML = `<span class="spinner" aria-hidden="true"></span><div class="upload-main"><div class="upload-row"><span class="name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span><span class="status">Waiting…</span></div><progress class="upload-progress" max="1" value="0" hidden></progress></div><span class="upload-actions"></span>`;
  const status = el.querySelector('.status');
  const bar = el.querySelector('progress');
  const actions = el.querySelector('.upload-actions');

  const setSpinner = (on) => {
    const existing = el.querySelector('.spinner');
    if (on && !existing) el.insertAdjacentHTML('afterbegin', '<span class="spinner" aria-hidden="true"></span>');
    if (!on && existing) existing.remove();
  };
  const setActions = (buttons) => {
    actions.innerHTML = '';
    for (const { label, run } of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        setActions([]);
        run();
      });
      actions.appendChild(btn);
    }
  };

  return {
    el,
    busy(text) {
      el.classList.remove('done', 'error');
      setSpinner(true);
      bar.hidden = true;
      status.textContent = text;
      setActions([]);
    },
    uploading(cancel) {
      this.busy('Uploading… 0%');
      bar.hidden = false;
      bar.value = 0;
      setActions([{ label: 'Cancel', run: cancel }]);
    },
    progress(fraction) {
      bar.value = fraction;
      status.textContent = `Uploading… ${Math.round(fraction * 100)}%`;
    },
    done(text) {
      el.classList.add('done');
      el.classList.remove('error');
      setSpinner(false);
      bar.hidden = true;
      status.textContent = text;
      setActions([]);
    },
    fail(err, recover = []) {
      setSpinner(false);
      bar.hidden = true;
      setActions(recover);
      if (err instanceof SkipError) {
        status.textContent = 'Skipped';
        return;
      }
      el.classList.add('error');
      const message = err?.message || 'Upload failed';
      status.textContent = message === 'Cancelled' ? 'Cancelled' : `Failed: ${message}`;
      if (message !== 'Cancelled') toast(`"${file.name}": ${message}`, 'error');
    },
  };
}
