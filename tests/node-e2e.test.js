const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const http = require('http');
require('./helpers'); // isolates log output
const WebSocket = require('ws');
const { createNodeBridge } = require('../src/app');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One HTTP request per TCP connection — exactly how the F18 behaves. */
function deviceRequest(port, raw) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(raw));
    let out = '';
    s.on('data', (c) => (out += c));
    s.on('close', () => resolve(out));
    s.on('error', reject);
  });
}
const getJson = (port, path, headers = {}) => new Promise((resolve, reject) => {
  http.get({ port, path, headers }, (res) => {
    let b = ''; res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: b }));
  }).on('error', reject);
});

test('node runtime end-to-end: scanner → bridge → REST + WebSocket', async (t) => {
  const hrCalls = [];
  const hrServer = http.createServer((req, res) => { hrCalls.push(req.url); res.end('{"ok":true}'); });
  await new Promise((r) => hrServer.listen(0, '127.0.0.1', r));

  const app = createNodeBridge({
    pushPort: 0, bindIp: '127.0.0.1', wsPort: 0, allowedDeviceIps: [], offlineAfterSec: 300,
    timezone: 'Asia/Dhaka', dataFile: false, showRawData: false, dashboardToken: 'tok',
    hrApi: { enabled: true, url: `http://127.0.0.1:${hrServer.address().port}/api/attendnance`, timeoutMs: 2000, retryDelaysSec: [] },
  });
  app.start();
  await sleep(100);
  const pushPort = app.push.server.address().port;
  const wsPort = app.wsHub.httpServer.address().port;
  t.after(() => { app.stop(); hrServer.close(); });

  // 1. handshake + poll with INFO + a two-scan batch
  assert.match(await deviceRequest(pushPort, 'GET /iclock/cdata?SN=CGT1&options=all&pushver=2.4 HTTP/1.1\r\nHost: x\r\n\r\n'), /^HTTP\/1.1 200 OK[\s\S]*OK$/);
  await deviceRequest(pushPort, 'GET /iclock/getrequest?SN=CGT1&INFO=Ver%208.0.4.4-20191016,55,41,63967,192.168.50.30,10 HTTP/1.1\r\nHost: x\r\n\r\n');
  const body = '43\t2026-12-20 15:03:49\t1\t1\t\t0\t0\t\n54\t2026-12-20 15:10:00\t1\t1\t\t0\t0\t\n';
  const post = `POST /iclock/cdata?SN=CGT1&table=ATTLOG&Stamp=9999 HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  assert.match(await deviceRequest(pushPort, post), /200 OK/);
  await deviceRequest(pushPort, post); // retransmission is deduped
  await sleep(300);                     // HR queue runs in the background

  // 2. REST needs the token
  assert.equal((await getJson(wsPort, '/api/state')).status, 401);
  const state = JSON.parse((await getJson(wsPort, '/api/state', { Authorization: 'Bearer tok' })).body);
  assert.equal(state.runtime, 'node');
  assert.equal(state.stats.total, 2);
  assert.equal(state.devices[0].sn, 'CGT1');
  assert.equal(state.devices[0].online, true);
  assert.equal(state.devices[0].info.storedLogs, 63967);
  assert.deepEqual(state.recent.map((s) => [s.userId, s.device24h]), [['54', '2026-12-20 15:10:00'], ['43', '2026-12-20 15:03:49']]);
  assert.equal(hrCalls.length, 2);
  assert.match(hrCalls[0], /check_type=fingerPrint/);
  assert.equal(state.stats.hr.sent, 2);

  // 3. pages are served; unknown / traversal paths are not
  assert.match((await getJson(wsPort, '/')).type, /text\/html/);
  assert.equal((await getJson(wsPort, '/office')).status, 200);
  assert.equal((await getJson(wsPort, '/../config.js')).status, 404);
  assert.equal((await getJson(wsPort, '/health')).status, 200);

  // 4. WebSocket: token needed, snapshot first, then live pushes
  await assert.rejects(new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${wsPort}`); w.on('open', res); w.on('error', rej); }));
  const msgs = [];
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws?token=tok`);
  ws.on('message', (d) => msgs.push(JSON.parse(d)));
  await new Promise((r) => ws.on('open', r));
  await sleep(150);
  assert.equal(msgs[0].type, 'snapshot');
  assert.ok(msgs.some((m) => m.type === 'device'));
  assert.ok(msgs.some((m) => m.type === 'attendance'));
  const live = '99\t2026-12-20 16:00:00\t1\t1\t\t0\t0\t\n';
  await deviceRequest(pushPort, `POST /iclock/cdata?SN=CGT1&table=ATTLOG HTTP/1.1\r\nHost: x\r\nContent-Length: ${live.length}\r\n\r\n${live}`);
  await sleep(200);
  assert.ok(msgs.some((m) => m.type === 'attendance' && m.data[0].userId === '99'));
  ws.close();
});
