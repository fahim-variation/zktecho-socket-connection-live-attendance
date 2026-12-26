/**
 * Node wrapper: the shared formatter, rendered in this PC's local time.
 */
const { localTs } = require("./logger");
const core = require("./core/scan-detail");

function describeScan(rec) {
  return core.describeScan(rec, (d) => `${localTs(d)} (this PC's local time)`);
}

module.exports = { describeScan };
