'use strict';
/**
 * ADMS request interpreter — pure and runtime-agnostic.
 *
 * Takes ONE parsed device request and the device's remembered context and
 * returns what to answer and what was learned. It touches no sockets, files
 * or globals, so the Node TCP server and the Cloudflare Durable Object share
 * exactly the same protocol behaviour.
 */
const { parseAttLog, humanStatus, humanVerifyMode } = require('../protocol');

const CLOCK_IN_TEXT = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;
const STAMP = /(\d{4}-\d{2}-\d{2})[T ]?(\d{2}:\d{2}:\d{2})/;
/** Shift a 'YYYY-MM-DD HH:MM:SS' wall-clock string by whole minutes (no time zone involved). */
function shiftWallClock(str, minutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(str || '');
  const n = Number(minutes);
  if (!m || !Number.isFinite(n) || n === 0) return str;
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + n * 60000);
  return t.toISOString().slice(0, 19).replace('T', ' ');
}

const CLOCK_INVALID = '(device clock not set — timestamp invalid)';

/**
 * Decode the machine's self-reported INFO string, e.g.
 *   "Ver 8.0.4.4-20191016,55,41,63967,192.168.50.30,10,-1,0,0,101"
 * = firmware, enrolled users, enrolled fingerprints, stored attendance logs,
 * device IP, fingerprint-algorithm version; the rest is kept verbatim.
 */
function parseDeviceInfo(info) {
  let decoded = String(info);
  try { decoded = decodeURIComponent(decoded); } catch (_) { /* keep raw */ }
  const p = decoded.split(',');
  return {
    firmware: (p[0] || '').replace(/^Ver\s*/i, ''),
    users: Number(p[1]),
    fingerprints: Number(p[2]),
    storedLogs: Number(p[3]),
    ip: p[4] || '',
    fpAlgorithm: p[5] || '',
    rest: p.slice(6),
    raw: String(info),
  };
}

/**
 * @param {{method:string, path:string, query:Record<string,string>, body:string,
 *          remoteIp?:string, fallbackSn?:string}} req   body is latin1 text
 * @param {{deviceInfo?:object|null, lastClock?:string|null,
 *          pullCommand?:string|null, deviceTimeZone?:string|number|null,
 *          clockCorrectionMin?:number, now?:Date}} [ctx]
 * @returns {{sn:string, kind:'handshake'|'poll'|'data'|'command'|'other',
 *            reply:string, table?:string, lineCount?:number,
 *            info?:object, lastClock?:string, records:object[]}}
 */
function handleAdmsRequest(req, ctx = {}) {
  const { query = {}, body = '' } = req;
  const now = ctx.now || new Date();
  const sn = query.SN || query.sn || req.fallbackSn || '';
  const base = { sn, records: [] };

  // Handshake: device announces itself; follow-up requests carry the data.
  if (query.options !== undefined) {
    // Optional: tell the scanner its time zone. Scanners that get a UTC `Date` header from the
    // server (Cloudflare adds one) set their clock from it plus THEIR zone setting; the F18 has
    // no zone menu, so the server has to provide it (hours east of UTC, e.g. 6 for Dhaka).
    const tz = ctx.deviceTimeZone;
    const hasTz = tz !== undefined && tz !== null && String(tz).trim() !== '';
    return { ...base, kind: 'handshake',
      reply: hasTz ? `GET OPTION FROM: ${sn}\nTimeZone=${String(tz).trim()}\n` : 'OK',
      pushVersion: query.pushver || query.push_version || 'HTTP-ADMS' };
  }

  // Data push (ATTLOG / OPLOG / USER / fingerprint …)
  if (query.table) return handleTable(req, ctx, sn, now);

  // Keepalive poll: GET /iclock/getrequest?SN=… (sometimes with INFO=…)
  if (/getrequest/i.test(req.path || '')) {
    const out = { ...base, kind: 'poll', reply: ctx.pullCommand || 'OK' };
    if (query.INFO && sn) out.info = parseDeviceInfo(query.INFO);
    return out;
  }

  if (query.cmd) return { ...base, kind: 'command', reply: 'OK' };
  return { ...base, kind: 'other', reply: 'OK' };
}

function handleTable(req, ctx, sn, now) {
  const { query, body } = req;
  const reqId = query.request || query.RequestID || '';
  const table = String(query.table || '').toUpperCase();
  const text = body;

  // The machine interleaves OPLOG rows with scans; remember its verbatim clock
  // so scans in later bodies can still use the machine's own time.
  const clocks = [];
  for (const line of text.split('\n')) {
    const m = line.match(CLOCK_IN_TEXT);
    if (m) clocks.push(m[1]);
  }
  const newClock = clocks.length ? clocks[clocks.length - 1] : undefined;
  const lastClock = newClock || ctx.lastClock || null;
  const lineCount = text.split('\n').length;

  if (table !== 'ATTLOG' && table !== 'OPLOG') {
    return { sn, kind: 'data', table, lineCount: text.trim() ? lineCount : 0,
      reply: 'OK', records: [], lastClock: newClock };
  }

  // OPLOG rows come through the ATTLOG endpoint too; they are not scans.
  const records = parseAttLog(text, reqId).filter((r) => r.itemType !== 'oplog');
  const deviceIp = String(req.remoteIp || '').replace(/^::ffff:/, '');
  for (const r of records) {
    r.serialNumber = sn;
    r.deviceIp = deviceIp;
    r.deviceInfo = ctx.deviceInfo || null;
    r.pushStamp = query.Stamp || query.stamp || '';
    r.receivedAt = now.toISOString();
    r.eventType = 'attendance';
    r.statusLabel = humanStatus(r.status);
    r.verifyModeLabel = humanVerifyMode(r.verifyMode);
    // checkinTime = the machine's OWN clock, verbatim. Priority:
    // row string → clock in same/earlier body → ?stamp= → seconds decode.
    if (!r.device24h && lastClock) r.device24h = lastClock;
    if (!r.device24h && query.stamp) {
      const m = String(query.stamp).match(STAMP);
      if (m) r.device24h = `${m[1]} ${m[2]}`;
    }
    if (!r.device24h) {
      r.device24h = r.clockInvalid
        ? CLOCK_INVALID
        : r.timestamp.slice(0, 19).replace('T', ' ');
    }
    // Optional fixed correction for a scanner whose clock is set wrongly by the connection.
    if (ctx.clockCorrectionMin) r.device24h = shiftWallClock(r.device24h, ctx.clockCorrectionMin);
  }
  return { sn, kind: 'data', table, lineCount, reply: 'OK', records, lastClock: newClock };
}

module.exports = { handleAdmsRequest, parseDeviceInfo, shiftWallClock, CLOCK_INVALID };
