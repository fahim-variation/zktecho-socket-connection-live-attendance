/**
 * Console + file logging helpers.
 *
 * Every call prints a coloured line to the terminal AND appends a plain-text
 * line to a daily file:
 *   logs/bridge-YYYY-MM-DD.log      → everything
 *   logs/attendance-YYYY-MM-DD.log  → only logger.data() lines (scan records)
 *   logs/device-raw-YYYY-MM-DD.log  → every byte the scanner sends (logger.raw)
 *
 * Controlled from config.js:  logToFile (default true), logDir (default ./logs),
 * logRawDevice (default true). Env BRIDGE_LOG_DIR overrides logDir (tests).
 * File errors never crash the bridge — they are reported once on the console.
 */
const fs = require('fs');
const path = require('path');

let config = {};
try {
  config = require('../config');
} catch (_) {
  /* config optional */
}

const ENABLED = config.logToFile !== false;
const RAW_ENABLED = ENABLED && config.logRawDevice !== false;
const LOG_DIR = path.resolve(
  __dirname,
  '..',
  process.env.BRIDGE_LOG_DIR || config.logDir || 'logs',
);

const colors = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

const pad = (n) => String(n).padStart(2, '0');

/** Local wall-clock time of THIS PC ("YYYY-MM-DD HH:MM:SS"), not UTC. */
function localTs(d = new Date()) {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function ts() {
  return localTs();
}

/** Local calendar day — daily log files roll over at local midnight. */
function today() {
  return localTs().slice(0, 10);
}

// ── File sinks (one append stream per prefix, rotated daily) ────────────────
const streams = new Map(); // prefix -> { day, stream }
let fileErrorReported = false;

function reportFileError(e) {
  if (fileErrorReported) return;
  fileErrorReported = true;
  console.log(
    `${colors.red}[LOGGER]${colors.reset} ❌ File logging disabled for this run: ${e.message} (dir: ${LOG_DIR})`,
  );
}

function getStream(prefix) {
  const day = today();
  const cur = streams.get(prefix);
  if (cur && cur.day === day) return cur.stream;
  if (cur) cur.stream.end();

  fs.mkdirSync(LOG_DIR, { recursive: true });
  const stream = fs.createWriteStream(path.join(LOG_DIR, `${prefix}-${day}.log`), {
    flags: 'a',
  });
  stream.on('error', reportFileError);
  streams.set(prefix, { day, stream });
  return stream;
}

function writeFile(prefix, line) {
  if (!ENABLED) return;
  try {
    getStream(prefix).write(line + '\n');
  } catch (e) {
    reportFileError(e);
  }
}

// ── Core ────────────────────────────────────────────────────────────────────
function emit(level, color, icon, scope, msg, { alsoAttendance = false } = {}) {
  const time = ts();
  const iconPart = icon ? `${icon} ` : '';
  console.log(
    `${colors.gray}[${time}]${colors.reset} ${color}[${scope}]${colors.reset} ${iconPart}${msg}`,
  );

  const plain = `[${time}] [${level}] [${scope}] ${msg}`;
  writeFile('bridge', plain);
  if (alsoAttendance) writeFile('attendance', plain);
}

function log(scope, msg) {
  emit('INFO', colors.cyan, '', scope, msg);
}

function ok(scope, msg) {
  emit('OK', colors.green, '✅', scope, msg);
}

function warn(scope, msg) {
  emit('WARN', colors.yellow, '⚠️ ', scope, msg);
}

function err(scope, msg) {
  emit('ERROR', colors.red, '❌', scope, msg);
}

function data(scope, msg) {
  emit('DATA', colors.magenta, '📦', scope, msg, { alsoAttendance: true });
}

/** Render bytes readably: tabs → ⇥, CR dropped, other control/non-ASCII → \\xNN. */
function printable(buf) {
  let out = '';
  for (const b of buf) {
    if (b === 0x0a) out += '\n';
    else if (b === 0x0d) continue;
    else if (b === 0x09) out += '⇥';
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += '\\x' + b.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Record EXACTLY what the machine sent (file only — never the console).
 * @param {string} title  one-line header, e.g. "192.168.50.33:51234 chunk#1"
 * @param {Buffer} buf    the raw bytes received
 */
function raw(title, buf) {
  if (!RAW_ENABLED) return;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'latin1');
  const body = printable(b)
    .split('\n')
    .map((l) => '    | ' + l)
    .join('\n');
  writeFile(
    'device-raw',
    `[${ts()}] ⟵ ${title} (${b.length} bytes)\n${body}\n    HEX: ${b.toString('hex')}\n`,
  );
}

function close() {
  for (const { stream } of streams.values()) stream.end();
  streams.clear();
}

module.exports = { log, ok, warn, err, data, raw, close, localTs };
