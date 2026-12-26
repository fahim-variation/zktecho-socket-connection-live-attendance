#!/usr/bin/env node
/**
 * ZKTeco F18 — realtime attendance bridge, local (Node) runtime.
 *
 *   scanner ──HTTP-ADMS──▶ PushServer (TCP 4370) ──▶ BridgeCore ──▶ WsHub (HTTP + WS 8080)
 *                                                       │               ├─ dashboard  /
 *                                                       │               ├─ office     /office
 *                                                       │               └─ REST       /api/*
 *                                                       └──▶ HR API (retrying)
 *
 * The same BridgeCore runs on Cloudflare (see worker/). DATA POLICY: shown
 * values come from the MACHINE's pushed data — its clock, its records — and
 * retransmissions of the same device log entry are deduped, never invented.
 */
const config = require("../config");
const logger = require("./logger");
const { createNodeBridge } = require("./app");

const app = createNodeBridge(config);
app.start();

logger.log(
  "BRIDGE",
  `Scanner (F18) expected at: ${config.deviceIp || "any"}  → push server bound to ${config.bindIp}:${config.pushPort}`,
);
logger.log("BRIDGE", `Dashboard: http://<this-pc-ip>:${config.wsPort}/   Office view: /office   WebSocket: ws://<this-pc-ip>:${config.wsPort}`);
logger.log("BRIDGE", `Time zone ${app.timezone} · history ${app.dataFile ? "kept in " + app.dataFile : "in memory only"} · dashboard ${config.dashboardToken ? "token-protected" : "open on this network"}`);

process.on("SIGINT", () => {
  logger.warn("BRIDGE", "Shutting down…");
  app.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  app.stop();
  process.exit(0);
});
