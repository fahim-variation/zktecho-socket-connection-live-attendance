'use strict';
/**
 * In-memory store used by the local Node bridge (optionally mirrored to a
 * JSON-lines file by an injected `persist`). Implements the same async
 * interface as worker/sql-store.mjs so BridgeCore is storage-agnostic.
 */
const MAX_SCANS = 20000;
const MAX_EVENTS = 200;

class MemoryStore {
  /** @param {{persist?: {append(line:string):void}, seed?: string[]}} [opts] */
  constructor(opts = {}) {
    this.persist = opts.persist || null;
    this.scans = [];                 // oldest → newest
    this.byKey = new Map();          // `${sn}\n${raw}` → scan
    this.byId = new Map();
    this.devices = new Map();
    this.events = [];
    this.nextId = 1;
    for (const line of opts.seed || []) this._replay(line);
  }

  _replay(line) {
    let o;
    try { o = JSON.parse(line); } catch (_) { return; }
    if (o && o._hr) {
      const s = this.byId.get(o._hr);
      if (s) Object.assign(s, o.patch);
    } else if (o && o.raw) {
      this._insert(o);
    }
  }

  _insert(scan) {
    scan.id = scan.id || this.nextId;
    this.nextId = Math.max(this.nextId, scan.id + 1);
    this.scans.push(scan);
    this.byKey.set(`${scan.serialNumber}\n${scan.raw}`, scan);
    this.byId.set(scan.id, scan);
    if (this.scans.length > MAX_SCANS) {
      const old = this.scans.shift();
      this.byKey.delete(`${old.serialNumber}\n${old.raw}`);
      this.byId.delete(old.id);
    }
    return scan;
  }

  async addScans(sn, records, hrInitial) {
    const fresh = [];
    for (const r of records) {
      if (this.byKey.has(`${sn}\n${r.raw}`)) continue; // device retransmission
      const scan = this._insert({
        ...r, id: this.nextId,
        hrStatus: hrInitial, hrAttempts: 0, hrResp: '', hrNext: hrInitial === 'pending' ? new Date().toISOString() : '',
      });
      fresh.push(scan);
      if (this.persist) this.persist.append(JSON.stringify(scan));
    }
    return fresh;
  }

  async patchScan(id, patch) {
    const s = this.byId.get(id);
    if (!s) return null;
    Object.assign(s, patch);
    if (this.persist) this.persist.append(JSON.stringify({ _hr: id, patch }));
    return s;
  }

  async getScan(id) { return this.byId.get(id) || null; }

  _filter({ date, q, sn, hr }) {
    return this.scans.filter((s) =>
      (!date || s.day === date) &&
      (!sn || s.serialNumber === sn) &&
      (!hr || s.hrStatus === hr) &&
      (!q || String(s.userId).includes(q)));
  }

  async listScans(p) {
    const rows = this._filter(p);
    const total = rows.length;
    const ordered = p.dir === 'asc' ? rows : rows.slice().reverse();
    return { items: ordered.slice(p.offset, p.offset + p.limit), total };
  }

  async recent(n) { return this.scans.slice(-n).reverse(); }

  async dayStats(date) {
    const hourly = Array(24).fill(0);
    const people = new Set();
    let first = null;
    let last = null;
    let scans = 0;
    for (const s of this.scans) {
      if (s.day !== date) continue;
      scans++;
      hourly[s.hour] += 1;
      people.add(s.userId);
      if (!first || s.device24h < first) first = s.device24h;
      if (!last || s.device24h > last) last = s.device24h;
    }
    return { scans, people: people.size, first, last, hourly };
  }

  async hrCounts() {
    const c = { pending: 0, sent: 0, retry: 0, failed: 0, disabled: 0 };
    for (const s of this.scans) c[s.hrStatus] = (c[s.hrStatus] || 0) + 1;
    return c;
  }

  async totalScans() { return this.scans.length; }

  async dueHr(nowIso, limit) {
    return this.scans
      .filter((s) => (s.hrStatus === 'pending' || s.hrStatus === 'retry') && s.hrNext <= nowIso)
      .slice(0, limit);
  }

  async nextHrDue() {
    let min = null;
    for (const s of this.scans) {
      if ((s.hrStatus === 'pending' || s.hrStatus === 'retry') && (!min || s.hrNext < min)) min = s.hrNext;
    }
    return min;
  }

  /** Record that `sn` just talked to us. Returns the transition, if any. */
  async touchDevice(sn, { ip, info, lastClock, nowIso }) {
    let d = this.devices.get(sn);
    let transition = null;
    if (!d) {
      d = { sn, ip: ip || '', firstSeen: nowIso, lastSeen: nowIso, online: true, info: null, lastClock: null };
      this.devices.set(sn, d);
      transition = 'connected';
    } else if (!d.online) {
      transition = 'reconnected';
    }
    d.online = true;
    d.lastSeen = nowIso;
    if (ip) d.ip = ip;
    if (info) d.info = info;
    if (lastClock) d.lastClock = lastClock;
    return { device: { ...d }, transition };
  }

  async getDevice(sn) { const d = this.devices.get(sn); return d ? { ...d } : null; }
  async listDevices() { return [...this.devices.values()].map((d) => ({ ...d })); }

  async markOffline(cutoffIso) {
    const gone = [];
    for (const d of this.devices.values()) {
      if (d.online && d.lastSeen < cutoffIso) { d.online = false; gone.push(d.sn); }
    }
    return gone;
  }

  async setOffline(sn) { const d = this.devices.get(sn); if (d) d.online = false; }

  async nextOfflineAt(windowMs) {
    let min = null;
    for (const d of this.devices.values()) {
      if (d.online && (!min || d.lastSeen < min)) min = d.lastSeen;
    }
    return min ? new Date(Date.parse(min) + windowMs).toISOString() : null;
  }

  async addEvent(ev) {
    this.events.push({ id: this.events.length ? this.events[this.events.length - 1].id + 1 : 1, ...ev });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }

  async listEvents(n) { return this.events.slice(-n).reverse(); }
}

module.exports = { MemoryStore };
