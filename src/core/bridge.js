'use strict';
/**
 * BridgeCore — everything the bridge does that does not depend on the runtime:
 * device registry, scan dedupe, HR forwarding (with retries), live broadcast,
 * dashboard state. The Node server and the Cloudflare Durable Object both wrap
 * this class and only supply: a store, a `broadcast`, and their transport.
 */
const { handleAdmsRequest } = require('./adms');
const { decorate, normaliseListParams, toCsv } = require('./scans');
const { localDate } = require('./time');

const DEFAULT_RETRY_SEC = [30, 120, 600];

class BridgeCore {
  /**
   * @param {object} o
   * @param {object} o.store                 MemoryStore or SqlStore
   * @param {{enabled:boolean,send:Function}} o.hr   HrForwarder
   * @param {(msg:object)=>void} [o.broadcast]
   * @param {object} [o.hooks]               onScans(fresh), onDevice(event,sn), onHr(scan,result), log(level,tag,msg)
   * @param {string[]} [o.allowedSerials]    empty = accept any serial
   * @param {number} [o.offlineAfterSec]
   * @param {string} [o.timezone]
   * @param {number[]} [o.retryDelaysSec]
   * @param {string} [o.runtime]             'node' | 'cloudflare'
   * @param {string|null} [o.pullCommand]
   * @param {number} [o.clockCorrectionMin]  minutes added to every time the scanner reports (e.g. -120 when its clock runs 2 h ahead)
   * @param {string|number|null} [o.deviceTimeZone]  hours east of UTC sent to the scanner in the handshake (null = don't send)
   * @param {number|string} [o.devicePort]   port the scanner must be configured with (shown in the dashboard help)
   */
  constructor(o) {
    this.store = o.store;
    this.hr = o.hr;
    this.broadcast = o.broadcast || (() => {});
    this.hooks = o.hooks || {};
    this.allowed = new Set((o.allowedSerials || []).map((s) => String(s).trim()).filter(Boolean));
    this.offlineAfterSec = o.offlineAfterSec || 300;
    this.timezone = o.timezone;
    this.retryDelaysSec = o.retryDelaysSec || DEFAULT_RETRY_SEC;
    this.runtime = o.runtime || 'node';
    this.pullCommand = o.pullCommand || null;
    this.clockCorrectionMin = Number(o.clockCorrectionMin) || 0;
    this.deviceTimeZone = o.deviceTimeZone === undefined ? null : o.deviceTimeZone;
    this.devicePort = o.devicePort || null;
    this.startedAt = new Date().toISOString();
    this._rejectedAt = new Map();
    this._hrBusy = false;
  }

  log(level, tag, msg) { if (this.hooks.log) this.hooks.log(level, tag, msg); }

  isAllowed(sn) { return this.allowed.size === 0 || this.allowed.has(sn); }

  /**
   * Handle one ADMS HTTP request from a scanner.
   * @param {{method:string,path:string,query:object,body:string,remoteIp?:string,fallbackSn?:string}} req
   * @returns {Promise<{status:number, body:string, kind?:string}>}
   */
  async handleAdms(req) {
    const query = req.query || {};
    const sn = query.SN || query.sn || req.fallbackSn || '';
    const now = new Date();
    const nowIso = now.toISOString();

    if (!this.isAllowed(sn)) {
      const last = this._rejectedAt.get(sn) || 0;
      if (Date.now() - last > 3600e3) {
        this._rejectedAt.set(sn, Date.now());
        await this.store.addEvent({ at: nowIso, kind: 'rejected', sn, msg: `Serial ${sn || '(none)'} is not on the allow-list` });
        this.log('warn', 'ADMS', `Rejected unknown serial "${sn}" from ${req.remoteIp || '?'} — add it to allowedSerials to accept it`);
      }
      return { status: 403, body: 'FORBIDDEN', kind: 'rejected' };
    }

    const dev = sn ? await this.store.getDevice(sn) : null;
    const res = handleAdmsRequest(req, {
      deviceInfo: dev && dev.info, lastClock: dev && dev.lastClock,
      pullCommand: this.pullCommand, deviceTimeZone: this.deviceTimeZone, clockCorrectionMin: this.clockCorrectionMin, now,
    });

    if (sn) {
      const { device, transition } = await this.store.touchDevice(sn, {
        ip: String(req.remoteIp || '').replace(/^::ffff:/, ''),
        info: res.info, lastClock: res.lastClock, nowIso,
      });
      if (transition) await this._deviceEvent(transition, sn, nowIso);
      else if (res.info) this.broadcast({ type: 'devices', data: [device] });
    }

    if (res.records.length) await this.ingest(sn, res.records);
    else if (res.kind === 'data' && res.lineCount) {
      this.log('log', 'ADMS', `DATA table=${res.table} from ${sn} — ${res.lineCount} line(s) received`);
    }
    return { status: 200, body: res.reply, kind: res.kind };
  }

