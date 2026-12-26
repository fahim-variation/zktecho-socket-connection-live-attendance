/** Central configuration for the ZKTeco F18 WebSocket bridge. */
module.exports = {
  // ── Device side ────────────────────────────────────────────────────────────
  // Your F18 scanner: IP 192.168.50.33. In PUSH mode the DEVICE connects to us,
  // so this IP is only used to (a) verify incoming connections and (b) help you
  // cross-check the device's own network settings.
  deviceIp: "192.168.50.30",

  // Only accept push connections from these IPs (empty array = accept any device).
  //   '192.168.50.33' → your real F18 scanner
  //   '192.168.50.25' → this PC's own IP (the local simulator connects via this
  //                     interface when the server is bound to bindIp)
  //   '127.0.0.1'     → REMOVE if you never test locally with 0.0.0.0 binding
  allowedDeviceIps: ["192.168.50.30", "192.168.50.25", "127.18.0.1"],

  // TCP port where the F18 device connects to push data (ZKTeco PUSH/ADMS default)
  // This is the SAME "Server Port / Communication Port" value you type into the
  // device's COMM → ADMS/Cloud Server settings.
  pushPort: 4370,

  // Local network interface the push server binds to.
  //   '192.168.50.25' → this PC's IP on the scanner's network (from `hostname -I`)
  //   '0.0.0.0'       → listen on ALL interfaces
  // NOTE: this must be an IP THIS PC owns — never the scanner's IP (.33).
  bindIp: "192.168.50.29",

  // ── API side ──────────────────────────────────────────────────────────────
  // WebSocket port where your API clients (and any dashboard) connect
  wsPort: 8080,

  // How long the DEVICE may stay silent before the bridge calls it
  // "disconnected" (HTTP-ADMS polls every ~3-10s, so normal operation never
  // trips this). Default 300s = 5 minutes.
  offlineAfterSec: 300,

  // Show the complete raw data the machine sends in the terminal
  // (request line, query params, body rows, hex). Turn OFF for clean output.
  showRawData: false,

  acceptUnregisteredDevices: true,

  prettyLog: true,

  // Write every log line to ./logs/bridge-YYYY-MM-DD.log (scan records also go
  // to ./logs/attendance-YYYY-MM-DD.log). Set false to log to console only.
  logToFile: true,
  logDir: "logs",

  // Also write EVERYTHING the scanner sends (full request, query, body, hex) to
  // ./logs/device-raw-YYYY-MM-DD.log — independent of showRawData above.
  logRawDevice: true,

  // The scanner sends a keepalive poll every ~30s. false = leave those out of
  // device-raw-*.log (scans, handshakes and everything else are still logged).
  logDevicePolls: false,

  // ── Dashboard & storage ─────────────────────────────────────────────────────
  // IANA time zone used for "today", the hourly chart and server-side times.
  // The scanner's own clock strings are always shown exactly as the machine sent them.
  timezone: "Asia/Dhaka",

  // Optional: hours east of UTC sent to the scanner in its handshake (6 = Dhaka).
  // null = send nothing, as before. Only needed when a scanner gets its clock set by the server.
  deviceTimeZone: null,

  // Optional: minutes added to every time the scanner reports. Use -120 if its clock runs 2 hours ahead.
  clockCorrectionMin: 0,

  // Optional dashboard password. "" = open to anyone on your network (as before).
  // When set, the dashboard asks for it once; REST and WebSocket clients send it as
  //   Authorization: Bearer <token>   or   ?token=<token>
  dashboardToken: "",

  // Only accept these scanner serial numbers ([] = accept any).
  allowedSerials: [],

  // Scan history is kept here so the dashboard survives a restart. false = memory only.
  dataFile: "data/scans.jsonl",

  // ── HR API integration ───────────────────────────────────────
  // Every accepted scan is forwarded as:
  //   GET {hrApi.url}?finger_id=<EmployeID>&in_out_time=<checkinTime>
  hrApi: {
    enabled: true,
    url: "https://hr.variationbd.com/api/attendnance",
    timeoutMs: 10000,
    // A failed delivery is retried after these many seconds, then marked failed
    // (the dashboard offers "Retry send"). Use [] to try exactly once.
    retryDelaysSec: [30, 120, 600],
  },
};
