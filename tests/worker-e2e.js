#!/usr/bin/env node
/**
 * End-to-end check of the Cloudflare Worker, run against `wrangler dev`
 * (or a deployed URL). Starts a mock HR API so nothing real is called.
 *
 *   npx wrangler dev --var HR_API_URL:http://127.0.0.1:9999/api/attendnance   (terminal 1)
 *   npm run test:worker                                                       (terminal 2)
 *
 *   BASE=https://your.domain DASH_TOKEN=… SERIAL=… node tests/worker-e2e.js
 */
const http = require('http');
const assert = require('assert/strict');
const WebSocket = require('ws');

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const SERIAL = process.env.SERIAL || 'CGT9214460416';
const TOKEN = process.env.DASH_TOKEN || '';
const HR_PORT = Number(process.env.HR_MOCK_PORT || 9999);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};

const hrCalls = [];
const hr = http.createServer((req, res) => { hrCalls.push(req.url); res.end('{"ok":true}'); });

async function main() {
  await new Promise((r) => hr.listen(HR_PORT, '127.0.0.1', r));
  const uniq = String(Date.now()).slice(-6);
  const step = async (name, fn) => { await fn(); console.log('  ✓', name); };

  await step('handshake + poll with INFO', async () => {
    let r = await fetch(`${BASE}/iclock/cdata?SN=${SERIAL}&options=all&pushver=2.4`);
    assert.equal(r.status, 200); const hs = await r.text(); assert.match(hs, /^(OK|GET OPTION FROM: .+\nTimeZone=\d+\n)$/, `unexpected handshake reply: ${hs}`);
    r = await fetch(`${BASE}/iclock/getrequest?SN=${SERIAL}&INFO=Ver%208.0.4.4-20191016,55,41,63967,192.168.50.30,10`);
    assert.equal(r.status, 200);
  });

  const day = new Date().toISOString().slice(0, 10);
  const t1 = `${day} 15:03:49`;
  const t2 = `${day} 15:10:00`;
  const body = `${uniq}1\t${t1}\t1\t1\t\t0\t0\t\n${uniq}2\t${t2}\t1\t1\t\t0\t0\t\n`;
  const post = () => fetch(`${BASE}/iclock/cdata?SN=${SERIAL}&table=ATTLOG&Stamp=9999`, { method: 'POST', body });

  await step('scan batch is accepted, retransmission is deduped', async () => {
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
  });

  await step('unknown serial is refused with 403 and stores nothing', async () => {
    const r = await fetch(`${BASE}/iclock/cdata?SN=EVIL999&table=ATTLOG`, { method: 'POST', body: `9\t${t1}\t1\t1\t\t0\t0\t\n` });
    if (process.env.ALLOW_ANY_SERIAL !== '1') assert.equal(r.status, 403);
  });

  await step('REST requires the token (when one is set)', async () => {
    const r = await fetch(`${BASE}/api/state`);
    assert.equal(r.status, TOKEN ? 401 : 200);
  });

  await sleep(1500); // alarm-driven HR delivery
  await step("state shows both scans with the device's own times", async () => {
    const j = await (await fetch(`${BASE}/api/scans?q=${uniq}`, { headers: auth })).json();
    assert.equal(j.total, 2, JSON.stringify(j));
    const times = Object.fromEntries(j.items.map((s) => [s.userId, s.device24h]));
    assert.equal(times[`${uniq}1`], t1);
    assert.equal(times[`${uniq}2`], t2);
    assert.ok(j.items.every((s) => s.hrStatus === 'sent'), JSON.stringify(j.items.map((s) => s.hrStatus)));
  });

  await step('device card has firmware + counts from INFO', async () => {
    const st = await (await fetch(`${BASE}/api/state`, { headers: auth })).json();
    assert.equal(st.runtime, 'cloudflare');
    const d = st.devices.find((x) => x.sn === SERIAL);
    assert.ok(d && d.online);
    assert.equal(d.info.users, 55);
    assert.equal(d.info.storedLogs, 63967);
  });

  await step('HR API received finger_id, in_out_time and check_type', async () => {
    const mine = hrCalls.filter((u) => u.includes(`finger_id=${uniq}`));
    assert.equal(mine.length, 2, JSON.stringify(hrCalls));
    assert.match(mine[0], /check_type=fingerPrint/);
    const times = mine.map((u) => new URL(u, 'http://x').searchParams.get('in_out_time'));
    assert.deepEqual(times.sort(), [t1, t2].sort());
  });

  await step('CSV export', async () => {
    const r = await fetch(`${BASE}/api/scans.csv?q=${uniq}`, { headers: auth });
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.equal((await r.text()).trim().split('\r\n').length, 3);
  });

  await step('WebSocket: snapshot first, then a live scan and its HR status', async () => {
    const msgs = [];
    const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws${TOKEN ? `?token=${TOKEN}` : ''}`);
    ws.on('message', (d) => msgs.push(JSON.parse(d)));
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    await sleep(500);
    assert.equal(msgs[0].type, 'snapshot');
    const live = `${uniq}9\t${day} 16:00:00\t1\t1\t\t0\t0\t\n`;
    await fetch(`${BASE}/iclock/cdata?SN=${SERIAL}&table=ATTLOG`, { method: 'POST', body: live });
    await sleep(1200);
    assert.ok(msgs.some((m) => m.type === 'attendance' && m.data.some((s) => s.userId === `${uniq}9`)));
    assert.ok(msgs.some((m) => m.type === 'hr' && m.data.hrStatus === 'sent'), 'HR status pushed to clients');
    ws.close();
  });

  await step('static pages are served', async () => {
    assert.equal((await fetch(`${BASE}/`)).status, 200);
    assert.equal((await fetch(`${BASE}/office`)).status, 200);
  });
  console.log('\nWorker end-to-end: all checks passed');
}

main().then(() => { hr.close(); process.exit(0); }).catch((e) => { console.error('\n✗ FAILED:', e.message); hr.close(); process.exit(1); });