  async _deviceEvent(event, sn, nowIso) {
    await this.store.addEvent({ at: nowIso, kind: event, sn, msg: `Scanner ${event}` });
    if (this.hooks.onDevice) this.hooks.onDevice(event, sn);
    this.broadcast({ type: 'device', data: { event, serialNumber: sn || null, at: nowIso } });
    const dev = sn ? await this.store.getDevice(sn) : null;
    if (dev) this.broadcast({ type: 'devices', data: [dev] });
  }

  /** Used by the legacy raw-line TCP protocol (REGISTER / DATA …) to report presence. */
  async legacyDeviceEvent(event, sn, ip) {
    const nowIso = new Date().toISOString();
    if (event === 'disconnected') {
      if (sn) await this.store.setOffline(sn);
      await this._deviceEvent('disconnected', sn, nowIso);
      return;
    }
    if (!sn) return;
    const { transition } = await this.store.touchDevice(sn, { ip, nowIso });
    if (transition) await this._deviceEvent(transition, sn, nowIso);
  }

  /** Dedupe, store, announce and queue HR delivery. Returns the fresh scans. */
  async ingest(sn, records) {
    for (const r of records) decorate(r, this.timezone);
    const initial = this.hr && this.hr.enabled ? 'pending' : 'disabled';
    const fresh = await this.store.addScans(sn, records, initial);
    if (!fresh.length) return [];
    if (this.hooks.onScans) this.hooks.onScans(fresh);
    this.broadcast({ type: 'attendance', data: fresh });
    if (initial === 'pending' && this.hooks.scheduleHr) this.hooks.scheduleHr();
    return fresh;
  }

  /** Deliver every due HR request. Safe to call repeatedly (single-flight). */
  async processHrQueue() {
    if (this._hrBusy || !this.hr || !this.hr.enabled) return;
    this._hrBusy = true;
    try {
      for (;;) {
        const due = await this.store.dueHr(new Date().toISOString(), 10);
        if (!due.length) break;
        await Promise.all(due.map((s) => this._deliver(s)));
      }
    } finally {
      this._hrBusy = false;
    }
  }

  async _deliver(scan) {
    const result = await this.hr.send(scan);
    const attempts = (scan.hrAttempts || 0) + 1;
    let patch;
    if (result.ok) {
      patch = { hrStatus: 'sent', hrAttempts: attempts, hrResp: result.resp, hrNext: '' };
    } else if (attempts <= this.retryDelaysSec.length) {
      const delay = this.retryDelaysSec[attempts - 1];
      patch = { hrStatus: 'retry', hrAttempts: attempts, hrResp: result.resp,
        hrNext: new Date(Date.now() + delay * 1000).toISOString() };
    } else {
      patch = { hrStatus: 'failed', hrAttempts: attempts, hrResp: result.resp, hrNext: '' };
    }
    const updated = await this.store.patchScan(scan.id, patch);
    if (this.hooks.onHr) this.hooks.onHr(updated || { ...scan, ...patch }, result);
    this.broadcast({ type: 'hr', data: { id: scan.id, hrStatus: patch.hrStatus, hrAttempts: attempts, hrResp: patch.hrResp } });
    if (patch.hrStatus === 'failed') {
      await this.store.addEvent({ at: new Date().toISOString(), kind: 'hr-failed', sn: scan.serialNumber,
        msg: `HR delivery failed for employee ${scan.userId} (${patch.hrResp})` });
    }
  }

