const test = require('node:test');
const assert = require('node:assert/strict');
const { makeCore, scan } = require('./helpers');
const { handleAdmsRequest, parseDeviceInfo } = require('../src/core/adms');
const { buildHrRequest } = require('../src/core/hr');
const { routeApi } = require('../src/core/api');
const { toCsv } = require('../src/core/scans');
const { localDate, dayAndHour } = require('../src/core/time');

test('each scan in a batch keeps its OWN device time', () => {
  const r = handleAdmsRequest(scan('SN1', [['43', '2026-12-20 15:03:49'], ['54', '2026-12-20 15:10:00']]));
  assert.deepEqual(r.records.map((x) => [x.userId, x.device24h, x.clockInvalid]),
    [['43', '2026-12-20 15:03:49', false], ['54', '2026-12-20 15:10:00', false]]);
});

test('INFO string on a poll is decoded', () => {
  const info = parseDeviceInfo('Ver 8.0.4.4-20191016,55,41,63967,192.168.50.30,10,-1,0,0,101');
  assert.equal(info.firmware, '8.0.4.4-20191016');
  assert.equal(info.users, 55);
  assert.equal(info.storedLogs, 63967);
});

test('poll replies OK and handshake is recognised', () => {
  assert.equal(handleAdmsRequest({ path: '/iclock/getrequest', query: { SN: 'A' }, body: '' }).kind, 'poll');
  assert.equal(handleAdmsRequest({ path: '/iclock/cdata', query: { SN: 'A', options: 'all' }, body: '' }).kind, 'handshake');
});

test('HR URL carries finger_id, in_out_time and check_type=fingerPrint', () => {
  const { url, inOutTime } = buildHrRequest('https://hr.example/api/attendnance', { userId: '43', device24h: '2026-12-20 15:03:49' });
  const u = new URL(url);
  assert.equal(u.searchParams.get('finger_id'), '43');
  assert.equal(u.searchParams.get('in_out_time'), '2026-12-20 15:03:49');
  assert.equal(u.searchParams.get('check_type'), 'fingerPrint');
  assert.equal(inOutTime, '2026-12-20 15:03:49');
});

test('invalid device clock is substituted with server time, and says so', () => {
  const r = buildHrRequest('https://h/x', { userId: '1', device24h: '(device clock not set — timestamp invalid)' },
    { timezone: 'Asia/Dhaka', now: new Date('2026-12-20T09:00:00Z') });
  assert.equal(r.inOutTime, '2026-12-20 15:00:00');
  assert.match(r.note, /substituted/);
});

test('time zone helpers', () => {
  assert.equal(localDate(new Date('2026-12-20T20:00:00Z'), 'Asia/Dhaka'), '2026-12-21');
  assert.deepEqual(dayAndHour('2026-12-20 15:03:49', new Date().toISOString(), 'Asia/Dhaka'),
    { day: '2026-12-20', hour: 15, timeSource: 'device' });
});

test('bridge: first contact, dedupe, broadcast, HR delivery', async () => {
  const { core, store, calls, events } = makeCore();
  const r1 = await core.handleAdms(scan('SN1', [['43', '2026-12-20 15:03:49']]));
  assert.equal(r1.status, 200);
  assert.equal(r1.body, 'OK');
  // identical retransmission is the same device log entry → ignored
  await core.handleAdms(scan('SN1', [['43', '2026-12-20 15:03:49']]));
  assert.equal(await store.totalScans(), 1);
  assert.equal(events.filter((e) => e.type === 'attendance').length, 1);
  assert.deepEqual(events.find((e) => e.type === 'device').data.event, 'connected');

  await core.processHrQueue();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /finger_id=43/);
  assert.equal((await store.recent(1))[0].hrStatus, 'sent');
});

test('bridge: HR failure retries, then gives up, then operator retry works', async () => {
  let ok = false;
  const { core, store, events } = makeCore({
    fetch: async () => (ok ? { status: 200, text: async () => 'fine' } : { status: 500, text: async () => 'boom' }),
  });
  await core.handleAdms(scan('SN1', [['7', '2026-12-20 09:00:00']]));
  await core.processHrQueue();                       // attempt 1 → retry (delay 0)
  assert.equal((await store.recent(1))[0].hrStatus, 'failed'); // delays [0,0] + loop drains all three attempts
  assert.equal((await store.recent(1))[0].hrAttempts, 3);
  assert.ok(events.some((e) => e.type === 'hr' && e.data.hrStatus === 'failed'));
  ok = true;
  const id = (await store.recent(1))[0].id;
  assert.ok(await core.retryHr(id));
  await core.processHrQueue();
  assert.equal((await store.recent(1))[0].hrStatus, 'sent');
  assert.equal(await core.retryHr(id), null);        // already sent → not retryable
});

