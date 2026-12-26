/**
 * ZKTeco PUSH / ADMS TCP server.
 *
 * The F18 connects TO this server on port 4370 and pushes events.
 * Protocol reference: https://github.com/LegenDARYFDL/zk_tunnel
 *
 * Packet format:
 *   <CMD>\t<key=param>\t...\n<body bytes>\n
 *
 * Lifecycle:
 *   1. Device sends "REGISTER ..." -> we answer "OK"
 *   2. Device sends "DATA UPDATEuserinfo ..." -> we answer "OK"
 *   3. Device sends "DATA Attlog ..." every time a clock event happens
 *      (or in batches) -> we parse records and hand them to onAttendance
 */
const net = require("net");
const {
  CMD,
  DATA_CMD,
  parseHeader,
  parseOptions,
  parseAttLog,
  humanStatus,
  humanVerifyMode,
} = require("./protocol");
const logger = require("./logger");

let LOG_DEVICE_POLLS = false;
try {
  LOG_DEVICE_POLLS = require("../config").logDevicePolls === true;
} catch (_) {
  /* config optional */
}

/** Normalize IPv4-mapped IPv6 addresses (e.g. '::ffff:192.168.50.33') to plain IPv4. */
function normalizeIp(addr) {
  return String(addr || "").replace(/^::ffff:/, "");
}

/** A small per-connection state machine. */
class DeviceSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.sn = "";
    this.id = "";
    this.pending = null; // command we're currently awaiting data for
  }

  digest() {
    // Hand the whole buffered packet off for processing
    const packet = this.buffer;
    this.buffer = Buffer.alloc(0);
    return packet;
  }
}

class PushServer {
  /**
   * @param {number} port            TCP port to listen on (4370 default)
   * @param {{ onAttendance?: Function, onDevice?: Function, onLog?: Function }} handlers
   * @param {string[]} [allowedIps]  optional whitelist of device IPs (empty/undefined = accept all)
   * @param {string} [bindIp]        local interface to listen on
   * @param {number} [offlineAfterSec] seconds of device silence before 'disconnected'
   * @param {boolean} [showRawData]  dump the full raw device bytes for every request
   */
  constructor(
    port,
    handlers = {},
    allowedIps = [],
    bindIp = "0.0.0.0",
    offlineAfterSec = 300,
    showRawData = false,
  ) {
    this.port = port;
    this.handlers = handlers;
    this.allowedIps = allowedIps || [];
    this.bindIp = bindIp;
    this.offlineAfterSec = offlineAfterSec;
    this.showRawData = showRawData;
    this.devices = new Map(); // sn -> DeviceSession
    this.server = null;
    this.core = null; // BridgeCore — attached by src/index.js before start()
    this.httpHandler = new HttpAdmsHandler(this, showRawData);
  }

  /** @param {import('./core/bridge').BridgeCore} core */
  attachCore(core) {
    this.core = core;
  }

