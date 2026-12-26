'use strict';
/**
 * HR attendance API forwarder (runtime-agnostic: uses global fetch, which both
 * Node >= 18 and Cloudflare Workers provide).
 *
 *   GET {url}?finger_id=<EmployeeID>&in_out_time=<checkinTime>&check_type=fingerPrint
 *
 * in_out_time is the machine's own 24h clock string. If the machine's clock is
 * invalid, the server receive time is substituted and the note says so.
 */
const { localDateTime } = require('./time');

/** Build the HR request URL for a scan. Pure, so it is unit-testable. */
function buildHrRequest(baseUrl, rec, opts = {}) {
  const tz = opts.timezone;
  const now = opts.now || new Date();
  const fingerId = encodeURIComponent(rec.userId || '');
  let inOutTime;
  let note = '';
  const d = rec.device24h || '';
  if (d && !d.startsWith('(device clock')) {
    inOutTime = d;
  } else if (d.includes('timestamp invalid')) {
    inOutTime = localDateTime(now, tz);
    note = ' (server-substituted — device clock invalid)';
  } else if (d.includes('no timestamp')) {
    inOutTime = localDateTime(now, tz);
    note = ' (server-substituted — device sent none)';
  } else {
    inOutTime = rec.timestamp ? rec.timestamp.slice(0, 19).replace('T', ' ') : '';
    note = ' (from seconds field)';
  }
  const url = new URL(baseUrl);
  url.searchParams.set('finger_id', fingerId);
  url.searchParams.set('in_out_time', inOutTime);
  url.searchParams.set('check_type', 'fingerPrint');
  return { url: url.toString(), inOutTime, note };
}

class HrForwarder {
  /** @param {{enabled?:boolean,url?:string,timeoutMs?:number,timezone?:string,fetch?:Function}} opts */
  constructor(opts = {}) {
    this.enabled = opts.enabled !== false && !!(opts.url || 'https://hr.variationbd.com/api/attendnance');
    this.baseUrl = opts.url || 'https://hr.variationbd.com/api/attendnance';
    this.timeoutMs = opts.timeoutMs || 10000;
    this.timezone = opts.timezone;
    this.fetch = opts.fetch || ((...a) => globalThis.fetch(...a));
  }

  /** @returns {Promise<{ok:boolean, resp:string, inOutTime:string, note:string}>} never rejects */
  async send(rec) {
    const { url, inOutTime, note } = buildHrRequest(this.baseUrl, rec, { timezone: this.timezone });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(url, { headers: { Accept: 'application/json' }, signal: ctl.signal });
      const text = (await res.text()).slice(0, 200);
      if (res.status >= 200 && res.status < 300) return { ok: true, resp: text, inOutTime, note };
      return { ok: false, resp: `HTTP ${res.status}: ${text.slice(0, 120)}`, inOutTime, note };
    } catch (e) {
      const msg = e && e.name === 'AbortError' ? `timeout after ${this.timeoutMs}ms` : (e && e.message) || String(e);
      return { ok: false, resp: msg, inOutTime, note };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { HrForwarder, buildHrRequest };