test('bridge: silent device goes offline, then reconnects', async () => {
  const { core, store, events } = makeCore({ core: { offlineAfterSec: 1 } });
  await core.handleAdms({ method: 'GET', path: '/iclock/getrequest', query: { SN: 'SN9' }, body: '' });
  store.devices.get('SN9').lastSeen = new Date(Date.now() - 5000).toISOString();
  assert.deepEqual(await core.sweep(), ['SN9']);
  assert.equal(events.filter((e) => e.type === 'device').at(-1).data.event, 'disconnected');
  await core.handleAdms({ method: 'GET', path: '/iclock/getrequest', query: { SN: 'SN9' }, body: '' });
  assert.equal(events.filter((e) => e.type === 'device').at(-1).data.event, 'reconnected');
});

test('bridge: serial allow-list rejects strangers with 403', async () => {
  const { core, store } = makeCore({ core: { allowedSerials: ['GOOD'] } });
  const bad = await core.handleAdms(scan('EVIL', [['1', '2026-12-20 09:00:00']]));
  assert.equal(bad.status, 403);
  assert.equal(await store.totalScans(), 0);
  assert.equal((await core.handleAdms(scan('GOOD', [['1', '2026-12-20 09:00:00']]))).status, 200);
});

test('api: token required when configured, never for /health', async () => {
  const { core } = makeCore();
  const open = (p, token, auth) => routeApi(core, { method: 'GET', pathname: p, params: token ? { token } : {}, authorization: auth }, { token: 's3cret' });
  assert.equal((await open('/health')).status, 200);
  assert.equal((await open('/api/state')).status, 401);
  assert.equal((await open('/api/state', 'wrong')).status, 401);
  assert.equal((await open('/api/state', 's3cret')).status, 200);
  assert.equal((await open('/api/state', '', 'Bearer s3cret')).status, 200);
});

test('api: list, filter, paginate and export', async () => {
  const { core } = makeCore();
  const rows = Array.from({ length: 30 }, (_, i) => [String(100 + i), `2026-12-20 ${String(8 + (i % 10)).padStart(2, '0')}:00:${String(i).padStart(2, '0')}`]);
  await core.handleAdms(scan('SN1', rows));
  const page = await core.listScans({ date: '2026-12-20', limit: '10', offset: '10' });
  assert.equal(page.total, 30);
  assert.equal(page.items.length, 10);
  assert.equal((await core.listScans({ q: '105' })).total, 1);
  assert.equal((await core.listScans({ date: '2026-01-01' })).total, 0);
  const csv = await core.scansCsv({ date: '2026-12-20' });
  assert.equal(csv.trim().split('\r\n').length, 31);
  const st = await core.state();
  assert.equal(st.stats.total, 30);
});

test('csv neutralises spreadsheet formulas', () => {
  const out = toCsv([{ id: 1, userId: '=HYPERLINK("x")', device24h: 't', statusLabel: 's', verifyModeLabel: 'v', serialNumber: 'n', receivedAt: 'r', hrStatus: 'sent' }]);
  assert.match(out, /"'=HYPERLINK/);
});

test('handshake tells the scanner its time zone only when configured', async () => {
  const { handleAdmsRequest } = require('../src/core/adms');
  const req = { method: 'GET', path: '/iclock/cdata', query: { SN: 'S1', options: 'all' }, body: '' };
  assert.equal(handleAdmsRequest(req, {}).reply, 'OK');
  const r = handleAdmsRequest(req, { deviceTimeZone: '6' }).reply;
  assert.equal(r, 'GET OPTION FROM: S1\nTimeZone=6\n');
  assert.equal(handleAdmsRequest(req, { deviceTimeZone: '' }).reply, 'OK');
});

test('clock correction shifts the scanner time by whole minutes, across midnight', () => {
  const { shiftWallClock } = require('../src/core/adms');
  assert.equal(shiftWallClock('2026-12-26 15:09:30', -120), '2026-12-26 13:09:30');
  assert.equal(shiftWallClock('2026-12-27 00:30:00', -120), '2026-12-26 22:30:00');
  assert.equal(shiftWallClock('(device clock not set — timestamp invalid)', -120), '(device clock not set — timestamp invalid)');
  assert.equal(shiftWallClock('2026-12-26 15:09:30', 0), '2026-12-26 15:09:30');
  const body = '1001\t2026-12-26 15:09:30\t1\t1\t0\t0\t0\n';
  const out = handleAdmsRequest({ method: 'POST', path: '/iclock/cdata', query: { SN: 'S1', table: 'ATTLOG', Stamp: '1' }, body }, { clockCorrectionMin: -120 });
  assert.equal(out.records[0].device24h, '2026-12-26 13:09:30');
});