  start() {
    this.server = net.createServer((socket) => this.onConnection(socket));

    this.server.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        logger.err("PUSH", `Port ${this.port} is already in use!`);
        logger.err(
          "PUSH",
          '→ Another bridge instance (or ZKTeco ZKAccess/ZKTime "Intellicon" service) is running.',
        );
        logger.err(
          "PUSH",
          "→ Fix: kill the old process or run:  sudo lsof -i :" +
            this.port +
            "  then kill <PID>",
        );
        process.exit(1);
      }
      if (e.code === "EADDRNOTAVAIL") {
        logger.err(
          "PUSH",
          `Cannot bind to ${this.bindIp} — this PC does not own that IP!`,
        );
        logger.err(
          "PUSH",
          "→ Check `hostname -I` and set config.js → bindIp to one of those (or 0.0.0.0).",
        );
        process.exit(1);
      }
      logger.err("PUSH", `Server error: ${e.message}`);
    });

    this.server.listen(this.port, this.bindIp, () => {
      logger.ok(
        "PUSH",
        `Listening on ${this.bindIp}:${this.port} (waiting for F18 to connect)`,
      );
    });

    return this.server;
  }

  stop() {
    if (this.server) this.server.close();
  }

  onConnection(socket) {
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;

    // Optional IP whitelist (config.allowedDeviceIps)
    const normIp = normalizeIp(socket.remoteAddress);
    if (this.allowedIps.length && !this.allowedIps.includes(normIp)) {
      logger.warn(
        "PUSH",
        `Rejected connection from ${remote} (IP ${normIp} not in allowedDeviceIps)`,
      );
      socket.destroy();
      return;
    }

    // NOTE: HTTP-ADMS firmware opens a NEW TCP connection for EVERY request
    // (handshake, polls, scans…) so "Device connected" per-connection would
    // spam the console forever. Silent-accept here; the ONE-TIME
    // "Scanner connected" event is emitted from HttpAdmsHandler when the
    // device's SN first registers, and "Scanner disconnected" fires only
    // after 90s of true inactivity.

    const session = new DeviceSession(socket);
    session.remote = remote;
    session.mode = null; // 'http' or 'line' — detected on first bytes

    session.chunkNo = 0;
    socket.on("data", (chunk) => {
      // Full, unfiltered record of everything the machine sent → logs/device-raw-*.log
      session.chunkNo += 1;
      // The scanner polls GET /iclock/getrequest every ~30s as a keepalive.
      // Those fill the file with noise, so they are skipped unless
      // config.logDevicePolls is true. Everything else is always recorded.
      const isPoll =
        session.chunkNo === 1 &&
        /^GET \/iclock\/getrequest/i.test(chunk.slice(0, 40).toString("latin1"));
      if (!isPoll || LOG_DEVICE_POLLS) {
        logger.raw(`device ${remote} chunk#${session.chunkNo}`, chunk);
      }

      if (session.mode === null) {
        const head = chunk.slice(0, 12).toString("latin1").toUpperCase();
        if (
          head.startsWith("GET ") ||
          head.startsWith("POST ") ||
          head.startsWith("PUT ") ||
          head.startsWith("HTTP")
        ) {
          session.mode = "http";
        } else {
          session.mode = "line";
          logger.log("PUSH", `Device ${normIp} speaks raw line PUSH protocol`);
        }
      }
      if (session.mode === "http") {
        this.httpHandler.feed(session, chunk).catch((e) =>
          logger.err("HTTP", `Unhandled: ${e.message}`),
        );
      } else {
        session.buffer = Buffer.concat([session.buffer, chunk]);
        this.processBuffer(session, remote);
      }
    });

    socket.on("error", (e) => {
      logger.err("PUSH", `Socket error from ${remote}: ${e.message}`);
    });

    socket.on("close", () => {
      // HTTP-ADMS makes a NEW TCP connection for EVERY request/poll (~3s apart).
      // Logging each one as connect/disconnect is pure noise, so for http-mode
      // sessions the real online/offline is tracked via idle timeout in
      // BridgeCore.sweep(). Only raw-line sessions log lifecycle here.
      if (session.mode === "line") {
        logger.log("PUSH", `Device ${session.sn || remote} disconnected`);
        if (session.sn) this.devices.delete(session.sn);
        this.handlers.onDevice &&
          this.handlers.onDevice("disconnected", session.sn || remote);
      }
    });
  }

  processBuffer(session, remote) {
    // Loop in case multiple packets arrived back-to-back in one chunk
    let sawPacket = false;
    for (;;) {
      const buf = session.buffer;
      const newlineIdx = buf.indexOf("\n");
      if (newlineIdx === -1) break; // need more bytes for header

      const headerLine = buf.slice(0, newlineIdx).toString("latin1");
      const header = parseHeader(headerLine);
      if (!header.cmd) break;

      // Body length may be advertised by the device (e.g. DATA commands)
      const bodyLenStr = header.params.CDATA || "0";
      const declared = parseInt(bodyLenStr, 10);

      const bodyStart = newlineIdx + 1;
      const availableBody = buf.length - bodyStart;

      // Some packets (like REG/ACKs) carry no CDATA length
      const expectBody = declared > 0;
      if (expectBody && availableBody < declared) break; // wait for rest

      const body = expectBody
        ? buf.slice(bodyStart, bodyStart + declared)
        : buf.slice(bodyStart, buf.length);

      // Remove consumed bytes (+ trailing \n if body present)
      const consumed =
        bodyStart +
        (expectBody ? declared : 0) +
        (expectBody && availableBody > declared ? 1 : 0);
      session.buffer = buf.slice(consumed);

      this.handlePacket(header, body, session, remote);
      sawPacket = true;
      if (session.buffer.length === 0) break;
    }
    if (sawPacket && typeof this.flushEvents === "function") {
      this.flushEvents(session);
    }
  }

  handlePacket(header, body, session, remote) {
    switch (header.cmd) {
      case CMD.REG_REQUEST: {
        session.sn = header.params.SN || "";
        session.id = header.params.ID || "1";
        this.devices.set(session.sn, session);
        logger.ok(
          "PUSH",
          `Device REGISTERED  SN=${session.sn}  ID=${session.id}  IP=${remote}`,
        );
        this.send(session, `${CMD.REG_RESPONSE}\tOK\n`);
        this.handlers.onDevice &&
          this.handlers.onDevice("connected", session.sn);
        break;
      }

      case "DATA UPDATE userinfo": {
        logger.log(
          "PUSH",
          `User info packet from ${session.sn || remote} (${body.length} bytes)`,
        );
        this.send(
          session,
          `${CMD.ACK_OK}\t${header.params.RequestID || ""}\t1\t${header.params.CounterID || ""}\n`,
        );
        break;
      }

      case "DATA UPDATE fingerprint": {
        logger.log(
          "PUSH",
          `Fingerprint template packet from ${session.sn || remote} (${body.length} bytes)`,
        );
        this.send(session, `${CMD.ACK_UNKNOW}\n`);
        break;
      }

      case DATA_CMD: {
        this.handleData(header, body, session, remote);
        break;
      }

      default: {
        logger.warn("PUSH", `Unknown cmd "${header.cmd}" from ${remote}`);
        this.send(session, `${CMD.ACK_UNKNOW}\n`);
      }
    }
  }

  handleData(header, body, session, remote) {
    const reqId = header.params.RequestID || "";
    switch (header.params.table) {
      case "ATTLOG": {
        const records = parseAttLog(body, reqId);
        for (const r of records) {
          r.serialNumber = session.sn;
          r.deviceIp = remote.split(":")[0];
          r.eventType = "attendance";
          r.statusLabel = humanStatus(r.status);
          r.verifyModeLabel = humanVerifyMode(r.verifyMode);
          r.device24h =
            r.device24h || r.timestamp.slice(0, 19).replace("T", " "); // raw-data seconds win
        }
        if (records.length) {
          logger.data(
            "PUSH",
            `(${records.length}) attendance records from ${session.sn}`,
          );
          this.handlers.onAttendance &&
            this.handlers.onAttendance(records, session.sn);
        }
        this.ack(session, reqId, records.length);
        break;
      }

      case "options": {
        const options = parseOptions(body);
        logger.log(
          "PUSH",
          `Device ${session.sn} options: ${options.FWG_version || "unknown fw"}`,
        );
        this.send(
          session,
          `${CMD.ACK_OK}\t${reqId}\t1\t${options.FWG_version || ""}\n`,
        );
        break;
      }

      case "userinfo": {
        logger.log("PUSH", `User info packet (${records_bytes(body)} bytes)`);
        this.ack(session, reqId, 1);
        break;
      }

      case "fingerprint": {
        logger.log("PUSH", `Fingerprint template packet`);
        this.ack(session, reqId, 1);
        break;
      }

      default:
        logger.warn(
          "PUSH",
          `Unknown DATA table "${header.params.table}" from ${session.sn}`,
        );
        this.ack(session, reqId, 0);
    }
  }

  ack(session, reqId, count) {
    // Reply format: OK\t<requestId>\t<count>\t...\n  -> stops the device retrying
    this.send(session, `${CMD.ACK_OK}\t${reqId}\t${count}\t\n`);
  }

  send(session, text) {
    if (!session.socket.writable) return;
    session.socket.write(text);
  }
}

