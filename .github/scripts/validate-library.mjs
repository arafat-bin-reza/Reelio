// Validates data/library.json (the default videos every visitor gets). Run: node .github/scripts/validate-library.mjs
// Errors fail the run (CI blocks the Pages deploy); warnings are printed but do not fail.
// URL rules come from worker/src/providers.js, the server copy of js/online.js PROVIDERS.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseVideoUrl } from '../../worker/src/providers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const file = process.argv[2] || join(root, 'data', 'library.json');

const errors = [];
const warnings = [];
const err = (where, msg) => errors.push(`${where}: ${msg}`);
const warn = (where, msg) => warnings.push(`${where}: ${msg}`);

let entries;
try {
  entries = JSON.parse(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`::error file=data/library.json::Invalid JSON: ${e.message}`);
  process.exit(1);
}
if (!Array.isArray(entries)) {
  console.error('::error file=data/library.json::The top level must be an array.');
  process.exit(1);
}

const ids = new Map();
const urls = new Map();
const DIRECT_EXT = /\.(mp4|m4v|webm|ogv|ogg|mov)(\?.*)?$/i;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

entries.forEach((e, i) => {
  const where = `entry ${i}${e && typeof e.id === 'string' ? ` (${e.id})` : ''}`;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return err(where, 'must be an object');

  // id
  if (typeof e.id !== 'string' || !e.id) err(where, 'missing "id"');
  else {
    if (!ID_RE.test(e.id)) err(where, 'id may only contain letters, digits, ".", "_" and "-"');
    if (ids.has(e.id)) err(where, `duplicate id (also entry ${ids.get(e.id)})`);
    ids.set(e.id, i);
  }

  // title
  if (e.title !== undefined) {
    if (typeof e.title !== 'string' || !e.title.trim()) err(where, '"title" must be a non-empty string');
    else if (e.title !== e.title.trim()) err(where, `title has leading or trailing whitespace: ${JSON.stringify(e.title)}`);
  } else warn(where, 'no "title" (the id is shown instead)');

  // url / cloudinary
  if (!e.url && !e.cloudinary) err(where, 'needs "url" or "cloudinary"');
  if (e.cloudinary !== undefined) {
    if (typeof e.cloudinary !== 'string' || !/^[\w./-]+$/.test(e.cloudinary)) err(where, '"cloudinary" must be a Cloudinary public id');
    else if (typeof e.id === 'string' && e.id !== `cloudinary-${e.cloudinary.replace(/\//g, '-')}`) {
      warn(where, `id should be "cloudinary-${e.cloudinary.replace(/\//g, '-')}" by convention`);
    }
  }
  if (e.url !== undefined) {
    if (typeof e.url !== 'string' || e.url !== e.url.trim() || !e.url) err(where, '"url" must be a non-empty string without surrounding spaces');
    else if (e.url.startsWith('./')) {
      if (!DIRECT_EXT.test(e.url)) warn(where, 'relative url does not look like a video file');
    } else {
      const parsed = parseVideoUrl(e.url);
      if (!parsed) err(where, `unsupported url: ${e.url} (short share links and non-http(s) URLs cannot play)`);
      else {
        const key = parsed.embed ? `${parsed.embed.provider}:${parsed.embed.videoId}` : parsed.url;
        if (urls.has(key)) warn(where, `same video as entry ${urls.get(key)}`);
        urls.set(key, i);
        if (!parsed.embed && !DIRECT_EXT.test(new URL(parsed.url).pathname)) warn(where, 'direct url does not end in a video extension');
        if (parsed.embed?.provider === 'youtube' && typeof e.id === 'string' && e.id.startsWith('youtube-') && e.id !== `youtube-${parsed.embed.videoId}`) {
          warn(where, `id does not match the YouTube video (${parsed.embed.videoId}). Keep it if already published (changing it re-adds the video for existing visitors); new entries should use youtube-<videoId>`);
        }
        if (e.videoId !== undefined && parsed.embed && e.videoId !== parsed.embed.videoId) {
          warn(where, `"videoId" (${e.videoId}) does not match the url (${parsed.embed.videoId}); the field is ignored by the app`);
        }
      }
    }
  }

  // optional fields
  if (e.duration !== undefined && !(typeof e.duration === 'number' && e.duration >= 0 && Number.isFinite(e.duration))) {
    err(where, '"duration" must be a number of seconds');
  }
  if (e.thumbnail !== undefined && !(typeof e.thumbnail === 'string' && (/^https:\/\//.test(e.thumbnail) || e.thumbnail.startsWith('./')))) {
    err(where, '"thumbnail" must be an https:// or ./relative URL');
  }
  if (e.mimeType !== undefined && !(typeof e.mimeType === 'string' && /^video\//.test(e.mimeType))) err(where, '"mimeType" must start with video/');
});

for (const w of warnings) console.log(`::warning file=data/library.json::${w}`);
for (const e of errors) console.log(`::error file=data/library.json::${e}`);
console.log(`\n${entries.length} entries, ${errors.length} error(s), ${warnings.length} warning(s)`);
process.exit(errors.length ? 1 : 0);
