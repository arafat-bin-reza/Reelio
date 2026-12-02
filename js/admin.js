// Visitor report (admin.html). Admin-only: the Worker checks ADMIN_EMAILS on every /admin request; this page
// only decides what to show. All data comes through api.js.

import { request, download, initApi } from './api.js';
import { initAuth, renderSignInButton, signOut, getUser, isSignedIn, isAuthConfigured } from './auth.js';
import { isApiConfigured } from './config.js';
import { loadSettings, saveSettings } from './storage.js';
import { formatTime, formatBytes, escapeHtml, debounce, $ } from './util.js';
import { toast, wireCloseButtons, closeOnBackdropClick } from './ui.js';

const DAY_MS = 86400000;
const TZ_MS = -new Date().getTimezoneOffset() * 60000;
const nf = new Intl.NumberFormat();
const pct = (x) => `${Math.round((x || 0) * 1000) / 10}%`;
const hours = (s) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : formatTime(s));
const dateTime = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const state = { from: '', to: '', bots: false, visitorCursor: null, visitorQuery: '', loaded: false };

// ---------------------------------------------------------------------------
// Theme, gate and account

function initTheme() {
  const apply = (t) => (document.documentElement.dataset.theme = t === 'light' ? 'light' : 'dark');
  apply(loadSettings().theme);
  $('#btn-theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    apply(next);
    saveSettings({ theme: next });
  });
}

function gate(title, text, { signIn = false } = {}) {
  $('#gate').hidden = false;
  $('#report').hidden = true;
  $('#gate-title').textContent = title;
  $('#gate-text').textContent = text;
  const slot = $('#gate-signin');
  slot.innerHTML = '';
  if (signIn) renderSignInButton(slot);
}

function renderAccount(user) {
  const slot = $('#account');
  if (!user) {
    slot.innerHTML = '';
    return;
  }
  slot.innerHTML = `<span class="muted">${escapeHtml(user.email || user.name || '')}</span> <button type="button" class="btn btn-sm" id="btn-signout">Sign out</button>`;
  $('#btn-signout').addEventListener('click', () => signOut());
}

function onUserChanged(user) {
  renderAccount(user);
  if (!user) return gate('Sign in required', 'Sign in with an admin Google account to see the visitor report.', { signIn: true });
  if (!user.isAdmin) return gate('Not authorised', 'This account is not an admin. Admin emails are set in the Worker (ADMIN_EMAILS).');
  $('#gate').hidden = true;
  $('#report').hidden = false;
  if (!state.loaded) loadAll();
}

// ---------------------------------------------------------------------------
// Filters

function readRange() {
  const choice = $('#range').value;
  const now = Date.now();
  if (choice === 'custom') {
    state.from = $('#from').value || isoDay(now - 29 * DAY_MS);
    state.to = $('#to').value || isoDay(now);
  } else if (choice === 'today') {
    state.from = state.to = isoDay(now);
  } else {
    state.from = isoDay(now - (Number(choice) - 1) * DAY_MS);
    state.to = isoDay(now);
  }
  state.bots = $('#bots').checked;
}

const qs = (extra = {}) =>
  new URLSearchParams({ from: state.from, to: state.to, ...(state.bots ? { bots: '1' } : {}), ...extra }).toString();