/** tiny helper for logging */
function records_bytes(buf) {
  return buf ? buf.length : 0;
}

/**
 * ── HTTP-ADMS endpoint (newer ZKTeco firmware, incl. many F18 builds) ──────
 * Device sends GET/POST to:  /iclock/cdata?SN=xxx&table=ATTLOG&CDATA=n...
 * Handshakes go to /iclock/cdata?SN=xxx&options=all (device info)
 * Server replies with a short plain-text HTTP response ("OK", "OK:...").
 *
 * ATTLOG cdata records: userId\tsecondsSince2000\tstatus\tverify\tres1\tres2\n
 */
function parseHttpBuffer(str) {
  const sep = str.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
  const splitAt = str.indexOf(sep);
  if (splitAt === -1) return null; // headers not complete yet
  const head = str.slice(0, splitAt);
  let body = str.slice(splitAt + sep.length);

  const lines = head.split("\r\n");
  const [method, rawPath] = lines[0].split(" ");
  const qIdx = rawPath.indexOf("?");
  const path = qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
  const query = {};
  if (qIdx !== -1) {
    // query may continue into body when CDATA= announces body len; keep simple
    const qs = new URLSearchParams(rawPath.slice(qIdx + 1));
    for (const [k, v] of qs) query[k] = v;
  }

  // CDATA may be split across header and body; join them
  const cdataLen = parseInt(query.CDATA || "0", 10);
  if (cdataLen > 0 && body.length < cdataLen) return null; // wait for full body
  if (cdataLen > 0) body = body.slice(0, cdataLen);

  return {
    method,
    path,
    query,
    body,
    consumed: splitAt + sep.length + body.length + (cdataLen > 0 ? 0 : 0),
  };
}

