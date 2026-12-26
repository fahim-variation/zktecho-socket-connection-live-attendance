/**
 * Durable Object SQLite store — same async interface as src/core/memory-store.js.
 * Everything is synchronous inside the object (ctx.storage.sql), so each store
 * call is atomic with respect to other requests to the same hub.
 *
 * Counters are kept in a tiny table so the dashboard never has to count whole
 * tables (Durable Object SQL bills per row read).
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS scans (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     sn TEXT NOT NULL, raw TEXT NOT NULL,
     user_id TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL,
     device_time TEXT NOT NULL, received_at TEXT NOT NULL, record_json TEXT NOT NULL,
     hr_status TEXT NOT NULL, hr_attempts INTEGER NOT NULL DEFAULT 0,
     hr_resp TEXT NOT NULL DEFAULT '', hr_next TEXT NOT NULL DEFAULT '',
     UNIQUE (sn, raw))`,
  `CREATE INDEX IF NOT EXISTS scans_day ON scans (day, id)`,
  `CREATE INDEX IF NOT EXISTS scans_user ON scans (user_id)`,
  `CREATE INDEX IF NOT EXISTS scans_hr ON scans (hr_status, hr_next)`,
  `CREATE TABLE IF NOT EXISTS devices (
     sn TEXT PRIMARY KEY, ip TEXT NOT NULL DEFAULT '', first_seen TEXT NOT NULL,
     last_seen TEXT NOT NULL, online INTEGER NOT NULL DEFAULT 1,
     info_json TEXT, last_clock TEXT)`,
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL,
     sn TEXT, msg TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)`,
];

const MAX_EVENTS = 200;
const HR_STATES = ['pending', 'sent', 'retry', 'failed', 'disabled'];

export class SqlStore {
  /** @param {SqlStorage} sql  ctx.storage.sql */
  constructor(sql) {
    this.sql = sql;
  }

  static migrate(sql) {
    for (const stmt of SCHEMA) sql.exec(stmt);
  }

  _all(query, ...args) { return this.sql.exec(query, ...args).toArray(); }
  _bump(key, delta) {
    this.sql.exec(
      'INSERT INTO counters (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = v + excluded.v',
      key, delta);
  }

  _toScan(row) {
    const rec = JSON.parse(row.record_json);
    return {
      ...rec, id: row.id, hrStatus: row.hr_status, hrAttempts: row.hr_attempts,
      hrResp: row.hr_resp, hrNext: row.hr_next,
    };
  }

  async addScans(sn, records, hrInitial) {
    const fresh = [];
    const nowIso = new Date().toISOString();
    for (const r of records) {
      const rows = this._all(
        `INSERT OR IGNORE INTO scans
           (sn, raw, user_id, day, hour, device_time, received_at, record_json, hr_status, hr_next)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        sn, r.raw, String(r.userId), r.day, r.hour, r.device24h, r.receivedAt,
        JSON.stringify(r), hrInitial, hrInitial === 'pending' ? nowIso : '');
      if (!rows.length) continue; // device retransmission of a known log line
      this._bump('total', 1);
      this._bump(`hr:${hrInitial}`, 1);
      fresh.push({ ...r, id: rows[0].id, hrStatus: hrInitial, hrAttempts: 0, hrResp: '',
        hrNext: hrInitial === 'pending' ? nowIso : '' });
    }
    return fresh;
  }

  async getScan(id) {
    const rows = this._all('SELECT * FROM scans WHERE id = ?', id);
    return rows.length ? this._toScan(rows[0]) : null;
  }

  async patchScan(id, patch) {
    const rows = this._all('SELECT * FROM scans WHERE id = ?', id);
    if (!rows.length) return null;
    const old = rows[0];
    const next = {
      hr_status: patch.hrStatus ?? old.hr_status,
      hr_attempts: patch.hrAttempts ?? old.hr_attempts,
      hr_resp: patch.hrResp ?? old.hr_resp,
      hr_next: patch.hrNext ?? old.hr_next,
    };
    this.sql.exec(
      'UPDATE scans SET hr_status = ?, hr_attempts = ?, hr_resp = ?, hr_next = ? WHERE id = ?',
      next.hr_status, next.hr_attempts, next.hr_resp, next.hr_next, id);
    if (next.hr_status !== old.hr_status) {
      this._bump(`hr:${old.hr_status}`, -1);
      this._bump(`hr:${next.hr_status}`, 1);
    }
    return this._toScan({ ...old, ...next });
  }

  _where({ date, q, sn, hr }) {
    const parts = [];
    const args = [];
    if (date) { parts.push('day = ?'); args.push(date); }
    if (sn) { parts.push('sn = ?'); args.push(sn); }
    if (hr) { parts.push('hr_status = ?'); args.push(hr); }
    if (q) { parts.push("user_id LIKE ? ESCAPE '\\'"); args.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`); }
    return { clause: parts.length ? `WHERE ${parts.join(' AND ')}` : '', args, filtered: parts.length > 0 };
  }

  async listScans(p) {
    const { clause, args, filtered } = this._where(p);
    const total = filtered
      ? this._all(`SELECT COUNT(*) AS n FROM scans ${clause}`, ...args)[0].n
      : await this.totalScans();
    const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
    const rows = this._all(`SELECT * FROM scans ${clause} ORDER BY id ${dir} LIMIT ? OFFSET ?`, ...args, p.limit, p.offset);
    return { items: rows.map((r) => this._toScan(r)), total };
  }

  async recent(n) {
    return this._all('SELECT * FROM scans ORDER BY id DESC LIMIT ?', n).map((r) => this._toScan(r));
  }

  async dayStats(date) {
    const hourly = Array(24).fill(0);
    for (const r of this._all('SELECT hour, COUNT(*) AS n FROM scans WHERE day = ? GROUP BY hour', date)) hourly[r.hour] = r.n;
    const agg = this._all(
      'SELECT COUNT(*) AS scans, COUNT(DISTINCT user_id) AS people, MIN(device_time) AS first, MAX(device_time) AS last FROM scans WHERE day = ?', date)[0];
    return { scans: agg.scans, people: agg.people, first: agg.first, last: agg.last, hourly };
  }

  async hrCounts() {
    const out = Object.fromEntries(HR_STATES.map((s) => [s, 0]));
    for (const r of this._all("SELECT k, v FROM counters WHERE k LIKE 'hr:%'")) out[r.k.slice(3)] = Math.max(r.v, 0);
    return out;
  }

  async totalScans() {
    const r = this._all("SELECT v FROM counters WHERE k = 'total'");
    return r.length ? r[0].v : 0;
  }

  async dueHr(nowIso, limit) {
    return this._all(
      "SELECT * FROM scans WHERE hr_status IN ('pending','retry') AND hr_next <= ? ORDER BY id LIMIT ?", nowIso, limit,
    ).map((r) => this._toScan(r));
  }

  async nextHrDue() {
    const r = this._all("SELECT MIN(hr_next) AS m FROM scans WHERE hr_status IN ('pending','retry')");
    return r[0] && r[0].m ? r[0].m : null;
  }

  _device(row) {
    return {
      sn: row.sn, ip: row.ip, firstSeen: row.first_seen, lastSeen: row.last_seen,
      online: !!row.online, info: row.info_json ? JSON.parse(row.info_json) : null, lastClock: row.last_clock,
    };
  }

  async touchDevice(sn, { ip, info, lastClock, nowIso }) {
    const rows = this._all('SELECT * FROM devices WHERE sn = ?', sn);
    let transition = null;
    if (!rows.length) {
      this.sql.exec(
        'INSERT INTO devices (sn, ip, first_seen, last_seen, online, info_json, last_clock) VALUES (?, ?, ?, ?, 1, ?, ?)',
        sn, ip || '', nowIso, nowIso, info ? JSON.stringify(info) : null, lastClock || null);
      transition = 'connected';
    } else {
      if (!rows[0].online) transition = 'reconnected';
      this.sql.exec(
        'UPDATE devices SET last_seen = ?, online = 1, ip = ?, info_json = ?, last_clock = ? WHERE sn = ?',
        nowIso, ip || rows[0].ip,
        info ? JSON.stringify(info) : rows[0].info_json,
        lastClock || rows[0].last_clock, sn);
    }
    return { device: this._device(this._all('SELECT * FROM devices WHERE sn = ?', sn)[0]), transition };
  }

  async getDevice(sn) {
    const r = this._all('SELECT * FROM devices WHERE sn = ?', sn);
    return r.length ? this._device(r[0]) : null;
  }

  async listDevices() {
    return this._all('SELECT * FROM devices ORDER BY sn').map((r) => this._device(r));
  }

  async markOffline(cutoffIso) {
    const gone = this._all('SELECT sn FROM devices WHERE online = 1 AND last_seen < ?', cutoffIso).map((r) => r.sn);
    if (gone.length) this.sql.exec('UPDATE devices SET online = 0 WHERE online = 1 AND last_seen < ?', cutoffIso);
    return gone;
  }

  async setOffline(sn) { this.sql.exec('UPDATE devices SET online = 0 WHERE sn = ?', sn); }

  async nextOfflineAt(windowMs) {
    const r = this._all('SELECT MIN(last_seen) AS m FROM devices WHERE online = 1');
    return r[0] && r[0].m ? new Date(Date.parse(r[0].m) + windowMs).toISOString() : null;
  }

  async addEvent(ev) {
    this.sql.exec('INSERT INTO events (at, kind, sn, msg) VALUES (?, ?, ?, ?)', ev.at, ev.kind, ev.sn || '', ev.msg);
    this.sql.exec('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?', MAX_EVENTS);
  }

  async listEvents(n) {
    return this._all('SELECT id, at, kind, sn, msg FROM events ORDER BY id DESC LIMIT ?', n);
  }
}
