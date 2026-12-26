/**
 * Wires the local Node runtime together. Kept separate from src/index.js so the
 * test-suite can start a full bridge on ephemeral ports with its own config.
 */
const path = require("path");
const logger = require("./logger");
const { describeScan } = require("./scan-detail");
const { BridgeCore } = require("./core/bridge");
const { MemoryStore } = require("./core/memory-store");
const { HrForwarder } = require("./core/hr");
const { openPersist } = require("./file-persist");
const { PushServer } = require("./push-server");
const { WsHub } = require("./ws-hub");

/** @param {object} config  same shape as config.js */
function createNodeBridge(config) {
  const timezone =
    config.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  // ── storage: memory, mirrored to data/scans.jsonl so a restart keeps history ──
  const dataFile =
    config.dataFile === undefined ? "data/scans.jsonl" : config.dataFile;
  const disk = dataFile ? openPersist(path.resolve(__dirname, "..", dataFile)) : null;
  const store = new MemoryStore({
    persist: disk && disk.persist,
    seed: disk ? disk.seed : [],
  });
  
  const hr = new HrForwarder({ ...(config.hrApi || {}), timezone });
  const wsHub = new WsHub(config.wsPort, { token: config.dashboardToken });
  
  const core = new BridgeCore({
    store,
    hr,
    runtime: "node",
    devicePort: config.pushPort,
    deviceTimeZone: config.deviceTimeZone === undefined ? null : config.deviceTimeZone,
    clockCorrectionMin: config.clockCorrectionMin || 0,
    timezone,
    allowedSerials: config.allowedSerials || [],
    offlineAfterSec: config.offlineAfterSec || 300,
    retryDelaysSec: config.hrApi && config.hrApi.retryDelaysSec,
    broadcast: (msg) => wsHub.broadcast(msg),
    hooks: {
      log: (level, tag, msg) => (logger[level === "warn" ? "warn" : "log"])(tag, msg),
  
      onScans(fresh) {
        for (const rec of fresh) {
          logger.data("BRIDGE", `employeeID=${rec.userId}   checkinTime=${rec.device24h}`);
          logger.data("SCAN", describeScan(rec)); // every column + decoded meaning
        }
      },
  
      onHr(scan, result) {
        if (result.ok) {
          logger.ok("API", `→ HR ${scan.userId} @ ${result.inOutTime}${result.note}  resp=${result.resp.slice(0, 80)}`);
        } else if (scan.hrStatus === "retry") {
          logger.warn("API", `HR delivery for ${scan.userId} failed: ${result.resp} — retry ${scan.hrAttempts} scheduled for ${scan.hrNext}`);
        } else {
          logger.err("API", `FAILED for ${scan.userId}: ${result.resp}  (gave up after ${scan.hrAttempts} attempts — retry it from the dashboard)`);
        }
      },
  
      onDevice(event, sn) {
        const icon = event === "connected" ? "🔌" : event === "reconnected" ? "🔄" : "📴";
        const label =
          event === "connected"
            ? "connected (first contact)"
            : event === "reconnected"
              ? "RE-connected — back online"
              : "disconnected — waiting for device";
        logger.log("BRIDGE", `${icon} Scanner ${label}${sn ? " — SN=" + sn : ""}`);
      },
  
      scheduleHr: () => setImmediate(() => core.processHrQueue().catch((e) => logger.err("API", e.message))),
    },
  });
  
  wsHub.attachCore(core);
  
  const push = new PushServer(
    config.pushPort,
    {
      // raw-line legacy protocol feeds the very same pipeline
      onAttendance: (records, sn) => core.ingest(sn, records).catch((e) => logger.err("BRIDGE", e.message)),
      onDevice: (event, sn) => core.legacyDeviceEvent(event, sn).catch((e) => logger.err("BRIDGE", e.message)),
    },
    config.allowedDeviceIps || [],
    config.bindIp || "0.0.0.0",
    config.offlineAfterSec || 300,
    config.showRawData !== false,
  );
  push.attachCore(core);

  let ticker = null;
  let watchdog = null;

  function start() {
    push.start();
    wsHub.start();
    // Offline detection + HR retries
    ticker = setInterval(() => core.tick().catch((e) => logger.err("BRIDGE", e.message)), 5000);
    // If either listener died after start, exit instead of looking "connected".
    watchdog = setInterval(() => {
      const pushDead = !push.server || !push.server.listening;
      const wsDead = !wsHub.httpServer || !wsHub.httpServer.listening;
      if (pushDead) {
        logger.err("BRIDGE", "Push server is NOT running — device can never connect!");
        logger.err("BRIDGE", "→ Most common cause: port 4370 already in use. Fix and restart.");
        process.exit(1);
      }
      if (wsDead) {
        logger.err("BRIDGE", "Dashboard/WebSocket server is NOT running — clients can never connect!");
        logger.err("BRIDGE", `→ Most common cause: port ${config.wsPort} already in use. Fix and restart.`);
        process.exit(1);
      }
    }, 3000);
  }

  function stop() {
    clearInterval(ticker);
    clearInterval(watchdog);
    push.stop();
    wsHub.stop();
    if (disk) disk.close();
  }

  return { core, store, push, wsHub, start, stop, timezone, dataFile };
}

module.exports = { createNodeBridge };
