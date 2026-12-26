'use strict';
/**
 * Time helpers shared by the Node bridge and the Cloudflare Worker.
 * Only Intl is used (no Node APIs), so this runs unchanged in both runtimes.
 */

/** Wall-clock parts of `date` in IANA zone `tz` (falsy = runtime default). */
function partsIn(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const out = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

/** 'YYYY-MM-DD' in the given zone. */
function localDate(date, tz) {
  const p = partsIn(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 'YYYY-MM-DD HH:MM:SS' in the given zone. */
function localDateTime(date, tz) {
  const p = partsIn(date, tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

const DEVICE_TIME_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}):\d{2}:\d{2}$/;

/**
 * Derive the calendar day and hour a scan belongs to. The device's own clock
 * string wins; if the device sent no usable time the receive time is used.
 */
function dayAndHour(device24h, receivedAtIso, tz) {
  const m = DEVICE_TIME_RE.exec(device24h || '');
  if (m) return { day: m[1], hour: Number(m[2]), timeSource: 'device' };
  const local = localDateTime(new Date(receivedAtIso), tz);
  return { day: local.slice(0, 10), hour: Number(local.slice(11, 13)), timeSource: 'server' };
}

module.exports = { partsIn, localDate, localDateTime, dayAndHour };
