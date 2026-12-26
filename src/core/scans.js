'use strict';
const { dayAndHour } = require('./time');

/** Add the derived fields every store and client relies on (day, hour). */
function decorate(rec, tz) {
  const { day, hour, timeSource } = dayAndHour(rec.device24h, rec.receivedAt, tz);
  rec.day = day;
  rec.hour = hour;
  rec.timeSource = timeSource;
  return rec;
}

const HR_STATUSES = ['pending', 'sent', 'retry', 'failed', 'disabled'];

/** Normalise list parameters coming from a query string. */
function normaliseListParams(p = {}) {
  const limit = Math.min(Math.max(parseInt(p.limit, 10) || 25, 1), 200);
  const offset = Math.max(parseInt(p.offset, 10) || 0, 0);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(p.date || '') ? p.date : '';
  return {
    date,
    q: String(p.q || '').trim().slice(0, 40),
    sn: String(p.sn || '').trim().slice(0, 40),
    hr: HR_STATUSES.includes(p.hr) ? p.hr : '',
    dir: p.dir === 'asc' ? 'asc' : 'desc',
    limit,
    offset,
  };
}

const CSV_HEADER = ['id', 'employee_id', 'time', 'status', 'verify', 'device_sn', 'received_at', 'hr_status'];

function csvCell(v) {
  const s = String(v ?? '');
  // Prefix formula-looking cells so spreadsheets do not execute them.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function toCsv(items) {
  const rows = [CSV_HEADER.join(',')];
  for (const s of items) {
    rows.push([s.id, s.userId, s.device24h, s.statusLabel, s.verifyModeLabel,
      s.serialNumber, s.receivedAt, s.hrStatus].map(csvCell).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

module.exports = { decorate, normaliseListParams, toCsv, HR_STATUSES };
