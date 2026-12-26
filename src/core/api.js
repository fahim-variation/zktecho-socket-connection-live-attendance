'use strict';
/**
 * Dashboard REST API — one router shared by the Node server and the Worker.
 *
 *   GET  /health
 *   GET  /api/state                 devices, today's numbers, recent scans, events
 *   GET  /api/scans?date&q&sn&hr&dir&limit&offset
 *   GET  /api/scans.csv?…           same filters, CSV download
 *   POST /api/scans/:id/retry       queue a failed HR delivery again
 *
 * Auth: when a dashboard token is configured every /api route (and the
 * WebSocket) needs it, as `Authorization: Bearer <token>` or `?token=`.
 * /health stays open so uptime checks work.
 */

/** Constant-time string comparison (no Node/Workers-specific API needed). */
function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

function tokenFrom(authHeader, params) {
  const m = /^Bearer\s+(.+)$/i.exec(authHeader || '');
  return m ? m[1].trim() : (params && params.token) || '';
}

function isAuthorised(expected, given) {
  if (!expected) return true;
  return !!given && safeEqual(expected, given);
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function json(status, obj) {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(obj) };
}

/**
 * @param {import('./bridge').BridgeCore} core
 * @param {{method:string, pathname:string, params:Record<string,string>, authorization?:string}} req
 * @param {{token?:string}} [opts]
 * @returns {Promise<{status:number, headers:object, body:string}|null>} null = not an API path
 */
async function routeApi(core, req, opts = {}) {
  const { method, pathname, params } = req;

  if (pathname === '/health') {
    return json(200, { ok: true, runtime: core.runtime, time: new Date().toISOString() });
  }
  if (!pathname.startsWith('/api/')) return null;

  if (!isAuthorised(opts.token, tokenFrom(req.authorization, params))) {
    return json(401, { error: 'unauthorised', message: 'A valid dashboard token is required.' });
  }

  if (method === 'GET' && pathname === '/api/state') return json(200, await core.state());
  if (method === 'GET' && pathname === '/api/scans') return json(200, await core.listScans(params));
  if (method === 'GET' && pathname === '/api/scans.csv') {
    return {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="attendance.csv"', 'Cache-Control': 'no-store' },
      body: await core.scansCsv(params),
    };
  }
  const retry = /^\/api\/scans\/(\d+)\/retry$/.exec(pathname);
  if (retry) {
    if (method !== 'POST') return json(405, { error: 'method-not-allowed' });
    const scan = await core.retryHr(Number(retry[1]));
    return scan ? json(200, { ok: true, scan }) : json(409, { error: 'not-retryable', message: 'Only failed or retrying deliveries can be sent again.' });
  }
  return json(404, { error: 'not-found' });
}

module.exports = { routeApi, tokenFrom, isAuthorised, safeEqual };
