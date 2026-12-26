const os = require('os');
const fs = require('fs');
const path = require('path');
// Keep test logs out of the project's real logs/ folder.
process.env.BRIDGE_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-logs-'));

const { BridgeCore } = require('../src/core/bridge');
const { MemoryStore } = require('../src/core/memory-store');
const { HrForwarder } = require('../src/core/hr');

/** A scan POST exactly as the F18 sends it (tab separated, 24h time string). */
function attBody(rows) {
  return rows.map(([id, time]) => `${id}\t${time}\t1\t1\t\t0\t0\t\n`).join('');
}

function makeCore(overrides = {}) {
  const calls = [];
  const events = [];
  const fakeFetch = overrides.fetch || (async (url) => {
    calls.push(String(url));
    return { status: 200, text: async () => '{"ok":true}' };
  });
  const store = new MemoryStore();
  const core = new BridgeCore({
    store,
    hr: new HrForwarder({ enabled: true, url: 'https://hr.example/api/attendnance', fetch: fakeFetch, timeoutMs: 500 }),
    timezone: 'Asia/Dhaka',
    offlineAfterSec: 300,
    retryDelaysSec: [0, 0],
    broadcast: (m) => events.push(m),
    hooks: {},
    ...overrides.core,
  });
  return { core, store, calls, events };
}

const scan = (sn, rows, extra = {}) => ({
  method: 'POST', path: '/iclock/cdata',
  query: { SN: sn, table: 'ATTLOG', Stamp: '9999' },
  body: attBody(rows), remoteIp: '192.168.50.30', ...extra,
});

module.exports = { makeCore, scan, attBody };
