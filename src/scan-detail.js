/**
 * Human-readable "everything we know" block for one scan record.
 * Shows every column the machine sent plus what each code means, so the
 * terminal and logs/attendance-*.log contain the complete picture.
 */
const { localTs } = require("./logger");

const COLUMN_NAMES = [
  "userId (PIN)",
  "time",
  "status",
  "verify",
  "workcode",
  "reserved1",
  "reserved2",
];

function describeScan(rec) {
  const f = rec.fields || [];
  const info = rec.deviceInfo;
  const lines = [
    `SCAN  employeeID=${rec.userId}  checkinTime=${rec.device24h}`,
    `  status      : ${rec.status}  → ${rec.statusLabel}   (in/out state the machine was in when the finger was read)`,
    `  verify mode : ${rec.verifyMode}  → ${rec.verifyModeLabel}   (how the person was identified)`,
    `  workcode    : ${JSON.stringify(rec.workCode)}   reserved: ${JSON.stringify(rec.reserved)}`,
    `  device      : SN=${rec.serialNumber}  IP=${rec.deviceIp}  pushStamp=${rec.pushStamp || "-"}`,
  ];
  if (info) {
    lines.push(
      `  device info : firmware=${info.firmware}  users=${info.users}  fingerprints=${info.fingerprints}  storedLogs=${info.storedLogs}`,
    );
  }
  lines.push(
    `  columns     : ${f.map((v, i) => `[${i}]${COLUMN_NAMES[i] || "extra"}=${JSON.stringify(v)}`).join("  ")}`,
    `  raw line    : ${JSON.stringify(rec.raw)}`,
    `  received at : ${localTs(new Date(rec.receivedAt))} (this PC's local time)`,
  );
  return lines.join("\n");
}

module.exports = { describeScan };
