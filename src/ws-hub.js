/**
 * Node HTTP + WebSocket host for the bridge.
 *
 * One server on wsPort serves:
 *   GET  /                 live operations dashboard      (public/index.html)
 *   GET  /office           Office floor-plan live view    (src/OfficeView.html)
 *   GET  /api/*, /health   dashboard REST API             (src/core/api.js)
 *   WS   /  or /ws         realtime events (snapshot first, then live)
 *
 * All behaviour comes from BridgeCore; this class is only the Node transport.
 */
const fs = require("fs");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");
const logger = require("./logger");
const { routeApi, tokenFrom, isAuthorised } = require("./core/api");
const { patchOffice } = require("./core/office-patch");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const OFFICE_FILE = path.join(__dirname, "OfficeView.html");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

class WsHub {
  /**
   * @param {number} port
   * @param {{token?: string}} [opts]
   */
  constructor(port, opts = {}) {
    this.port = port;
    this.token = opts.token || "";
    this.core = null;
    this.httpServer = null;
    this.wss = null;
    this.connectedClients = 0;
  }

  /** @param {import('./core/bridge').BridgeCore} core */
  attachCore(core) {
    this.core = core;
  }

  start() {
    this.httpServer = http.createServer((req, res) => {
      this.onRequest(req, res).catch((e) => {
        logger.err("UI", `Request failed: ${e.message}`);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("internal error");
      });
    });

    this.httpServer.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        logger.err("WS", `Port ${this.port} is already in use!`);
        logger.err("WS", `→ Fix: kill the old process:  sudo lsof -t -i :${this.port} | xargs kill`);
        process.exit(1);
      }
      logger.err("WS", `WebSocket error: ${e.message}`);
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      verifyClient: (info, done) => {
        const url = new URL(info.req.url, "http://x");
        const ok = isAuthorised(
          this.token,
          tokenFrom(info.req.headers.authorization, Object.fromEntries(url.searchParams)),
        );
        done(ok, 401, "Unauthorised");
      },
    });

    this.httpServer.listen(this.port, () => {
      logger.ok("WS", `Dashboard + WebSocket listening on http://0.0.0.0:${this.port}`);
    });

    this.wss.on("connection", async (socket, req) => {
      this.connectedClients++;
      logger.ok("WS", `Client connected (${req.socket.remoteAddress}) — ${this.connectedClients} client(s) online`);
      try {
        for (const msg of await this.core.replay()) socket.send(JSON.stringify(msg));
      } catch (e) {
        logger.err("WS", `Replay failed: ${e.message}`);
      }
      socket.on("close", () => {
        this.connectedClients--;
        logger.log("WS", `Client disconnected — ${this.connectedClients} client(s) online`);
      });
      socket.on("error", () => {});
    });
  }

  async onRequest(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const params = Object.fromEntries(url.searchParams);

    const api = await routeApi(
      this.core,
      { method: req.method, pathname: url.pathname, params, authorization: req.headers.authorization },
      { token: this.token },
    );
    if (api) {
      res.writeHead(api.status, api.headers);
      res.end(api.body);
      return;
    }

    if (url.pathname === "/office" || url.pathname === "/OfficeView.html") {
      return this.sendOffice(res);
    }
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      return res.end("forbidden");
    }
    return this.sendFile(res, file);
  }

  sendOffice(res) {
    fs.readFile(OFFICE_FILE, "utf8", (err, html) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Office view file not found: " + OFFICE_FILE);
      }
      res.writeHead(200, { "Content-Type": TYPES[".html"], "Cache-Control": "no-store" });
      res.end(patchOffice(html));
    });
  }

  sendFile(res, file) {
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("not found");
      }
      res.writeHead(200, {
        "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(data);
    });
  }

  stop() {
    if (this.wss) {
      this.wss.clients.forEach((c) => c.terminate());
      this.wss.close();
    }
    if (this.httpServer) this.httpServer.close();
  }

  broadcast(payload) {
    if (!this.wss) return;
    const msg = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === 1 /* OPEN */) client.send(msg);
    }
  }
}

module.exports = { WsHub };