function initFilters() {
  const range = $('#range');
  const syncCustom = () => document.querySelectorAll('.custom-range').forEach((el) => (el.hidden = range.value !== 'custom'));
  range.addEventListener('change', () => {
    syncCustom();
    if (range.value !== 'custom') loadAll();
  });
  syncCustom();
  $('#from').value = isoDay(Date.now() - 29 * DAY_MS);
  $('#to').value = isoDay(Date.now());
  $('#bots').addEventListener('change', loadAll);
  $('#filters').addEventListener('submit', (e) => {
    e.preventDefault();
    loadAll();
  });
  $('#video-sort').addEventListener('change', loadVideos);
  $('#btn-print').addEventListener('click', () => window.print());
  $('#btn-export').addEventListener('click', async () => {
    const table = $('#export-table').value;
    try {
      const blob = await download(`/admin/export.csv?${qs({ table })}`);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `reelio-${table}-${state.from}-to-${state.to}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) {
      toast(`Export failed: ${err.message}`, 'error');
    }
  });
  $('#visitor-search').addEventListener(
    'input',
    debounce(() => {
      state.visitorQuery = $('#visitor-search').value.trim();
      loadVisitors(true);
    }, 300)
  );
  $('#visitors-more').addEventListener('click', () => loadVisitors(false));
  $('#tz-note').textContent = `Days in UTC · hours in ${Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time'}`;
}

async function loadAll() {
  readRange();
  state.loaded = true;
  $('#range-note').textContent = '';
  const jobs = [loadSummary(), loadTrends(), loadHeatmap(), loadVideos(), loadUploads(), loadBreakdowns(), loadVisitors(true)];
  const results = await Promise.allSettled(jobs);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) toast(`Some parts of the report failed to load: ${failed.reason?.message || failed.reason}`, 'error', 6000);
}

// ---------------------------------------------------------------------------
// Overview tiles

async function loadSummary() {
  const s = await request(`/admin/report/summary?${qs()}`);
  if (!s.rawComplete) $('#range-note').textContent = 'Part of this range is older than the raw-data retention: unique visitors, durations and the visitor list only cover the retained period; totals use daily rollups.';
  const tiles = [
    ['Visits', nf.format(s.visits), `${nf.format(s.noConsentVisits)} more with analytics off`],
    ['Unique visitors', nf.format(s.uniqueVisitors), `${nf.format(s.newVisitors)} new · ${nf.format(s.returningVisitors)} returning`],
    ['Signed-in users', nf.format(s.signedInUsers), ''],
    ['Avg. visit', formatTime(s.avgVisitSeconds), `median ${formatTime(s.medianVisitSeconds)} (active time)`],
    ['Bounce rate', pct(s.bounceRate), 'visits with no interaction'],
    ['Watch time', hours(s.watchSeconds), `${nf.format(s.viewers)} viewers`],
    ['Plays', nf.format(s.plays), `${pct(s.completionRate)} completed`],
    ['Embed opens', nf.format(s.embedOpens), `${hours(s.embedOpenSeconds)} open time`],
    ['Cloud uploads', nf.format(s.uploadsCloud), formatBytes(s.uploadBytesCloud)],
    ['Local uploads', nf.format(s.uploadsLocal), formatBytes(s.uploadBytesLocal)],
    ['Failed uploads', nf.format(s.uploadsFailed), 'failed or cancelled'],
    ['URLs added', nf.format(s.urlsAdded), `${nf.format(s.standaloneVisits)} visits from installed app`],
  ];
  $('#tiles').innerHTML = tiles
    .map(
      ([label, value, sub]) =>
        `<div class="tile"><div class="tile-label">${escapeHtml(label)}</div><div class="tile-value">${escapeHtml(value)}</div>${
          sub ? `<div class="tile-sub">${escapeHtml(sub)}</div>` : ''
        }</div>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Trend charts: one series per chart (no dual axes), thin bars, hover tooltip, table fallback.

const tooltip = () => $('#chart-tooltip');

function showTip(event, html) {
  const tip = tooltip();
  tip.innerHTML = html;
  tip.hidden = false;
  const pad = 12;
  const { innerWidth } = window;
  const rect = tip.getBoundingClientRect();
  let x = event.clientX + pad;
  if (x + rect.width > innerWidth - 8) x = event.clientX - rect.width - pad;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, event.clientY - rect.height - pad)}px`;
}

function hideTip() {
  tooltip().hidden = true;
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function barChart(container, points, { key, format, label }) {
  // A narrow viewBox keeps 11px axis text close to its real size when the SVG scales to the card width.
  const W = 380;
  const H = 170;
  const M = { top: 10, right: 6, bottom: 22, left: 40 };
  const iw = W - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const values = points.map((p) => p.value);
  const max = niceMax(Math.max(0, ...values));
  const n = points.length || 1;
  const step = iw / n;
  const gap = Math.min(2, step * 0.2);
  const bw = Math.max(1, Math.min(step - gap, 24)); // thin marks, even for short ranges
  const y = (v) => M.top + ih - (v / max) * ih;

  // Counts get integer gridlines only; a fractional midpoint would print as a duplicate label.
  const mid = max / 2;
  const ticks = key === 'watch_seconds' || Number.isInteger(mid) ? [0, mid, max] : [0, max];
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(label)} chart">`;
  for (const t of ticks) {
    svg += `<line class="grid-line" x1="${M.left}" x2="${W - M.right}" y1="${y(t)}" y2="${y(t)}"/>`;
    svg += `<text class="axis-label" x="${M.left - 6}" y="${y(t) + 4}" text-anchor="end">${escapeHtml(format(t, true))}</text>`;
  }
  points.forEach((p, i) => {
    const x = M.left + i * step + (step - bw) / 2;
    const h = Math.max(0, M.top + ih - y(p.value));
    const r = Math.min(4, bw / 2, h);
    const top = M.top + ih - h;
    // Rounded data-end at the top, square at the baseline.
    const path = h > 0
      ? `M${x},${M.top + ih} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${M.top + ih} Z`
      : '';
    svg += `<rect class="hit" data-i="${i}" x="${M.left + i * step}" y="${M.top}" width="${step}" height="${ih}"/>`;
    if (path) svg += `<path class="bar" data-i="${i}" d="${path}" pointer-events="none"/>`;
  });
  const labelIdx = n <= 1 ? [0] : [0, Math.floor((n - 1) / 2), n - 1];
  for (const i of [...new Set(labelIdx)]) {
    if (!points[i]) continue;
    const anchor = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
    const x = i === 0 ? M.left : i === n - 1 ? W - M.right : M.left + i * step + step / 2;
    svg += `<text class="axis-label" x="${x}" y="${H - 6}" text-anchor="${anchor}">${escapeHtml(points[i].label)}</text>`;
  }
  svg += '</svg>';

  const rows = points.map((p) => `<tr><td>${escapeHtml(p.label)}</td><td class="num">${escapeHtml(format(p.value))}</td></tr>`).join('');
  container.innerHTML = `${svg}<details><summary>Show table</summary><div class="table-wrap"><table class="data-table"><thead><tr><th>${
    points.length > 31 ? 'Day' : 'Period'
  }</th><th class="num">${escapeHtml(label)}</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;

  const svgEl = container.querySelector('svg');
  svgEl.addEventListener('pointermove', (event) => {
    const hit = event.target.closest('.hit');
    svgEl.querySelectorAll('.bar.active').forEach((b) => b.classList.remove('active'));
    if (!hit) return hideTip();
    const i = Number(hit.dataset.i);
    svgEl.querySelector(`.bar[data-i="${i}"]`)?.classList.add('active');
    showTip(event, `${escapeHtml(points[i].label)}<br><strong>${escapeHtml(format(points[i].value))}</strong> ${escapeHtml(label.toLowerCase())}`);
  });
  svgEl.addEventListener('pointerleave', () => {
    hideTip();
    svgEl.querySelectorAll('.bar.active').forEach((b) => b.classList.remove('active'));
  });
}

async function loadTrends() {
  const hourly = state.from === state.to;
  const data = await request(
    `/admin/report/timeseries?${qs({ metrics: 'visits,unique_visitors,watch_seconds', ...(hourly ? { bucket: 'hour', tz: String(TZ_MS) } : {}) })}`
  );
  const fmtLabel = (p) =>
    hourly
      ? new Date(p.t - TZ_MS).toLocaleTimeString(undefined, { hour: 'numeric' })
      : new Date(`${p.day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const formats = {
    visits: (v) => nf.format(Math.round(v)),
    unique_visitors: (v) => nf.format(Math.round(v)),
    watch_seconds: (v, axis) => (!axis ? hours(v) : v < 60 ? `${Math.round(v)}s` : v < 3600 ? `${Math.round(v / 60)}m` : `${(v / 3600).toFixed(v < 36000 ? 1 : 0)}h`),
  };
  const labels = { visits: 'Visits', unique_visitors: 'Unique visitors', watch_seconds: 'Watch time' };
  document.querySelectorAll('.chart[data-metric]').forEach((fig) => {
    const key = fig.dataset.metric;
    const points = data.points.map((p) => ({ label: fmtLabel(p), value: p[key] || 0 }));
    barChart(fig.querySelector('.chart-body'), points, { key, format: formats[key], label: labels[key] });
  });
}

async function loadHeatmap() {
  const data = await request(`/admin/report/heatmap?${qs({ tz: String(TZ_MS) })}`);
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const r of data.items) grid[r.dow][r.hour] = r.n;
  const max = Math.max(1, ...grid.flat());
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let html = '<span></span>';
  for (let h = 0; h < 24; h += 1) html += `<span class="hm-head">${h % 3 === 0 ? h : ''}</span>`;
  const order = [1, 2, 3, 4, 5, 6, 0];
  for (const d of order) {
    html += `<span class="hm-day">${days[d]}</span>`;
    for (let h = 0; h < 24; h += 1) {
      const v = grid[d][h];
      const strength = v ? 15 + Math.round((v / max) * 85) : 0;
      const bg = v ? `background: color-mix(in srgb, var(--accent) ${strength}%, var(--surface-2))` : '';
      html += `<span class="hm-cell" style="${bg}" data-tip="${days[d]} ${String(h).padStart(2, '0')}:00 · ${v} visit${v === 1 ? '' : 's'}"></span>`;
    }
  }
  const el = $('#heatmap');
  el.innerHTML = html;
  el.onpointermove = (event) => {
    const cell = event.target.closest('.hm-cell');
    if (cell) showTip(event, escapeHtml(cell.dataset.tip));
    else hideTip();
  };
  el.onpointerleave = hideTip;
}

// ---------------------------------------------------------------------------
// Videos and drop-off

async function loadVideos() {
  const sort = $('#video-sort').value;
  const data = await request(`/admin/report/videos?${qs({ sort })}`);
  const table = $('#videos-table');
  if (!data.items.length) {
    table.innerHTML = '<tbody><tr><td class="muted">No viewing in this range.</td></tr></tbody>';
    return;
  }
  table.innerHTML = `<thead><tr><th>Video</th><th>Source</th><th class="num">Viewers</th><th class="num">Plays</th><th class="num">Watch time</th><th class="num">Avg / play</th><th class="num">Completion</th></tr></thead><tbody>${data.items
    .map(
      (v) => `<tr class="${v.kind === 'video' ? 'clickable' : ''}" data-ref="${escapeHtml(v.videoRef)}" data-title="${escapeHtml(v.title || v.videoRef)}">
      <td>${escapeHtml(v.title || v.videoRef)}</td>
      <td>${escapeHtml(v.kind === 'embed' ? 'Embed' : v.source || 'video')}</td>
      <td class="num">${nf.format(v.viewers)}</td>
      <td class="num">${nf.format(v.plays)}</td>
      <td class="num">${v.kind === 'embed' ? `<span title="Open time; embeds hide playback">${hours(v.openSeconds)}*</span>` : hours(v.watchSeconds)}</td>
      <td class="num">${v.kind === 'embed' ? '—' : formatTime(v.avgWatchSeconds)}</td>
      <td class="num">${v.kind === 'embed' ? '—' : pct(v.completionRate)}</td>
    </tr>`
    )
    .join('')}</tbody>`;
  table.onclick = (event) => {
    const row = event.target.closest('tr.clickable');
    if (row) loadDropoff(row.dataset.ref, row.dataset.title);
  };
  $('#dropoff').hidden = true;
}

async function loadDropoff(videoRef, title) {
  const data = await request(`/admin/report/dropoff?${qs({ videoRef })}`);
  const panel = $('#dropoff');
  panel.hidden = false;
  panel.innerHTML = `<strong>Audience retention: ${escapeHtml(title)}</strong>
    <span class="muted">Share of ${data.sessions} viewing${data.sessions === 1 ? '' : 's'} that reached each point of the video.</span>
    <div class="dropoff-bars">${data.points
      .map((p) => `<span style="height:${Math.max(2, p.share * 100)}%" title="${p.pct}%: ${pct(p.share)}"></span>`)
      .join('')}</div>
    <div class="dropoff-axis">${data.points.map((p) => `<span>${p.pct}%</span>`).join('')}</div>`;
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------------------------------------------------------------------------
// Uploads

async function loadUploads() {
  const data = await request(`/admin/report/uploads?${qs()}`);
  const table = $('#uploads-table');
  if (!data.items.length) {
    table.innerHTML = '<tbody><tr><td class="muted">No uploads in this range.</td></tr></tbody>';
    return;
  }
  table.innerHTML = `<thead><tr><th>When</th><th>Who</th><th>Where to</th><th>Title</th><th class="num">Size</th><th class="num">Length</th><th>Result</th><th class="num">Upload time</th><th>From</th></tr></thead><tbody>${data.items
    .map((u) => {
      const cls = u.result === 'ok' ? 'pill-ok' : u.result === 'failed' ? 'pill-err' : '';
      const who = u.user || (u.visitorId ? `<button type="button" class="link" data-visitor="${escapeHtml(u.visitorId)}">${escapeHtml(u.visitorId.slice(0, 8))}</button>` : '—');
      return `<tr>
        <td>${escapeHtml(dateTime(u.at))}</td>
        <td>${u.user ? escapeHtml(u.user) : who}</td>
        <td>${u.destination === 'cloud' ? 'Cloud' : 'Browser'}</td>
        <td>${escapeHtml(u.title || '')}${u.reason && u.result !== 'ok' ? `<div class="muted">${escapeHtml(u.reason)}</div>` : ''}</td>
        <td class="num">${u.size ? formatBytes(u.size) : ''}</td>
        <td class="num">${u.duration ? formatTime(u.duration) : ''}</td>
        <td><span class="pill ${cls}">${escapeHtml(u.result)}</span></td>
        <td class="num">${u.uploadSeconds != null ? `${u.uploadSeconds} s` : ''}</td>
        <td>${escapeHtml([u.location, u.device].filter(Boolean).join(' · '))}</td>
      </tr>`;
    })
    .join('')}</tbody>`;
  table.onclick = (event) => {
    const btn = event.target.closest('[data-visitor]');
    if (btn) openVisitor(btn.dataset.visitor);
  };
}

// ---------------------------------------------------------------------------
// Breakdowns

const AUDIENCE = [
  ['country', 'Countries'],
  ['region', 'Regions'],
  ['city', 'Cities'],
  ['language', 'Languages'],
  ['referrer', 'Referrers'],
  ['campaign', 'Campaigns (utm_campaign)'],
  ['isp', 'Networks / ISPs'],
  ['entry', 'Landing view'],
];
const TECHNOLOGY = [
  ['device', 'Device type'],
  ['os', 'Operating system'],
  ['browser_version', 'Browser'],
  ['model', 'Device model'],
  ['screen', 'Screen size'],
  ['connection', 'Connection'],
];

async function loadBreakdowns() {
  const render = async (containerId, list) => {
    const container = $(containerId);
    container.innerHTML = list.map(([dim, title]) => `<div class="barlist" data-dim="${dim}"><h3>${escapeHtml(title)}</h3><p class="empty-note">Loading…</p></div>`).join('');
    await Promise.all(
      list.map(async ([dim]) => {
        const box = container.querySelector(`[data-dim="${dim}"]`);
        try {
          const data = await request(`/admin/report/breakdown?${qs({ dim, limit: '12' })}`);
          const max = Math.max(1, ...data.items.map((i) => i.value));
          box.querySelector('.empty-note').remove();
          box.insertAdjacentHTML(
            'beforeend',
            data.items.length
              ? `<ol>${data.items
                  .map(
                    (i) =>
                      `<li style="--w:${(i.value / max) * 100}%"><span class="bl-label" title="${escapeHtml(i.dim)}">${escapeHtml(i.dim || '(none)')}</span><span class="bl-value">${nf.format(i.value)} · ${pct(i.value / (data.total || 1))}</span></li>`
                  )
                  .join('')}</ol>`
              : '<p class="empty-note">No data.</p>'
          );
        } catch (err) {
          box.querySelector('.empty-note').textContent = `Could not load: ${err.message}`;
        }
      })
    );
  };
  await Promise.all([render('#audience', AUDIENCE), render('#technology', TECHNOLOGY)]);
}

// ---------------------------------------------------------------------------
// Visitors

async function loadVisitors(reset) {
  if (reset) state.visitorCursor = null;
  const params = new URLSearchParams({ ...(state.bots ? { bots: '1' } : {}), ...(state.visitorQuery ? { q: state.visitorQuery } : {}) });
  if (state.visitorCursor) params.set('cursor', state.visitorCursor);
  const data = await request(`/admin/visitors?${params}`);
  const table = $('#visitors-table');
  const rows = data.items
    .map(
      (v) => `<tr class="clickable" data-id="${escapeHtml(v.id)}">
      <td>${v.user ? escapeHtml(v.user.email || v.user.name) : `<span class="muted">${escapeHtml(v.id.slice(0, 8))}</span>`}${v.isBot ? ' <span class="pill">bot</span>' : ''}</td>
      <td>${escapeHtml(dateTime(v.firstSeenAt))}</td>
      <td>${escapeHtml(dateTime(v.lastSeenAt))}</td>
      <td class="num">${nf.format(v.visits)}</td>
      <td class="num">${formatTime(v.activeSeconds)}</td>
      <td class="num">${formatTime(v.watchSeconds)}</td>
      <td class="num">${nf.format(v.uploads)}</td>
      <td>${escapeHtml(v.lastLocation)}</td>
      <td>${escapeHtml(v.lastIp)}</td>
      <td>${escapeHtml(v.lastDevice)}</td>
    </tr>`
    )
    .join('');
  if (reset) {
    table.innerHTML = `<thead><tr><th>Visitor</th><th>First seen</th><th>Last seen</th><th class="num">Visits</th><th class="num">Active time</th><th class="num">Watch time</th><th class="num">Uploads</th><th>Last location</th><th>IP</th><th>Last device</th></tr></thead><tbody>${
      rows || '<tr><td colspan="10" class="muted">No visitors found.</td></tr>'
    }</tbody>`;
    table.onclick = (event) => {
      const row = event.target.closest('tr[data-id]');
      if (row) openVisitor(row.dataset.id);
    };
  } else {
    table.querySelector('tbody').insertAdjacentHTML('beforeend', rows);
  }
  state.visitorCursor = data.nextCursor;
  $('#visitors-more').hidden = !data.nextCursor;
}

const EVENT_TEXT = {
  view: (e) => `Opened ${e.detail?.view || 'a view'}`,
  search: (e) => `Searched (${e.detail?.length || 0} characters, ${e.detail?.matches ?? '?'} matches)`,
  filter: (e) => `Filtered by ${e.detail?.value}`,
  sort: (e) => `Sorted by ${e.detail?.value}`,
  video_open: (e) => `Opened “${e.detail?.title || e.videoRef}” (${e.detail?.source || 'video'}${e.detail?.provider ? `, ${e.detail.provider}` : ''})`,
  video_close: (e) =>
    e.detail?.kind === 'embed'
      ? `Closed embed after ${formatTime(e.detail?.openSeconds || 0)} open`
      : `Closed after watching ${formatTime(e.value || 0)}${e.detail?.completed ? ' (completed)' : ''}`,
  upload_local: (e) => `Saved “${e.detail?.title || 'a video'}” in the browser (${formatBytes(e.value || 0)}): ${e.detail?.result}`,
  upload_cloud: (e) => `Uploaded “${e.detail?.title || 'a video'}” to the cloud (${formatBytes(e.value || 0)}): ${e.detail?.result}`,
  url_added: (e) => `Added a ${e.detail?.provider || 'video'} link (${e.detail?.host || ''})`,
  video_renamed: () => 'Renamed a video',
  video_deleted: (e) => `Deleted a ${e.detail?.source || ''} video`,
  error: (e) => `Error: ${e.detail?.message || ''}`,
  consent: (e) => (e.detail?.granted ? 'Allowed analytics' : 'Turned analytics off'),
  sign_in: () => 'Signed in',
};

async function openVisitor(id) {
  const dialog = $('#visitor-dialog');
  const body = $('#visitor-body');
  body.innerHTML = '<p class="muted">Loading…</p>';
  dialog.showModal();
  try {
    const d = await request(`/admin/visitors/${encodeURIComponent(id)}`);
    const v = d.visitor;
    $('#visitor-title').textContent = v.user ? v.user.email || v.user.name : `Visitor ${v.id.slice(0, 8)}`;
    const watchTotal = d.sessions.filter((s) => s.kind === 'video').reduce((t, s) => t + s.watchedSeconds, 0);
    const visits = d.visits
      .map(
        (x) => `<div class="visit-card">
        <h4>${escapeHtml(dateTime(x.startedAt))} · ${formatTime(x.activeSeconds)} active</h4>
        <dl class="kv">
          <dt>IP</dt><dd>${escapeHtml(x.ip || `${x.ipPrefix || '—'} (raw IP expired)`)}</dd>
          <dt>Location</dt><dd>${escapeHtml([x.location.city, x.location.region, x.location.country, x.location.postal].filter(Boolean).join(', ') || '—')}${x.location.timezone ? ` · ${escapeHtml(x.location.timezone)}` : ''}</dd>
          <dt>Network</dt><dd>${escapeHtml([x.network.org, x.network.asn ? `AS${x.network.asn}` : '', x.network.colo ? `via ${x.network.colo}` : ''].filter(Boolean).join(' · ') || '—')}</dd>
          <dt>Device</dt><dd>${escapeHtml([x.device.type, x.device.model, x.device.os, x.device.browser].filter(Boolean).join(' · '))}</dd>
          <dt>Screen</dt><dd>${escapeHtml([x.device.screen, x.device.viewport ? `viewport ${x.device.viewport}` : '', x.device.dpr ? `${x.device.dpr}×` : '', x.device.touch ? 'touch' : '', x.device.connection, x.device.standalone ? 'installed app' : ''].filter(Boolean).join(' · '))}</dd>
          <dt>Language</dt><dd>${escapeHtml([x.device.languages, x.device.browserTz].filter(Boolean).join(' · '))}</dd>
          <dt>Came from</dt><dd>${escapeHtml(x.referrer || '(direct)')}${x.utm ? ` · ${escapeHtml(JSON.stringify(x.utm))}` : ''} · landed on ${escapeHtml(x.entryView || 'library')}</dd>
          <dt>User agent</dt><dd class="muted">${escapeHtml(x.userAgent || '')}</dd>
        </dl>
      </div>`
      )
      .join('');
    const timeline = [...d.events]
      .sort((a, b) => a.at - b.at)
      .map((e) => `<li><time>${escapeHtml(dateTime(e.at))}</time><span>${escapeHtml((EVENT_TEXT[e.type] || (() => e.type))(e))}</span></li>`)
      .join('');
    const sessions = d.sessions
      .map(
        (s) => `<tr><td>${escapeHtml(dateTime(s.startedAt))}</td><td>${escapeHtml(s.title || s.videoRef)}</td><td>${escapeHtml(s.kind)}</td>
        <td class="num">${s.kind === 'embed' ? `${formatTime((s.lastBeatAt - s.startedAt) / 1000)} open` : formatTime(s.watchedSeconds)}</td>
        <td class="num">${s.duration ? pct(Math.min(1, (s.maxPosition || 0) / s.duration)) : ''}</td><td>${s.completed ? 'Yes' : ''}</td></tr>`
      )
      .join('');
    body.innerHTML = `
      <dl class="kv">
        <dt>Visitor id</dt><dd>${escapeHtml(v.id)}</dd>
        <dt>Account</dt><dd>${v.user ? escapeHtml(`${v.user.name || ''} ${v.user.email || ''}`) : 'Not signed in'}</dd>
        <dt>First seen</dt><dd>${escapeHtml(dateTime(v.firstSeenAt))}${v.firstReferrer ? ` from ${escapeHtml(v.firstReferrer)}` : ''}</dd>
        <dt>Last seen</dt><dd>${escapeHtml(dateTime(v.lastSeenAt))}</dd>
        <dt>Visits</dt><dd>${nf.format(v.visitCount)}${v.isBot ? ' · flagged as bot' : ''}</dd>
        <dt>Watch time</dt><dd>${formatTime(watchTotal)} in ${d.sessions.length} viewing${d.sessions.length === 1 ? '' : 's'}</dd>
      </dl>
      <h3>Watched</h3>
      ${sessions ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>When</th><th>Video</th><th>Type</th><th class="num">Watched</th><th class="num">Reached</th><th>Completed</th></tr></thead><tbody>${sessions}</tbody></table></div>` : '<p class="muted">Nothing watched.</p>'}
      <h3>Timeline</h3>
      ${timeline ? `<ol class="timeline">${timeline}</ol>` : '<p class="muted">No events.</p>'}
      <h3>Visits</h3>
      ${visits || '<p class="muted">No visits retained.</p>'}`;
  } catch (err) {
    body.innerHTML = `<p class="muted">Could not load: ${escapeHtml(err.message)}</p>`;
  }
}

// ---------------------------------------------------------------------------

async function main() {
  initTheme();
  const dialog = $('#visitor-dialog');
  wireCloseButtons(dialog);
  closeOnBackdropClick(dialog);
  if (!isApiConfigured() || !isAuthConfigured()) {
    gate('Not configured', 'The visitor report needs the Reelio Worker and Google sign-in. Set API_BASE and GOOGLE_CLIENT_ID in js/config.js (see worker/README.md).');
    return;
  }
  initApi({ onUnauthorized: () => onUserChanged(null) });
  initFilters();
  if (getUser()) onUserChanged(getUser());
  else gate('Sign in required', 'Sign in with an admin Google account to see the visitor report.', { signIn: true });
  await initAuth({ onUserChanged, onError: (err) => toast(err.message, 'error') });
  if (!isSignedIn()) onUserChanged(null);
}

main().catch((err) => {
  console.error(err);
  toast(`Could not start the report: ${err.message}`, 'error', 8000);
});
