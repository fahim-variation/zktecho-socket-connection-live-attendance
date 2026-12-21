# Setup & Testing Guide — ZKTeco F18 Real-time WebSocket Bridge

## What you have

```
[ F18 scanner 192.168.50.33 ] ──push──► [ Your PC bridge ] ──ws──► [ Office view / API ]
              port 4370                   port 8080                 └──► HR API (optional)
```

One bridge process does four jobs:

- Receives fingerprint scans pushed by the F18 on TCP port 4370.
- Serves the Office live view page on `http://<pc-ip>:8080/`.
- Sends scan events to WebSocket clients on `ws://<pc-ip>:8080`.
- Forwards each scan to the HR API (see `config.js → hrApi`).

---

## STEP 1 — Find your PC's LAN IP

```bash
hostname -I
```

Take the address that starts with `192.168.50.` — e.g. `192.168.50.77`.
If nothing starts with `192.168.50.`, your PC is on a different network than the
scanner — connect your PC to the same router/LAN first.

## STEP 2 — Edit `config.js`

```js
deviceIp: '192.168.50.33',                              // the SCANNER
allowedDeviceIps: ['192.168.50.33', '<YOUR-PC-IP>', '127.0.0.1'],
bindIp: '<YOUR-PC-IP>',                                 // must be an IP THIS PC owns
pushPort: 4370,
wsPort: 8080,
hrApi: { enabled: true, url: 'https://hr.variationbd.com/api/attendnance', timeoutMs: 10000 },
```

> ⚠️ `bindIp` can never be the scanner's IP (`.33`). Use your PC's IP or `0.0.0.0`.
> ⚠️ `allowedDeviceIps` must contain `192.168.50.33`, or the scanner is rejected.
> ⚠️ Set `hrApi.enabled: false` if you do not want to forward scans to the HR API.

## STEP 3 — Open the firewall ports

```bash
sudo ufw allow 4370/tcp     # scanner → bridge (push)
sudo ufw allow 8080/tcp     # Office view + WebSocket clients
sudo ufw status numbered
```

## STEP 4 — Configure the scanner

On the F18 menu (or web UI at **http://192.168.50.33**, default login
usually admin/123456 or admin/admin):

```
Menu → COMM → Cloud Server (ADMS)
   Server Address : <YOUR-PC-IP from step 1>   e.g. 192.168.50.77
   Server Port    : 4370
   Enable         : ✔
```

> ⚠️ The Server Address is your PC's IP — NOT 192.168.50.33 (that is the scanner).

## STEP 5 — Start the bridge

```bash
cd ~/Github/websoc
npm install      # first time only
npm start
```

Healthy startup looks like:

```
[WS]     ✅ WebSocket server listening on ws://0.0.0.0:8080
[PUSH]   ✅ Listening on <bindIp>:4370 (waiting for F18 to connect)
[UI]     ✅ Office view ready → http://localhost:8080/
[BRIDGE] Scanner (F18) expected at: 192.168.50.33  → push server bound to <bindIp>:4370
[BRIDGE] API clients should connect to: ws://<this-pc-ip>:8080
```

If you ever see `EADDRINUSE / port already in use`:

```bash
sudo lsof -t -i :4370 -i :8080 | xargs -r kill     # free both ports, then npm start again
```

## STEP 6 — Open the Office view

Open this in a browser:

```
http://<YOUR-PC-IP>:8080/          (or http://localhost:8080/)
```

The page connects to the WebSocket of the same host on port 8080 by itself.
To point it at another bridge, add `?ws=ws://<host>:<port>` to the URL.

What the page shows:

- **Office floor plan** — seats, people, door. Hover a seat to see the last
  check-in and last check-out time. These times stay on the seat for 12 hours,
  then reset.
- **Activity log** — newest scan at the top: `[Time] : Employee Name : Checkedin ✅` / `Checkout ↘️`.
- **Scanner card** — status, device serial number, scans today, connection
  history, and the last scans from the device.
- **Editor** — click Edit to add or change seats and computers, assign
  employees, edit colors, then Save.

Health check: `GET http://localhost:8080/health` returns `{"ok":true,"uptime":...}`.

## STEP 7 — Confirm the scanner connected

Within ~1 minute the terminal shows:

```
[PUSH]   Device connected from 192.168.50.33:xxxxx
[PUSH]   ✅ Device REGISTERED  SN=CJT33227610247  IP=192.168.50.33:xxxxx
[BRIDGE] 🔌 Scanner connected (first contact) — SN=CJT33227610247
```

The Scanner card on the page also turns online and shows the SN.
👋 **Leave it running** — it keeps listening forever.

## STEP 8 — Scan your fingerprint

Press your finger on the scanner. The event is pushed to your PC at once:

```
[BRIDGE] 📦 employeeID=5   checkinTime=2026-10-12 01:55:00
[SCAN]   📦 ... (all columns of the scan)
[API]    ✅ → HR 5 @ 2026-10-12 01:55:00  resp=...
```

- `employeeID` = the user number on the device.
- `checkinTime` = the clock time from the device.
- The scan also appears in the Activity log and on the matching seat (assign the
  same employee ID to a seat in the page editor).
- If the HR API fails, the terminal shows `[API] ❌ FAILED for <id>` — the bridge
  does not retry it.

## STEP 9 (later) — API & database

A WebSocket client connects to `ws://<pc-ip>:8080` and receives each scan as JSON:

```json
{ "type": "attendance", "data": [{ "userId": "5", "timestamp": "...", "statusLabel": "check-in", "serialNumber": "CJT33227610247", ... }] }
{ "type": "device", "data": { "event": "connected", "serialNumber": "CJT33227610247" } }
```

---

# Testing without the scanner

**Terminal 1:** `npm start`
**Terminal 2:** `npm test` (simulated scanner pushes 3 punches)
**Terminal 3 (optional):** `node tests/ws-client.js` (shows the JSON clients receive)

Then open `http://localhost:8080/` to see the scans in the Office view.
The page also has a test scan button inside the editor.

Expected in Terminal 1:

```
[BRIDGE] 🔌 Scanner connected (first contact) — SN=...
[BRIDGE] 📦 employeeID=1   checkinTime=...
[BRIDGE] 📦 employeeID=2   checkinTime=...
[BRIDGE] 📦 employeeID=1   checkinTime=...
```

---

# Troubleshooting

| Symptom | Meaning | Fix |
|---|---|---|
| Nothing connects | device cannot reach the PC | check the PC IP is on the same subnet, port 4370 allowed (`sudo ufw allow 4370/tcp`) |
| `Rejected connection from 192.168.50.33` | whitelist mismatch | add `192.168.50.33` to `config.js → allowedDeviceIps` |
| `Cannot bind to <ip>` | `bindIp` is not an IP this PC owns | run `hostname -I`, use one of those IPs or `0.0.0.0` |
| Connects, then nothing on scan | no PUSH-time option sync or firmware variant | check `logs/device-raw-*.log`; some firmware needs extra commands |
| `EADDRINUSE` | old process still running | `sudo lsof -t -i :4370 -i :8080 \| xargs -r kill` |
| Page opens, but Scanner card says offline | page is open, device is not connected | check Step 7 logs and the `?ws=` address |
| `[API] ❌ FAILED for ...` | HR API not reachable or returned an error | check the network, or set `hrApi.enabled: false` |
| `Unknown cmd` warnings | firmware-specific packet | harmless unless scans are missing — check `logs/device-raw-*.log` |
