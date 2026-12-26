/**
 * Optional JSON-lines persistence for the local bridge, so the dashboard
 * history survives a restart. One line per scan, plus small patch lines when
 * an HR delivery status changes. Cloudflare uses Durable Object SQL instead.
 */
const fs = require("fs");
const path = require("path");
const logger = require("./logger");

function openPersist(file) {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let seed = [];
  try {
    seed = fs.readFileSync(abs, "utf8").split("\n").filter(Boolean);
  } catch (e) {
    if (e.code !== "ENOENT") logger.warn("DATA", `Could not read ${abs}: ${e.message}`);
  }
  const out = fs.createWriteStream(abs, { flags: "a" });
  out.on("error", (e) => logger.err("DATA", `Write to ${abs} failed: ${e.message}`));
  return {
    seed,
    file: abs,
    persist: { append: (line) => out.write(line + "\n") },
    close: () => out.end(),
  };
}

module.exports = { openPersist };