/**
 * Thin TCP/HTTP transport for the F18's HTTP-ADMS requests. All protocol and
 * business logic lives in src/core (shared with the Cloudflare Worker); this
 * class only frames HTTP bytes, writes the reply, and keeps the optional raw
 * terminal dump.
 */
class HttpAdmsHandler {
  constructor(pushServer, showRaw = false) {
    this.push = pushServer;
    this.showRaw = showRaw;
  }

  reply(status, text = "OK") {
    const reason = status === 200 ? "OK" : status === 403 ? "Forbidden" : "Internal Server Error";
    return `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;
  }

  async feed(session, chunk) {
    session.buffer = Buffer.concat([session.buffer, chunk]);
    const req = parseHttpBuffer(session.buffer.toString("latin1"));
    if (!req) return; // partial HTTP request: wait for more bytes
    session.buffer = Buffer.alloc(0);

    let out = { status: 200, body: "OK" };
    try {
      out = await this.handle(req, session);
    } catch (e) {
      logger.err("HTTP", `Handler error: ${e.message}`);
      // 500 (not 200): the scanner keeps the records and retries, so nothing is lost.
      out = { status: 500, body: "ERROR" };
    }
    if (session.socket.writable) session.socket.write(this.reply(out.status, out.body));
    // end() gracefully flushes the reply; devices are sensitive to destroy()
    session.socket.end();
  }

  async handle(req, session) {
    const { query, body } = req;
    const sn = query.SN || query.sn || session.sn || "";
    if (sn) session.sn = sn;
    const remote = session.remote || "";

    // ── RAW dump: everything the machine sent, byte-for-byte ──
    if (this.showRaw) {
      logger.log("RAW", `⟵ device ${remote}`);
      logger.log("RAW", `     REQUEST: ${req.method} ${req.path}`);
      const qp = Object.entries(query)
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      logger.log("RAW", `     QUERY  : ${qp}`);
      if (body.length) {
        logger.log("RAW", `     BODY (${body.length} bytes, latin1)`);
        for (const line of body.split("\n")) {
          if (line.trim())
            logger.log("RAW", `       │ ${line.replace(/\t/g, " ⇥ ")}`);
        }
        logger.log(
          "RAW",
          `     HEX    : ${Buffer.from(body, "latin1").toString("hex").slice(0, 160)}${body.length > 80 ? "…" : ""}`,
        );
      } else {
        logger.log("RAW", `     BODY   : (empty)`);
      }
    }

    return this.push.core.handleAdms({
      method: req.method,
      path: req.path,
      query,
      body,
      remoteIp: normalizeIp(session.socket.remoteAddress),
      fallbackSn: session.sn,
    });
  }
}

module.exports = { PushServer, HttpAdmsHandler };
