// Public configuration. NOTHING here is secret: the Cloudinary cloud name, an UNSIGNED upload preset, the
// Worker URL and the Google OAuth client id are all meant to be public. NEVER put the Cloudinary API secret,
// the session secret or any token here: deploy.yml publishes the repo root.

// ---------------------------------------------------------------------------
// Cloudinary

// Master switch for cloud uploads. With the Worker configured (API_BASE + GOOGLE_CLIENT_ID) and the user signed
// in, uploads are SIGNED by the Worker. Otherwise (no Worker, or signed out), when uploadPreset is set, they use
// the unsigned preset.
export const CLOUD_ENABLED = true;

export const CLOUDINARY = {
  cloudName: 'jdef8ixr',
  // Unsigned preset (Settings → Upload → Upload presets). The account uses Dynamic folders, so the
  // preset sets `asset_folder: reelio`; the client does not send a folder.
  // Also used for anonymous (signed-out) uploads while the Worker is on. Set to '' (and delete the preset in
  // the console) to require sign-in for cloud uploads.
  uploadPreset: 'reelio_unsigned',
  // Path segment used for thumbnails. Inline by default; once the named transformation `reelio_thumb`
  // exists and Strict transformations is on, change this to 't_reelio_thumb'.
  thumbnailTransformation: 'so_1,w_480,c_fill',
  maxBytes: 100 * 1024 * 1024, // Cloudinary free plan video limit
  chunkBytes: 20 * 1024 * 1024, // files above this are sent in chunks (Cloudinary minimum chunk is 5 MB)
  // Videos carrying this tag are added as default (bundled) videos for every visitor. Needs "Resource list"
  // unrestricted under Settings → Security. Empty = off.
  defaultTag: '',
};

/** Unsigned uploads are possible (no Worker needed). */
export function isCloudConfigured() {
  return CLOUD_ENABLED && !!CLOUDINARY.cloudName && !!CLOUDINARY.uploadPreset;
}

/** Tag-based default videos are on. Listing does not upload, so no preset is needed. */
export function isCloudListEnabled() {
  return !!CLOUDINARY.cloudName && !!CLOUDINARY.defaultTag;
}

// ---------------------------------------------------------------------------
// Cloudflare Worker (see worker/README.md). Empty = no backend: the app works fully locally, as before.

// e.g. 'https://reelio-api.<account>.workers.dev' (no trailing slash). For local development use
// 'http://localhost:8787' together with `npx wrangler dev` in worker/.
export const API_BASE = 'https://reelio-api.mixtape-audit-collector.workers.dev';

// Google OAuth client id (type Web) from the Google Cloud console. Empty = sign-in hidden.
export const GOOGLE_CLIENT_ID = '1073012524370-n8c9g55g0vks8ed4c2q1f1ve3tto7637.apps.googleusercontent.com';

export function isApiConfigured() {
  return !!API_BASE;
}

export function isAuthConfigured() {
  return !!API_BASE && !!GOOGLE_CLIENT_ID;
}