  /** Operator action: queue a failed delivery again. */
  async retryHr(id) {
    const s = await this.store.getScan(id);
    if (!s || (s.hrStatus !== 'failed' && s.hrStatus !== 'retry')) return null;
    const updated = await this.store.patchScan(id, { hrStatus: 'pending', hrAttempts: 0, hrNext: new Date().toISOString() });
    this.broadcast({ type: 'hr', data: { id, hrStatus: 'pending', hrAttempts: 0, hrResp: '' } });
    if (this.hooks.scheduleHr) this.hooks.scheduleHr();
    return updated;
  }

  /** Mark silent devices offline. Returns the serials that just went offline. */
  async sweep() {
    const cutoff = new Date(Date.now() - this.offlineAfterSec * 1000).toISOString();
    const gone = await this.store.markOffline(cutoff);
    for (const sn of gone) {
      this.log('warn', 'ADMS', `Device ${sn} offline (no request within ${this.offlineAfterSec}s)`);
      await this._deviceEvent('disconnected', sn, new Date().toISOString());
    }
    return gone;
  }

  /** ISO time of the next thing that needs attention (offline check or HR retry). */
  async nextDue() {
    const a = await this.store.nextOfflineAt(this.offlineAfterSec * 1000);
    const b = this.hr && this.hr.enabled ? await this.store.nextHrDue() : null;
    return [a, b].filter(Boolean).sort()[0] || null;
  }

  async tick() { await this.sweep(); await this.processHrQueue(); }

  // ── dashboard read models ──────────────────────────────────────────────

  async state() {
    const now = new Date();
    const today = localDate(now, this.timezone);
    const [devices, stats, hr, total, recent, events] = await Promise.all([
      this.store.listDevices(), this.store.dayStats(today), this.store.hrCounts(),
      this.store.totalScans(), this.store.recent(20), this.store.listEvents(30),
    ]);
    return {
      runtime: this.runtime,
      serverTime: now.toISOString(),
      startedAt: this.startedAt,
      timezone: this.timezone || null,
      today,
      config: { offlineAfterSec: this.offlineAfterSec, hrEnabled: !!(this.hr && this.hr.enabled),
        serialAllowList: this.allowed.size > 0, devicePort: this.devicePort },
      devices, stats: { ...stats, total, hr }, recent, events,
    };
  }

  /** Messages a freshly connected WebSocket client receives (snapshot first). */
  async replay() {
    const st = await this.state();
    const msgs = [{ type: 'snapshot', data: st }];
    const last = st.devices.slice().sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1))[0];
    if (last) {
      msgs.push({ type: 'device', data: { event: last.online ? 'connected' : 'disconnected', serialNumber: last.sn, at: last.lastSeen } });
    }
    const recent = await this.store.recent(50);
    if (recent.length) msgs.push({ type: 'attendance', data: recent });
    return msgs;
  }

  async listScans(params) {
    const p = normaliseListParams(params);
    const { items, total } = await this.store.listScans(p);
    return { items, total, limit: p.limit, offset: p.offset, filters: { date: p.date, q: p.q, sn: p.sn, hr: p.hr, dir: p.dir } };
  }

  async scansCsv(params) {
    const p = normaliseListParams({ ...params, limit: 200, offset: 0 });
    const out = [];
    for (let off = 0; off < 10000; off += 200) {
      const { items } = await this.store.listScans({ ...p, offset: off });
      out.push(...items);
      if (items.length < 200) break;
    }
    return toCsv(out);
  }
}

module.exports = { BridgeCore };
