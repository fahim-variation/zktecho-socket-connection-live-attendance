/**
 * Cloudflare runtime for the ZKTeco attendance bridge.
 *
 *   scanner ──plain HTTP──▶ Worker ──RPC──▶ BridgeHub (one Durable Object, SQLite)
 *   browser ──HTTPS / WSS──▶ Worker ──────▶   │  ├─ BridgeCore (src/core, shared with the Node bridge)
 *                                              │  ├─ WebSocket Hibernation fan-out
 *                                              │  └─ alarm(): offline detection + HR delivery/retries
 *   static dashboard (public/) is served by Workers Assets.
 *
 * One hub per deployment (addressed by name "main"): an office has one or a
 * few scanners, so a single coordination point is the simplest correct model.
 */
import { DurableObject } from 'cloudflare:workers';
import bridge from '../src/core/bridge.js';
import hrModule from '../src/core/hr.js';
import apiModule from '../src/core/api.js';
import { SqlStore } from './sql-store.mjs';

const { BridgeCore } = bridge;
const { HrForwarder } = hrModule;
const { routeApi, tokenFrom, isAuthorised } = apiModule;

const MAX_DEVICE_BODY = 1024 * 1024; // a scanner batch is a few KB; refuse anything absurd
const latin1 = new TextDecoder('latin1');

const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
/** Signed whole number (num() above only accepts positive values). */
const int = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

/** Structured logs (Workers Logs indexes the JSON fields). */
function log(level, tag, msg) {
  const line = JSON.stringify({ level, tag, msg });
  if (level === 'warn') console.warn(line);
  else console.log(line);
}

export class BridgeHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => SqlStore.migrate(ctx.storage.sql));
    // Keepalive pings from the dashboard are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    const timezone = env.TIMEZONE || 'Asia/Dhaka';
    this.token = env.DASHBOARD_TOKEN || '';
    this.core = new BridgeCore({
      store: new SqlStore(ctx.storage.sql),
      hr: new HrForwarder({
        enabled: env.HR_ENABLED !== 'false',
        url: env.HR_API_URL,
        timeoutMs: num(env.HR_TIMEOUT_MS, 10000),
        timezone,
      }),
      runtime: 'cloudflare',
      devicePort: env.DEVICE_PORT || 80,
      deviceTimeZone: env.DEVICE_TIMEZONE || null,
      clockCorrectionMin: int(env.DEVICE_CLOCK_CORRECTION_MIN, 0),
      timezone,
      allowedSerials: list(env.ALLOWED_SERIALS),
      offlineAfterSec: num(env.OFFLINE_AFTER_SEC, 300),
      retryDelaysSec: env.HR_RETRY_DELAYS_SEC === undefined ? undefined : list(env.HR_RETRY_DELAYS_SEC).map(Number),
      broadcast: (msg) => this.broadcast(msg),
      hooks: { log },
    });
  }

  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch (_) { /* socket already closing */ }
    }
  }

  /** Make sure an alarm exists for the next offline check / HR delivery. */
  async armAlarm() {
    const due = await this.core.nextDue();
    if (!due) return;
    const at = Math.max(Date.parse(due), Date.now() + 50);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    await this.core.tick();
    await this.armAlarm();
  }

  // ── RPC called by the Worker ───────────────────────────────────────────

  /** One ADMS request from a scanner. */
  async adms(req) {
    const out = await this.core.handleAdms(req);
    await this.armAlarm();
    return { status: out.status, body: out.body };
  }

  /** Dashboard REST API (token already checked by the Worker, and again here). */
  async api(req) {
    return routeApi(this.core, req, { token: this.token });
  }

  /** WebSocket upgrade (Hibernation API: idle sockets cost nothing). */
  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket upgrade', { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    for (const msg of await this.core.replay()) server.send(JSON.stringify(msg));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, 'closing'); } catch (_) { /* already closed */ }
  }

  webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch (_) { /* already closed */ }
  }
}

const text = (body, status, extra = {}) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const hub = env.HUB.getByName('main');
    const params = Object.fromEntries(url.searchParams);

    // ── scanner (ADMS) ──
    if (url.pathname.startsWith('/iclock/')) {
      const declared = Number(request.headers.get('content-length') || 0);
      if (declared > MAX_DEVICE_BODY) return text('too large', 413);
      const body = request.method === 'GET' || request.method === 'HEAD' ? '' : latin1.decode(await request.arrayBuffer());
      if (body.length > MAX_DEVICE_BODY) return text('too large', 413);
      const out = await hub.adms({
        method: request.method,
        path: url.pathname,
        query: params,
        body,
        remoteIp: request.headers.get('CF-Connecting-IP') || '',
      });
      // Scanners set their clock from the HTTP Date header. DEVICE_DATE_SHIFT_MIN moves that header
      // (minutes, subtracted from the real UTC time) for a scanner that ends up with a skewed clock.
      const shift = int(env.DEVICE_DATE_SHIFT_MIN, 0);
      const extra = shift ? { Date: new Date(Date.now() - shift * 60000).toUTCString() } : {};
      return text(out.body, out.status, extra);
    }

    // ── live socket ──
    if (url.pathname === '/ws') {
      if (!isAuthorised(env.DASHBOARD_TOKEN, tokenFrom(request.headers.get('Authorization'), params))) {
        return text('unauthorised', 401);
      }
      return hub.fetch(request);
    }

    // ── REST + health ──
    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) {
      if (url.pathname.startsWith('/api/') &&
          !isAuthorised(env.DASHBOARD_TOKEN, tokenFrom(request.headers.get('Authorization'), params))) {
        return Response.json({ error: 'unauthorised', message: 'A valid dashboard token is required.' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } });
      }
      const res = await hub.api({
        method: request.method,
        pathname: url.pathname,
        params,
        authorization: request.headers.get('Authorization') || '',
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    return env.ASSETS.fetch(request);
  },
};
