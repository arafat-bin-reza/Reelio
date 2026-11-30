// Reelio API Worker: router, CORS, error handling, and the nightly cron entry point.

import { json, errorResponse, corsHeaders, withHeaders, forbidden, notFound } from './http.js';
import { createContext } from './context.js';
import * as account from './routes/account.js';
import * as library from './routes/library.js';
import * as watch from './routes/watch.js';
import * as track from './routes/track.js';
import * as admin from './routes/admin.js';
import { runMaintenance } from './cron.js';

// [method, pattern, handler]. `:id` captures one path segment.
const ROUTES = [
  ['GET', '/', () => json({ name: 'reelio-api', ok: true })],
  ['POST', '/auth/google', account.signIn],
  ['POST', '/auth/logout', account.signOut],
  ['GET', '/me', account.me],
  ['DELETE', '/me', account.deleteMe],
  ['GET', '/audit', account.auditLog],

  ['GET', '/videos', library.listVideos],
  ['POST', '/videos', library.addVideo],
  ['PATCH', '/videos/:id', library.renameVideo],
  ['DELETE', '/videos/:id', library.removeVideo],
  ['POST', '/uploads/sign', library.signUpload],
  ['POST', '/uploads/:id/complete', library.completeUpload],
  ['POST', '/uploads/:id/fail', library.failUpload],

  ['POST', '/watch/heartbeat', watch.heartbeat],
  ['GET', '/watch/progress', watch.progress],
  ['GET', '/history/watch', watch.watchHistory],
  ['GET', '/history/uploads', watch.uploadHistory],

  ['POST', '/t/visit', track.visit],
  ['POST', '/t/events', track.events],
  ['POST', '/t/ping', track.ping],
  ['DELETE', '/t/me', track.forgetMe],

  ['GET', '/admin/report/summary', admin.summary],
  ['GET', '/admin/report/timeseries', admin.timeseries],
  ['GET', '/admin/report/breakdown', admin.breakdown],
  ['GET', '/admin/report/heatmap', admin.heatmap],
  ['GET', '/admin/report/videos', admin.videos],
  ['GET', '/admin/report/dropoff', admin.dropoff],
  ['GET', '/admin/report/uploads', admin.uploads],
  ['GET', '/admin/visitors', admin.visitorList],
  ['GET', '/admin/visitors/:id', admin.visitorDetail],
  ['GET', '/admin/export.csv', admin.exportCsv],
];

const COMPILED = ROUTES.map(([method, pattern, handler]) => ({
  method,
  handler,
  re: new RegExp(`^${pattern.replace(/:id/g, '([^/]+)')}$`),
}));

function match(method, path) {
  let pathMatched = false;
  for (const route of COMPILED) {
    const m = route.re.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (route.method === method) return { route, params: m.slice(1).map(decodeURIComponent) };
  }
  return { pathMatched };
}

export default {
  async fetch(request, env, executionCtx) {
    const cors = corsHeaders(request, env);
    if (cors === null) return errorResponse(forbidden('Origin not allowed.'));
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const found = match(request.method, path);
      if (!found.route) {
        const err = found.pathMatched ? Object.assign(notFound('Method not allowed.'), { status: 405, code: 'method_not_allowed' }) : notFound();
        return withHeaders(errorResponse(err), cors);
      }
      const ctx = createContext(request, env, executionCtx);
      const response = await found.route.handler(ctx, ...found.params);
      return withHeaders(response, cors);
    } catch (err) {
      return withHeaders(errorResponse(err), cors);
    }
  },

  async scheduled(event, env, executionCtx) {
    executionCtx.waitUntil(
      runMaintenance(env).then(
        (report) => console.log('maintenance', JSON.stringify(report)),
        (err) => console.error('maintenance failed', err?.stack || err)
      )
    );
  },
};
