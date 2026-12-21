/**
 * Web view host — serves the Office live view (src/OfficeView.html) from the
 * bridge itself, so one port gives you the WS API and the page.
 *
 * GET http://localhost:8080/                 → src/OfficeView.html (live floor plan + scanner info)
 * GET http://localhost:8080/OfficeView.html  → same page
 * GET http://localhost:8080/health           → {"ok":true,...}
 * WS  ws://host:8080                         → realtime device + attendance events
 *
 * The page itself shows everything the old monitor page showed:
 * device status + serial number, connection history, raw scan list, and the
 * activity log in the Office view format.
 */
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const VIEW_FILE = path.join(__dirname, 'OfficeView.html');

class Dashboard {
  /**
   * Attaches the Office live view to the existing WsHub's HTTP server so that
   * both the page and the WS API share port wsPort.
   * @param {WsHub} wsHub an already-started WsHub whose backing server is exposed
   */
  constructor(wsHub) {
    this.wsHub = wsHub;
    const httpSrv = wsHub.httpServer;
    if (!httpSrv) {
      logger.warn('UI', 'No HTTP server attached — office view disabled');
      return;
    }
    // Replace the WS hub's default handler entirely — two listeners on the
    // same 'request' event both writing headers would crash (ERR_HTTP_HEADERS_SENT).
    httpSrv.removeAllListeners('request');
    httpSrv.on('request', (req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/' || urlPath === '/index.html' || urlPath === '/OfficeView.html') {
        try {
          const html = fs.readFileSync(VIEW_FILE, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
        } catch (e) {
          logger.err('UI', `Could not read ${VIEW_FILE}: ${e.message}`);
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Office view file not found: ' + VIEW_FILE);
        }
      } else if (urlPath === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, uptime: Math.round(process.uptime()) }));
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    logger.ok('UI', `Office view ready → http://localhost:${wsHub.port}/`);
  }
}

module.exports = { Dashboard };
