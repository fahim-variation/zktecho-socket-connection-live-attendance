/**
 * Compatibility alias. The HR forwarder now lives in src/core/hr.js so the
 * Node bridge and the Cloudflare Worker share one implementation (including
 * the retry queue in src/core/bridge.js).
 */
const { HrForwarder, buildHrRequest } = require("./core/hr");

module.exports = { ApiForwarder: HrForwarder, buildHrRequest };
