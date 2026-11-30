// /videos (synced library) and /uploads (signed Cloudinary uploads).

import { json, readJson, badRequest, notFound, HttpError, isUuid, str, num, page, parseJsonField } from '../http.js';
import { parseVideoUrl } from '../providers.js';
import { uploadSignature, expectedPublicId, getVideoResource, destroyVideo, thumbnailFor } from '../cloudinary.js';

function toClient(row) {
  return {
    id: row.id,
    title: row.title,
    source: row.source,
    url: row.url,
    embed: parseJsonField(row.embed_json),
    publicId: row.public_id,
    mimeType: row.mime_type,
    size: row.size,
    duration: row.duration,
    thumbnail: row.thumbnail,
    createdAt: row.created_at,
  };
}

async function ownVideo(ctx, user, id) {
  const row = await ctx.env.DB.prepare("SELECT * FROM videos WHERE id = ? AND user_id = ? AND status != 'deleted'").bind(id, user.id).first();
  if (!row) throw notFound('Video not found.');
  return row;
}

export async function listVideos(ctx) {
  const user = await ctx.requireUser();
  const { limit, offset, next } = page(ctx.url, 100, 200);
  const { results } = await ctx.env.DB.prepare(
    "SELECT * FROM videos WHERE user_id = ? AND status = 'ready' ORDER BY created_at DESC LIMIT ? OFFSET ?"
  )
    .bind(user.id, limit + 1, offset)
    .all();
  return json({ items: results.slice(0, limit).map(toClient), nextCursor: next(results) });
}

