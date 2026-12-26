/* Attendance bridge dashboard.
   Plain browser JavaScript (no build step) so the same files run from the local
   Node bridge and from Cloudflare. All server data is inserted with
   textContent / createElement — never innerHTML — so scan data cannot inject markup. */
(() => {
  'use strict';

  // ── tiny DOM helpers ───────────────────────────────────────────────
  const $ = (sel, root = document) => root.querySelector(sel);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function build(el, props, kids) {
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const h = (tag, props, ...kids) => build(document.createElement(tag), props, kids);
  const svg = (tag, props, ...kids) => build(document.createElementNS(SVG_NS, tag), props, kids);

  // ── storage (wrapped: it can be unavailable or empty) ──────────────
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } },
  };

  // ── formatting ─────────────────────────────────────────────────────
  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const clock = (iso) => timeFmt.format(new Date(iso));

  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return dateFmt.format(new Date(iso));
  }
  const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
  const timePart = (dt) => (dt && dt.length >= 19 ? dt.slice(11, 19) : dt || '—');
  const prettyDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? dateFmt.format(new Date(`${d}T12:00:00`)) : d);

  // ── app state ──────────────────────────────────────────────────────
  const PAGE_SIZE = 25;
  const S = {
    token: ls.get('bridge-token') || '',
    snap: null,
    scans: null,
    loadingState: true,
    loadingScans: true,
    stateError: null,
    scansError: null,
    live: 'connecting',     // connecting | live | paused
    lastDataAt: null,
    newWhileAway: 0,
    chartAsTable: ls.get('bridge-chart-table') === '1',
    fresh: new Set(),
    filters: readFilters(),
    retrying: new Map(),    // scan id → 'busy' | error message
    signedOut: false,
  };

  // The token may arrive as ?token=… (bookmark). Keep it, then strip it from the address bar.
  (() => {
    const u = new URL(location.href);
    const t = u.searchParams.get('token');
    if (t) {
      S.token = t; ls.set('bridge-token', t);
      u.searchParams.delete('token');
      history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
    }
  })();

  // ── filters ⇄ URL (shareable, survive reload) ──────────────────────
  function readFilters() {
    const p = new URL(location.href).searchParams;
    return {
      date: p.get('date') || 'today',          // 'today' | 'all' | YYYY-MM-DD
      q: p.get('q') || '',
      sn: p.get('sn') || '',
      hr: p.get('hr') || '',
      dir: p.get('dir') === 'asc' ? 'asc' : 'desc',
      page: Math.max(1, parseInt(p.get('page'), 10) || 1),
    };
  }
  function writeFilters() {
    const f = S.filters;
    const p = new URLSearchParams();
    if (f.date !== 'today') p.set('date', f.date);
    if (f.q) p.set('q', f.q);
    if (f.sn) p.set('sn', f.sn);
    if (f.hr) p.set('hr', f.hr);
    if (f.dir !== 'desc') p.set('dir', f.dir);
    if (f.page > 1) p.set('page', String(f.page));
    const qs = p.toString();
    history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
  }
  const resolvedDate = () => {
    const d = S.filters.date;
    if (d === 'all') return '';
    if (d === 'today') return S.snap ? S.snap.today : '';
    return d;
  };
  const apiParams = () => {
    const f = S.filters;
    const o = { date: resolvedDate(), q: f.q, sn: f.sn, hr: f.hr, dir: f.dir, limit: PAGE_SIZE, offset: (f.page - 1) * PAGE_SIZE };
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null));
  };

  // ── network ────────────────────────────────────────────────────────
  class AuthError extends Error {}
  async function api(path, params, init = {}) {
    const url = new URL(path, location.href);
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
    const res = await fetch(url, { ...init, headers: { ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}), ...(init.headers || {}) } });
    if (res.status === 401) throw new AuthError('unauthorised');
    return res;
  }
  async function getJson(path, params) {
    const res = await api(path, params);
    if (!res.ok) throw new Error(`The server answered ${res.status}`);
    return res.json();
  }

  async function loadState({ quiet = false } = {}) {
    if (!quiet && !S.snap) { S.loadingState = true; renderTop(); }
    try {
      S.snap = await getJson('api/state');
      S.stateError = null;
      S.lastDataAt = new Date();
    } catch (e) {
      if (e instanceof AuthError) return showGate();
      S.stateError = e.message || 'Could not reach the server';
    }
    S.loadingState = false;
    renderTop();
    renderBanner();
  }

  async function loadScans({ quiet = false } = {}) {
    if (!S.snap && !S.stateError) return;
    if (!quiet) { S.loadingScans = true; renderScans(); }
    const mine = ++loadScans.seq;
    try {
      const data = await getJson('api/scans', apiParams());
      if (mine !== loadScans.seq) return; // a newer request superseded this one
      S.scans = data;
      S.scansError = null;
      // Past the last page after filters changed → go back to the last page that exists.
      const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
      if (S.filters.page > lastPage) { S.filters.page = lastPage; writeFilters(); return loadScans({ quiet }); }
    } catch (e) {
      if (e instanceof AuthError) return showGate();
      S.scansError = e.message || 'Could not reach the server';
    }
    S.loadingScans = false;
    renderScans();
  }
  loadScans.seq = 0;

  // ── live socket ────────────────────────────────────────────────────
  let ws = null;
  let retryMs = 1000;
  let retryTimer = null;
  let pingTimer = null;
  let refreshTimer = null;

  function connectWs() {
    clearTimeout(retryTimer);
    if (S.signedOut || S.gated) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const base = location.pathname.replace(/[^/]*$/, '');
    const url = `${proto}://${location.host}${base}ws${S.token ? `?token=${encodeURIComponent(S.token)}` : ''}`;
    try { ws = new WebSocket(url); } catch (_) { return scheduleReconnect(); }
    ws.onopen = () => {
      S.wsOpenedAt = Date.now();
      retryMs = 1000;
      setLive('live');
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { try { ws.send('ping'); } catch (_) { /* closing */ } }, 25000);
    };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } onMessage(m); };
    ws.onclose = () => { clearInterval(pingTimer); if (!S.signedOut && !S.gated) { setLive('paused'); scheduleReconnect(); } };
    ws.onerror = () => {};
  }
  function scheduleReconnect() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connectWs, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }
  function setLive(v) {
    if (S.live === v) return;
    const was = S.live;
    S.live = v;
    renderLivePill();
    renderBanner();
    if (v === 'live' && was === 'paused') { loadState({ quiet: true }); loadScans({ quiet: true }); announce('Live updates restored'); }
  }

  function onMessage(m) {
    if (m.type === 'snapshot') {
      S.snap = m.data; S.stateError = null; S.lastDataAt = new Date(); S.loadingState = false;
      renderTop();
      if (S.loadingScans) loadScans({ quiet: true });
    } else if (m.type === 'attendance') {
      // The server replays recent scans right after connecting; those are history, not news.
      if (Date.now() - (S.wsOpenedAt || 0) < 1500) return;
      const rows = (m.data || []).filter((r) => r && r.id);
      if (S.snap && S.snap.stats) S.lastDataAt = new Date();
      const mayInsert = S.filters.page === 1 && S.filters.dir === 'desc' && S.scans;
      if (mayInsert) {
        const hits = rows.filter(matches);
        if (hits.length <= 5) for (const r of hits) S.fresh.add(r.id);
        scheduleRefresh();
      } else {
        S.newWhileAway += rows.filter(matches).length;
        scheduleRefresh({ scans: false });
        renderScansMeta();
      }
    } else if (m.type === 'hr') {
      const d = m.data;
      const row = S.scans && S.scans.items.find((r) => r.id === d.id);
      if (row) { Object.assign(row, { hrStatus: d.hrStatus, hrAttempts: d.hrAttempts, hrResp: d.hrResp }); S.retrying.delete(d.id); renderScans(); }
      scheduleRefresh({ scans: false });
    } else if (m.type === 'device' || m.type === 'devices') {
      scheduleRefresh({ scans: false });
      if (m.type === 'device') announceDevice(m.data);
    }
  }
  function matches(r) {
    const f = S.filters; const d = resolvedDate();
    return (!d || r.day === d) && (!f.sn || r.serialNumber === f.sn) && (!f.hr || r.hrStatus === f.hr) && (!f.q || String(r.userId).includes(f.q));
  }
  function scheduleRefresh({ scans = true } = {}) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { loadState({ quiet: true }); if (scans) loadScans({ quiet: true }); }, 250);
  }
  function announceDevice(d) {
    const labels = { connected: 'Scanner connected', reconnected: 'Scanner back online', disconnected: 'Scanner went offline' };
    if (labels[d.event]) announce(labels[d.event]);
  }

  // ── announcements (live region exists before text is written) ──────
  let announceTimer = null;
  function announce(text) {
    const el = $('#announce');
    clearTimeout(announceTimer);
    el.textContent = '';
    announceTimer = setTimeout(() => { el.textContent = text; }, 60);
  }

  // ── rendering: header + banner ─────────────────────────────────────
  function renderLivePill() {
    const pill = $('#live-pill');
    const map = { connecting: ['Connecting', ''], live: ['Live', 'ok'], paused: ['Reconnecting', 'warn'] };
    const [text, cls] = map[S.live];
    pill.className = `tag ${cls}`;
    pill.textContent = text;
  }

  function renderBanner() {
    const el = $('#banner');
    el.replaceChildren();
    el.hidden = true;
    if (S.stateError && !S.snap) {
      el.hidden = false;
      el.append(h('div', { class: 'notice err', role: 'alert' },
        h('div', { class: 'grow' }, h('strong', {}, 'Can’t reach the bridge'), `${S.stateError}. Your filters are kept.`),
        h('button', { class: 'btn', type: 'button', onclick: () => { loadState(); loadScans(); } }, 'Reload')));
      return;
    }
    if (S.live === 'paused' && S.snap) {
      el.hidden = false;
      el.append(h('div', { class: 'notice warn' },
        h('div', { class: 'grow' }, h('strong', {}, 'Live updates paused'),
          `Showing data as of ${S.lastDataAt ? timeFmt.format(S.lastDataAt) : 'the last load'}. Reconnecting automatically.`),
        h('button', { class: 'btn', type: 'button', onclick: () => { retryMs = 1000; connectWs(); } }, 'Reconnect now')));
      return;
    }
    const offline = S.snap && S.snap.devices.length > 0 && S.snap.devices.every((d) => !d.online);
    if (offline) {
      const last = S.snap.devices.map((d) => d.lastSeen).sort().pop();
      el.hidden = false;
      el.append(h('div', { class: 'notice warn' },
        h('div', { class: 'grow' }, h('strong', {}, plural(S.snap.devices.length, 'scanner') + ' offline'),
          `Last heard ${ago(last)}. New scans are stored on the scanner and arrive when it reconnects.`)));
    }
  }

  // ── rendering: KPIs, chart, devices, events ────────────────────────
  function renderTop() {
    $('#app').setAttribute('aria-busy', String(S.loadingState));
    renderLivePill();
    const rt = $('#runtime-tag');
    if (S.snap) { rt.hidden = false; rt.textContent = S.snap.runtime === 'cloudflare' ? 'Cloudflare' : 'Local'; }
    $('#signout-btn').hidden = !S.token;
    renderKpis(); renderChart(); renderDevices(); renderEvents(); renderFilters(); renderBanner();
  }

  function skeletonCards(n) {
    return Array.from({ length: n }, () => h('div', { class: 'card kpi', 'aria-hidden': 'true' },
      h('div', { class: 'skeleton sk-line', style: 'width:40%' }),
      h('div', { class: 'skeleton', style: 'height:34px;width:55%' }),
      h('div', { class: 'skeleton sk-line', style: 'width:70%' })));
  }

  function renderKpis() {
    const root = $('#kpis');
    if (!S.snap) { root.replaceChildren(...skeletonCards(4)); return; }
    const st = S.snap.stats;
    const asOf = `as of ${clock(S.snap.serverTime)}`;
    const hr = st.hr;
    const failed = hr.failed || 0;
    const waiting = (hr.pending || 0) + (hr.retry || 0);
    let hrValue; let hrSub;
    if (!S.snap.config.hrEnabled) { hrValue = 'Off'; hrSub = 'HR forwarding is disabled'; }
    else if (failed) { hrValue = `${failed} failed`; hrSub = 'Select to review and retry'; }
    else if (waiting) { hrValue = `${waiting} waiting`; hrSub = `${plural(hr.sent || 0, 'scan')} sent so far`; }
    else { hrValue = 'All sent'; hrSub = `${plural(hr.sent || 0, 'scan')} delivered to HR`; }

    root.replaceChildren(
      kpi('Scans today', String(st.scans), `${prettyDate(S.snap.today)} · ${asOf}`),
      kpi('People today', String(st.people), 'Distinct employee IDs'),
      kpi('Last scan', st.last ? timePart(st.last) : '—', st.first ? `First scan ${timePart(st.first)}` : 'No scans yet today', true),
      failed
        ? kpiLink('HR delivery', hrValue, hrSub, () => setFilters({ date: 'all', hr: 'failed', q: '', sn: '', page: 1 }, true), true)
        : kpi('HR delivery', hrValue, hrSub, true),
    );
  }
  function kpi(label, value, sub, small) {
    return h('div', { class: 'card kpi' },
      h('div', { class: 'k-label' }, label), h('div', { class: `k-value${small ? ' sm' : ''}` }, value), h('div', { class: 'k-sub' }, sub));
  }
  function kpiLink(label, value, sub, onClick, small) {
    return h('div', { class: 'card kpi' },
      h('div', { class: 'k-label' }, label),
      h('div', { class: `k-value${small ? ' sm' : ''}` }, h('span', { class: 'tag err plain', style: 'font-size:inherit;padding:2px 12px' }, value)),
      h('button', { class: 'btn small', type: 'button', onclick: onClick }, sub));
  }

  function renderChart() {
    const body = $('#chart-body');
    const toggle = $('#chart-toggle');
    toggle.textContent = S.chartAsTable ? 'Show as chart' : 'Show as table';
    toggle.setAttribute('aria-pressed', String(S.chartAsTable));
    if (!S.snap) { body.replaceChildren(h('div', { class: 'skeleton', style: 'height:220px', 'aria-hidden': 'true' })); return; }
    const st = S.snap.stats;
    if (!st.scans) {
      body.replaceChildren(h('div', { class: 'state' }, h('h3', {}, 'No scans today yet'),
        h('p', {}, 'The chart fills in as people use the scanner. Older days are in the scans list below.')));
      toggle.hidden = true; return;
    }
    toggle.hidden = false;
    const peak = Math.max(...st.hourly);
    const peakHour = st.hourly.indexOf(peak);
    const hh = (n) => String(n).padStart(2, '0');
    const summary = h('p', { class: 'chart-summary', id: 'chart-summary' },
      `${plural(st.scans, 'scan')} from ${plural(st.people, 'person', 'people')} today. Busiest hour ${hh(peakHour)}:00–${hh(peakHour)}:59 with ${plural(peak, 'scan')}.`);
    body.replaceChildren(summary, S.chartAsTable ? hourTable(st.hourly, hh) : hourChart(st.hourly, peakHour, hh));
  }

  function hourTable(hourly, hh) {
    const rows = hourly.map((n, i) => (n ? h('tr', {}, h('td', {}, `${hh(i)}:00–${hh(i)}:59`), h('td', { class: 'num' }, String(n))) : null)).filter(Boolean);
    return h('table', { class: 'data' }, h('caption', { class: 'sr-only' }, 'Scans per hour today'),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Hour'), h('th', { scope: 'col', class: 'num' }, 'Scans'))), h('tbody', {}, rows));
  }

  function hourChart(hourly, peakHour, hh) {
    const W = Math.max(300, Math.min(640, Math.round(($('#chart-body').clientWidth || 640)))); const H = 220; const L = 34; const B = 26; const T = 14;
    const max = Math.max(4, ...hourly);
    const top = max <= 4 ? 4 : Math.ceil(max / 4) * 4;       // even steps, axis starts at 0
    const bw = (W - L) / 24;
    const y = (v) => T + (H - T - B) * (1 - v / top);
    const g = svg('g', { class: 'grid' });
    const axis = svg('g', { class: 'axis' });
    for (let i = 0; i <= 4; i++) {
      const v = (top / 4) * i;
      g.append(svg('line', { x1: L, x2: W, y1: y(v), y2: y(v), class: v === 0 ? 'zero' : '' }));
      axis.append(svg('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, String(v)));
    }
    const step = W < 480 ? 6 : 3;
    for (let i = 0; i < 24; i += step) axis.append(svg('text', { x: L + bw * i + bw / 2, y: H - 8, 'text-anchor': 'middle' }, hh(i)));
    axis.append(svg('text', { x: L, y: 8, 'text-anchor': 'start' }, 'Scans'));

    const wrap = h('div', { class: 'chart', role: 'group', 'aria-label': 'Bar chart of scans per hour. Use the left and right arrow keys to move between hours.' });
    const tip = h('div', { class: 'tooltip', hidden: true, 'aria-hidden': 'true' });
    const bars = hourly.map((n, i) => {
      const label = `${hh(i)}:00–${hh(i)}:59, ${plural(n, 'scan')}`;
      const bar = svg('rect', {
        class: `bar${i === peakHour ? ' peak' : ''}`, x: L + bw * i + 3, width: bw - 6,
        y: n ? y(n) : y(0) - 1, height: n ? y(0) - y(n) : 1, rx: 3,
        tabindex: i === peakHour ? '0' : '-1', role: 'img', 'aria-label': label,
      });
      const show = () => {
        const r = bar.getBoundingClientRect(); const c = wrap.getBoundingClientRect();
        tip.textContent = label; tip.hidden = false;
        tip.style.left = `${r.left - c.left + r.width / 2}px`; tip.style.top = `${r.top - c.top - 6}px`;
      };
      bar.addEventListener('mouseenter', show); bar.addEventListener('focus', show);
      bar.addEventListener('mouseleave', () => { tip.hidden = true; }); bar.addEventListener('blur', () => { tip.hidden = true; });
      bar.addEventListener('keydown', (e) => {
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: 23 }[e.key];
        if (to == null) return;
        e.preventDefault();
        const next = bars[Math.min(23, Math.max(0, to))];
        bars.forEach((b) => b.setAttribute('tabindex', '-1')); next.setAttribute('tabindex', '0'); next.focus();
      });
      return bar;
    });
    wrap.append(svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'presentation' }, g, axis, ...bars), tip);
    return wrap;
  }

  function connectHelp() {
    const c = (S.snap && S.snap.config) || {};
    const port = c.devicePort || 80;
    return h('details', { class: 'help' }, h('summary', {}, 'How do I connect a scanner?'),
      h('ol', {},
        h('li', {}, 'On the scanner open the communication menu and find the cloud / ADMS server setting (names vary by firmware).'),
        h('li', {}, 'Server address: ', h('code', {}, location.hostname), '. Server port: ', h('code', {}, String(port)), '.'),
        h('li', {}, 'If the address is a name, not an IP number, switch on domain-name mode and leave any proxy off.'),
        h('li', {}, 'Save, then wait about 30 seconds. The scanner appears here as soon as it calls in.')));
  }

  function renderDevices() {
    const root = $('#devices');
    if (!S.snap) { root.replaceChildren(h('div', { class: 'skeleton', style: 'height:150px', 'aria-hidden': 'true' })); return; }
    if (!S.snap.devices.length) {
      root.replaceChildren(h('div', { class: 'state' }, h('h3', {}, 'No scanner has connected yet'),
        h('p', {}, 'Scanners appear here as soon as they contact this server.'), connectHelp()));
      return;
    }
    root.replaceChildren(...S.snap.devices.map((d) => {
      const i = d.info;
      return h('article', { class: 'device', 'aria-label': `Scanner ${d.sn}` },
        h('div', { class: 'device-top' }, h('span', { class: 'sn' }, d.sn),
          h('span', { class: `tag ${d.online ? 'ok' : 'warn'}` }, d.online ? 'Online' : 'Offline')),
        h('dl', { class: 'facts' },
          h('dt', {}, 'Last contact'), h('dd', {}, h('time', { datetime: d.lastSeen, title: new Date(d.lastSeen).toLocaleString() }, ago(d.lastSeen))),
          h('dt', {}, 'Address'), h('dd', {}, d.ip || '—'),
          h('dt', {}, 'Firmware'), h('dd', {}, i ? i.firmware : '—'),
          h('dt', {}, 'People enrolled'), h('dd', {}, i ? String(i.users) : '—'),
          h('dt', {}, 'Fingerprints'), h('dd', {}, i ? String(i.fingerprints) : '—'),
          h('dt', {}, 'Stored on scanner'), h('dd', {}, i ? plural(i.storedLogs, 'record') : '—')));
    }));
  }

  const EVENT_LABEL = {
    connected: ['Connected', 'ok'], reconnected: ['Back online', 'ok'], disconnected: ['Went offline', 'warn'],
    'hr-failed': ['HR failed', 'err'], rejected: ['Rejected', 'err'],
  };
  function renderEvents() {
    const root = $('#events');
    if (!S.snap) { root.replaceChildren(h('div', { class: 'skeleton sk-line', style: 'width:60%' })); return; }
    const ev = S.snap.events.slice(0, 10);
    if (!ev.length) { root.replaceChildren(h('p', { class: 'muted' }, 'Nothing to report. Connections, disconnections and delivery problems show up here.')); return; }
    root.replaceChildren(h('ul', { class: 'events' }, ev.map((e) => {
      const [label, cls] = EVENT_LABEL[e.kind] || [e.kind, ''];
      return h('li', {}, h('time', { datetime: e.at, title: new Date(e.at).toLocaleString() }, ago(e.at)),
        h('span', {}, h('span', { class: `tag ${cls}` }, label), ' ', e.sn ? h('span', { class: 'muted' }, e.sn + ' · ') : '', e.kind === 'hr-failed' || e.kind === 'rejected' ? e.msg : ''));
    })));
  }

  // ── rendering: filters + scans table ───────────────────────────────
  function setFilters(patch, push) {
    Object.assign(S.filters, patch);
    S.newWhileAway = 0;
    writeFilters(); renderFilters(); loadScans();
    if (push) $('#scans-title').scrollIntoView({ block: 'start' });
  }

  function renderFilters() {
    const f = S.filters;
    const date = resolvedDate();
    const dateEl = $('#f-date');
    if (dateEl.value !== date) dateEl.value = date;
    if ($('#f-q') !== document.activeElement) $('#f-q').value = f.q;
    $('#f-hr').value = f.hr;
    const snField = $('#f-sn-field'); const sel = $('#f-sn');
    const sns = S.snap ? S.snap.devices.map((d) => d.sn) : [];
    snField.hidden = sns.length < 2;
    if (!snField.hidden) {
      sel.replaceChildren(h('option', { value: '' }, 'All scanners'), ...sns.map((s) => h('option', { value: s }, s)));
      sel.value = f.sn;
    }
    // active filter chips (removable) — the default "today" is not a filter
    const chips = [];
    if (f.date === 'all') chips.push(['All dates', () => setFilters({ date: 'today', page: 1 })]);
    else if (f.date !== 'today' && S.snap && f.date !== S.snap.today) chips.push([prettyDate(f.date), () => setFilters({ date: 'today', page: 1 })]);
    if (f.q) chips.push([`Employee ${f.q}`, () => setFilters({ q: '', page: 1 })]);
    if (f.sn) chips.push([`Scanner ${f.sn}`, () => setFilters({ sn: '', page: 1 })]);
    if (f.hr) chips.push([`HR: ${$('#f-hr').selectedOptions[0].textContent}`, () => setFilters({ hr: '', page: 1 })]);
    const box = $('#chips');
    box.hidden = chips.length === 0;
    box.replaceChildren(...chips.map(([label, remove]) =>
      h('span', { class: 'chip' }, label, h('button', { type: 'button', 'aria-label': `Remove filter ${label}`, onclick: remove }, '×'))));
    if (chips.length > 1) box.append(h('button', { class: 'btn small ghost', type: 'button', onclick: resetFilters }, 'Reset filters'));
  }
  function resetFilters() { setFilters({ date: 'today', q: '', sn: '', hr: '', page: 1 }); }

  function renderScansMeta() {
    const meta = $('#scans-meta');
    meta.replaceChildren();
    if (S.newWhileAway > 0) {
      meta.append(h('button', { class: 'btn small', type: 'button', onclick: () => { S.newWhileAway = 0; setFilters({ page: 1 }); } },
        `${plural(S.newWhileAway, 'new scan')} — show latest`));
    }
  }

  function skeletonRows() {
    return h('div', { class: 'sk-rows', 'aria-hidden': 'true' }, Array.from({ length: 6 }, () => h('div', { class: 'skeleton', style: 'height:20px' })));
  }

  function renderScans() {
    const body = $('#scans-body'); const pager = $('#pager');
    body.setAttribute('aria-busy', String(S.loadingScans));
    renderScansMeta();
    if (S.scansError) {
      pager.hidden = true;
      body.replaceChildren(h('div', { class: 'state', role: 'alert' }, h('h3', {}, 'Couldn’t load scans'),
        h('p', {}, `${S.scansError}. Your filters are kept.`), h('button', { class: 'btn', type: 'button', onclick: () => loadScans() }, 'Reload')));
      return;
    }
    if (S.loadingScans && !S.scans) { pager.hidden = true; body.replaceChildren(skeletonRows()); return; }
    const { items, total } = S.scans;
    if (!total) {
      pager.hidden = true;
      const filtered = S.filters.q || S.filters.sn || S.filters.hr || S.filters.date !== 'today';
      body.replaceChildren(filtered
        ? h('div', { class: 'state' }, h('h3', {}, 'No scans match these filters'),
          h('p', {}, describeFilters()), h('button', { class: 'btn', type: 'button', onclick: resetFilters }, 'Reset filters'))
        : h('div', { class: 'state' }, h('h3', {}, 'No scans yet today'),
          h('p', {}, 'Scans appear here the moment someone uses the scanner.'),
          h('button', { class: 'btn', type: 'button', onclick: () => setFilters({ date: 'all', page: 1 }) }, 'Show all dates'),
          S.snap && !S.snap.devices.length ? connectHelp() : null));
      announce('No results');
      return;
    }
    const asc = S.filters.dir === 'asc';
    const sortBtn = h('button', { class: 'sort', type: 'button', onclick: () => setFilters({ dir: asc ? 'desc' : 'asc', page: 1 }) },
      'Time', h('span', { 'aria-hidden': 'true' }, asc ? '↑' : '↓'),
      h('span', { class: 'sr-only' }, asc ? 'sorted oldest first, select for newest first' : 'sorted newest first, select for oldest first'));
    const table = h('table', { class: 'scans' },
      h('caption', { class: 'sr-only' }, `Scans, ${asc ? 'oldest' : 'newest'} first`),
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col', 'aria-sort': asc ? 'ascending' : 'descending' }, sortBtn),
        h('th', { scope: 'col' }, 'Employee ID'),
        h('th', { scope: 'col', class: 'col-mid' }, 'Verified by'),
        h('th', { scope: 'col', class: 'col-low' }, 'Scanner'),
        h('th', { scope: 'col', class: 'col-low', title: 'The in/out state the scanner was set to. It does not tell which reader was used.' }, 'Scanner state'),
        h('th', { scope: 'col' }, 'HR delivery'))),
      h('tbody', {}, items.map(scanRow)));
    body.replaceChildren(table);
    S.fresh.clear();

    const from = (S.filters.page - 1) * PAGE_SIZE + 1;
    const to = Math.min(total, from + items.length - 1);
    $('#count').textContent = `${from}–${to} of ${total}`;
    $('#prev').disabled = S.filters.page <= 1;
    $('#next').disabled = to >= total;
    pager.hidden = false;
    if (!S.loadingScans) announce(`${plural(total, 'result')}`);
  }

  function describeFilters() {
    const f = S.filters; const bits = [];
    if (f.q) bits.push(`employee ID “${f.q}”`);
    if (f.hr) bits.push(`HR status “${f.hr}”`);
    if (f.sn) bits.push(`scanner ${f.sn}`);
    const d = resolvedDate();
    bits.push(d ? `on ${prettyDate(d)}` : 'on any date');
    return `Nothing found for ${bits.join(', ')}.`;
  }

  function scanRow(s) {
    const date = s.device24h ? s.device24h.slice(0, 10) : '';
    const time = /^\d{4}-/.test(s.device24h || '') ? s.device24h.slice(11, 19) : (s.device24h || '—');
    return h('tr', { class: S.fresh.has(s.id) ? 'fresh' : '' },
      h('td', { class: 'mono' }, S.filters.date === 'all' || resolvedDate() !== date ? h('span', { class: 'muted' }, `${date} `) : null, time),
      h('td', { class: 'mono' }, s.userId),
      h('td', { class: 'col-mid' }, s.verifyModeLabel || '—'),
      h('td', { class: 'col-low mono small' }, s.serialNumber),
      h('td', { class: 'col-low' }, s.statusLabel || '—'),
      h('td', {}, hrCell(s)));
  }

  function hrCell(s) {
    const busy = S.retrying.get(s.id);
    const map = { sent: ['Sent', 'ok'], pending: ['Sending', 'info'], retry: [`Retrying (${s.hrAttempts})`, 'warn'], failed: ['Failed', 'err'], disabled: ['Off', 'plain'] };
    const [label, cls] = map[s.hrStatus] || [s.hrStatus, ''];
    const kids = [h('span', { class: `tag ${cls}` }, label)];
    if ((s.hrStatus === 'failed' || s.hrStatus === 'retry') && s.hrResp) kids.push(h('span', { class: 'hr-detail' }, s.hrResp));
    if (s.hrStatus === 'failed') {
      kids.push(h('button', { class: 'btn small', type: 'button', disabled: busy === 'busy', onclick: () => retry(s.id) }, busy === 'busy' ? 'Queuing…' : 'Retry send'));
    }
    if (busy && busy !== 'busy') kids.push(h('span', { class: 'field-error', role: 'alert' }, busy));
    return h('div', { class: 'hr-cell' }, kids);
  }

  async function retry(id) {
    S.retrying.set(id, 'busy'); renderScans();
    try {
      const res = await api(`api/scans/${id}/retry`, null, { method: 'POST' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `The server answered ${res.status}`);
      S.retrying.delete(id);
      announce('Delivery queued again');
    } catch (e) {
      S.retrying.set(id, e instanceof AuthError ? 'Please sign in again.' : `Couldn’t queue it: ${e.message}`);
    }
    renderScans();
  }

  // ── export (token travels in a header, not in the address) ─────────
  async function exportCsv(ev) {
    ev.preventDefault();
    const btn = ev.currentTarget; const label = btn.textContent;
    btn.setAttribute('aria-disabled', 'true'); btn.textContent = 'Preparing…';
    try {
      const { limit, offset, ...p } = apiParams(); // eslint-disable-line no-unused-vars
      const res = await api('api/scans.csv', p);
      if (!res.ok) throw new Error(`The server answered ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      const a = h('a', { href: url, download: `attendance-${resolvedDate() || 'all-dates'}.csv` });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
      announce('Export downloaded');
    } catch (e) {
      if (e instanceof AuthError) showGate(); else announce(`Export failed: ${e.message}`);
    }
    btn.removeAttribute('aria-disabled'); btn.textContent = label;
  }

  // ── sign-in gate ───────────────────────────────────────────────────
  function showGate(message) {
    S.gated = true;
    $('#app').hidden = true; $('#gate-slot').hidden = false;
    clearTimeout(retryTimer); if (ws) { ws.onclose = null; ws.close(); }
    const input = h('input', { id: 'gate-pw', type: 'password', autocomplete: 'current-password', required: true, 'aria-describedby': 'gate-err' });
    const err = h('p', { class: 'field-error', id: 'gate-err', role: 'alert' }, message || (S.token ? 'That password wasn’t accepted. Check it and try again.' : ''));
    const form = h('form', { class: 'card gate', onsubmit: async (e) => {
      e.preventDefault();
      S.token = input.value; ls.set('bridge-token', S.token);
      try { await getJson('api/state'); location.reload(); } catch (x) { err.textContent = x instanceof AuthError ? 'That password wasn’t accepted. Check it and try again.' : `Can’t reach the bridge: ${x.message}`; input.select(); }
    } },
      h('h2', {}, 'Sign in to the dashboard'),
      h('p', { class: 'muted' }, 'This dashboard is password-protected. Ask whoever set up the bridge for the dashboard password.'),
      h('div', { class: 'field' }, h('label', { for: 'gate-pw' }, 'Dashboard password'), input, err),
      h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'));
    $('#gate-slot').replaceChildren(form);
    input.focus();
  }

  // ── wiring ─────────────────────────────────────────────────────────
  function applyTheme(t) {
    document.documentElement.dataset.theme = t; ls.set('bridge-theme', t); renderThemeBtn();
  }
  function effectiveTheme() {
    return document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  }
  function renderThemeBtn() {
    const dark = effectiveTheme() === 'dark';
    const b = $('#theme-btn'); b.textContent = dark ? 'Light mode' : 'Dark mode';
    b.removeAttribute('aria-label'); // the visible text is already the accessible name
  }

  function init() {
    renderThemeBtn();
    $('#theme-btn').addEventListener('click', () => applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'));
    $('#signout-btn').addEventListener('click', () => { S.signedOut = true; ls.del('bridge-token'); location.reload(); });
    $('#chart-toggle').addEventListener('click', () => { S.chartAsTable = !S.chartAsTable; ls.set('bridge-chart-table', S.chartAsTable ? '1' : '0'); renderChart(); });
    $('#filters').addEventListener('submit', (e) => e.preventDefault());
    $('#f-date').addEventListener('change', (e) => setFilters({ date: e.target.value || 'today', page: 1 }));
    $('#f-hr').addEventListener('change', (e) => setFilters({ hr: e.target.value, page: 1 }));
    $('#f-sn').addEventListener('change', (e) => setFilters({ sn: e.target.value, page: 1 }));
    let qTimer; $('#f-q').addEventListener('input', (e) => { clearTimeout(qTimer); const v = e.target.value.trim(); qTimer = setTimeout(() => setFilters({ q: v, page: 1 }), 300); });
    $('#f-today').addEventListener('click', () => setFilters({ date: 'today', page: 1 }));
    $('#f-alldates').addEventListener('click', () => setFilters({ date: 'all', page: 1 }));
    $('#export-btn').addEventListener('click', exportCsv);
    $('#prev').addEventListener('click', () => { setFilters({ page: S.filters.page - 1 }); $('#scans-title').scrollIntoView({ block: 'start' }); });
    $('#next').addEventListener('click', () => { setFilters({ page: S.filters.page + 1 }); $('#scans-title').scrollIntoView({ block: 'start' }); });
    let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (S.snap && !S.chartAsTable) renderChart(); }, 150); });
    addEventListener('popstate', () => { S.filters = readFilters(); renderFilters(); loadScans(); });

    renderTop();
    renderScans();
    loadState().then(() => { if (!$('#gate-slot').hidden) return; renderFilters(); return loadScans(); }).then(connectWs);

    // Safety net: refresh quietly when the tab becomes visible or every 30 s while the socket is down.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadState({ quiet: true }); loadScans({ quiet: true }); } });
    setInterval(() => { if (!document.hidden && S.live !== 'live') { loadState({ quiet: true }); loadScans({ quiet: true }); } }, 30000);
    // Relative times ("2 min ago") stay honest without refetching.
    setInterval(() => { if (!document.hidden && S.snap) { renderDevices(); renderEvents(); renderBanner(); } }, 20000);
  }

  init();
})();
