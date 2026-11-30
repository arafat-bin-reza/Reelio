// Google sign-in (Google Identity Services) exchanged for a Reelio session token at the Worker.
// The session { token, user } is kept through storage.js. Only active when config.js has API_BASE and
// GOOGLE_CLIENT_ID; otherwise every export is a harmless no-op and the app stays fully local.

import { GOOGLE_CLIENT_ID, isAuthConfigured } from './config.js';
import { request } from './api.js';
import { getSession, setSession } from './storage.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';

let gisReady = null;
let onUserChanged = () => {};
let onError = () => {};

export { isAuthConfigured };

export function getUser() {
  return getSession()?.user || null;
}

export function isSignedIn() {
  return !!getSession();
}

function loadGis() {
  if (gisReady) return gisReady;
  gisReady = new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve();
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisReady = null;
      reject(new Error('Could not load Google sign-in.'));
    };
    document.head.appendChild(script);
  });
  return gisReady;
}

async function handleCredential(response) {
  try {
    const data = await request('/auth/google', { method: 'POST', body: { credential: response.credential }, auth: false });
    setSession({ token: data.token, user: data.user });
    onUserChanged(data.user);
  } catch (err) {
    onError(err);
  }
}

/** Loads GIS and validates any stored session. Calls onUserChanged(user|null) when the state changes. */
export async function initAuth(options = {}) {
  onUserChanged = options.onUserChanged || onUserChanged;
  onError = options.onError || onError;
  if (!isAuthConfigured()) return;

  try {
    await loadGis();
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: handleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: 'popup',
    });
  } catch (err) {
    onError(err);
  }

  // Refresh the stored profile (is_admin may have changed). A 401 clears the session inside api.js.
  if (getSession()) {
    try {
      const user = await request('/me');
      const session = getSession();
      if (session) setSession({ ...session, user });
      onUserChanged(user);
    } catch (err) {
      if (err.status === 401) onUserChanged(null);
    }
  }
}

/** Renders Google's sign-in button into `container`. */
export async function renderSignInButton(container) {
  if (!isAuthConfigured() || !container) return;
  try {
    await loadGis();
    container.innerHTML = '';
    window.google.accounts.id.renderButton(container, {
      type: 'standard',
      theme: document.documentElement.dataset.theme === 'light' ? 'outline' : 'filled_black',
      size: 'medium',
      text: 'signin',
      shape: 'pill',
    });
  } catch (err) {
    onError(err);
  }
}

export async function signOut() {
  const hadSession = !!getSession();
  if (hadSession) await request('/auth/logout', { method: 'POST' }).catch(() => {});
  setSession(null);
  try {
    window.google?.accounts?.id?.disableAutoSelect();
  } catch {
    /* ignore */
  }
  onUserChanged(null);
}

/** Permanently deletes the account and all its server data (videos, Cloudinary files, history, analytics). */
export async function deleteAccount() {
  await request('/me', { method: 'DELETE' });
  setSession(null);
  onUserChanged(null);
}