/** Adds an online (URL) video. The URL is re-parsed here; the client's embed data is not trusted. */
export async function addVideo(ctx) {
  const user = await ctx.requireUser();
  const body = await readJson(ctx.request);
  if (!isUuid(body.id)) throw badRequest('Invalid id.');
  const parsed = parseVideoUrl(body.url);
  if (!parsed) throw badRequest('This URL is not a supported video link.');
  const existing = await ctx.env.DB.prepare('SELECT user_id FROM videos WHERE id = ?').bind(body.id).first();
  if (existing) throw new HttpError(409, 'exists', 'A video with this id already exists.');

  const now = Date.now();
  const title = str(body.title, 200) || parsed.url;
  const thumbnail = parsed.thumbnail || (typeof body.thumbnail === 'string' && /^https:\/\//.test(body.thumbnail) ? body.thumbnail.slice(0, 1000) : null);
  await ctx.env.DB.prepare(
    `INSERT INTO videos (id, user_id, source, title, url, embed_json, duration, thumbnail, status, created_at, updated_at)
     VALUES (?, ?, 'online', ?, ?, ?, ?, ?, 'ready', ?, ?)`
  )
    .bind(body.id, user.id, title, parsed.url, parsed.embed ? JSON.stringify(parsed.embed) : null, num(body.duration, { min: 0 }), thumbnail, now, now)
    .run();
  await ctx.audit(user.id, 'video_added', body.id, { title, provider: parsed.embed?.provider || 'direct' });
  return json(toClient(await ownVideo(ctx, user, body.id)), 201);
}

export async function renameVideo(ctx, id) {
  const user = await ctx.requireUser();
  const row = await ownVideo(ctx, user, id);
  const body = await readJson(ctx.request);
  const title = str(body.title, 200);
  if (!title || !title.trim()) throw badRequest('Title is required.');
  await ctx.env.DB.prepare('UPDATE videos SET title = ?, updated_at = ? WHERE id = ?').bind(title.trim(), Date.now(), id).run();
  await ctx.audit(user.id, 'video_renamed', id, { from: row.title, title: title.trim() });
  return json({ ok: true });
}

/** Soft delete (history keeps the row) plus a permanent Cloudinary destroy for cloud uploads. */
export async function removeVideo(ctx, id) {
  const user = await ctx.requireUser();
  const row = await ownVideo(ctx, user, id);
  let cloudDeleted = false;
  if (row.public_id) {
    cloudDeleted = await destroyVideo(ctx.env, row.public_id);
    if (!cloudDeleted) throw new HttpError(502, 'cloudinary_error', 'The file could not be deleted from Cloudinary. Try again.');
  }
  const now = Date.now();
  await ctx.env.DB.prepare("UPDATE videos SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?").bind(now, now, id).run();
  await ctx.audit(user.id, 'video_deleted', id, { title: row.title, source: row.source });
  if (cloudDeleted) await ctx.audit(user.id, 'cloud_destroyed', id, { publicId: row.public_id });
  return json({ ok: true, cloudDeleted });
}

// ---------------------------------------------------------------------------
// Signed uploads

export async function signUpload(ctx) {
  const { env } = ctx;
  const user = await ctx.requireUser();
  const body = await readJson(ctx.request);
  if (!isUuid(body.id)) throw badRequest('Invalid id.');
  const size = num(body.size, { min: 0 });
  const maxBytes = Number(env.MAX_UPLOAD_BYTES) || 100 * 1024 * 1024;
  if (!size) throw badRequest('Missing file size.');
  if (size > maxBytes) throw new HttpError(413, 'too_large', `Files larger than ${Math.round(maxBytes / 1048576)} MB cannot be uploaded to the cloud.`);
  if (body.mimeType && !/^video\//.test(String(body.mimeType))) throw badRequest('Only video files can be uploaded.');

  // Per-user daily quota (count and bytes, last 24 h, failed uploads excluded).
  const since = Date.now() - 24 * 3600 * 1000;
  const usage = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM videos WHERE user_id = ? AND source = 'cloud' AND created_at > ? AND status != 'failed'"
  )
    .bind(user.id, since)
    .first();
  const maxCount = Number(env.DAILY_UPLOAD_LIMIT) || 20;
  const maxDaily = Number(env.DAILY_UPLOAD_BYTES) || 1024 ** 3;
  if (usage.n >= maxCount || usage.bytes + size > maxDaily) {
    throw new HttpError(429, 'quota', 'Daily cloud upload limit reached. Try again tomorrow or save the video in this browser.');
  }

  const existing = await env.DB.prepare('SELECT user_id FROM videos WHERE id = ?').bind(body.id).first();
  if (existing) throw new HttpError(409, 'exists', 'A video with this id already exists.');

  const now = Date.now();
  const title = str(body.title, 200) || 'Untitled';
  const signature = await uploadSignature(env, { userId: user.id, videoId: body.id });
  await env.DB.prepare(
    `INSERT INTO videos (id, user_id, source, title, public_id, mime_type, size, status, created_at, updated_at)
     VALUES (?, ?, 'cloud', ?, ?, ?, ?, 'uploading', ?, ?)`
  )
    .bind(body.id, user.id, title, signature.params.public_id, str(body.mimeType, 100), size, now, now)
    .run();
  await ctx.audit(user.id, 'upload_signed', body.id, { title, size });
  return json(signature);
}

/** Confirms an upload with the Cloudinary Admin API before marking it ready (the client's word is not enough). */
export async function completeUpload(ctx, id) {
  const { env } = ctx;
  const user = await ctx.requireUser();
  const row = await env.DB.prepare("SELECT * FROM videos WHERE id = ? AND user_id = ? AND source = 'cloud'").bind(id, user.id).first();
  if (!row) throw notFound('Upload not found.');
  if (row.status === 'ready') return json({ url: row.url, size: row.size, duration: row.duration, thumbnail: row.thumbnail });
  if (row.status !== 'uploading') throw new HttpError(409, 'bad_state', `This upload is ${row.status}.`);

  const body = await readJson(ctx.request);
  const publicId = expectedPublicId(user.id, id);
  if (body.publicId && body.publicId !== publicId) throw badRequest('Unexpected public id.');
  const resource = await getVideoResource(env, publicId);
  if (!resource) throw new HttpError(409, 'not_uploaded', 'Cloudinary has no file for this upload yet.');

  const maxBytes = Number(env.MAX_UPLOAD_BYTES) || 100 * 1024 * 1024;
  if (resource.bytes > maxBytes) {
    await destroyVideo(env, publicId);
    await env.DB.prepare("UPDATE videos SET status = 'failed', error = 'too large', updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
    throw new HttpError(413, 'too_large', 'The uploaded file is over the size limit and was removed.');
  }

  const result = {
    url: resource.secure_url,
    size: resource.bytes,
    duration: Number.isFinite(resource.duration) ? resource.duration : null,
    thumbnail: thumbnailFor(env, publicId),
  };
  await env.DB.prepare(
    "UPDATE videos SET status = 'ready', url = ?, size = ?, duration = ?, thumbnail = ?, mime_type = COALESCE(mime_type, ?), updated_at = ? WHERE id = ?"
  )
    .bind(result.url, result.size, result.duration, result.thumbnail, resource.format ? `video/${resource.format}` : null, Date.now(), id)
    .run();
  await ctx.audit(user.id, 'upload_ready', id, { title: row.title, size: result.size, duration: result.duration });
  return json(result);
}

export async function failUpload(ctx, id) {
  const user = await ctx.requireUser();
  const row = await ctx.env.DB.prepare("SELECT * FROM videos WHERE id = ? AND user_id = ? AND source = 'cloud'").bind(id, user.id).first();
  if (!row) throw notFound('Upload not found.');
  if (row.status !== 'uploading') return json({ ok: true });
  const body = await readJson(ctx.request);
  const error = str(body.error, 200) || 'failed';
  await ctx.env.DB.prepare("UPDATE videos SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(error, Date.now(), id).run();
  await ctx.audit(user.id, 'upload_failed', id, { title: row.title, error });
  return json({ ok: true });
}
