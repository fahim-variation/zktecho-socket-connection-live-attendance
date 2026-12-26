# ZKTeco F18 — Real-time WebSocket Bridge & Office Live View

Node.js service that receives real-time fingerprint scan events **pushed** from a
ZKTeco F18 (PUSH/ADMS protocol — supports both **legacy raw-TCP** and **HTTP-ADMS**
firmware), broadcasts them over **WebSocket**, shows them on a live **Office view**
page, and forwards each scan to the **HR API**.

```
[F18 scanner 192.168.50.33] ──push──► [this PC bridge] ──ws──► [Office view / API clients]
                port 4370               port 8080          └──► [HR API]
```

One bridge process does four jobs:

| Port | What runs there |
|---|---|
| TCP 4370 | Receives pushed scans from the F18 |
| HTTP 8080 | Serves the Office view page at `/` and `/health` |
| WS 8080 | Sends scan and device events to WebSocket clients |
| outbound | Sends each scan to the HR API (`config.js → hrApi`) |

Full step-by-step setup: see **[SETUP.md](SETUP.md)**.

---

## Quick start

```bash
npm install
npm start
```

Edit `config.js` first:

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

Open the firewall:

```bash
sudo ufw allow 4370/tcp     # scanner → bridge (push)
sudo ufw allow 8080/tcp     # Office view + WebSocket clients
```

On the F18: `Menu → COMM → Cloud Server (ADMS)`
→ Server Address = your PC's IP, Server Port = `4370`, Enable = on.

## Dashboard

Open `http://<YOUR-PC-IP>:8080/` (or `http://localhost:8080/`). It shows today's scans,
people and last scan, scans per hour, each scanner's status, delivery to the HR API,
and a searchable, exportable scan list. It updates live. History is kept in
`data/scans.jsonl`, so it survives a restart (set `dataFile: false` in `config.js` to keep it in memory only).

- **Password:** set `dashboardToken` in `config.js`. The dashboard then asks for it once. Scripts send it as `Authorization: Bearer <token>`.
- **Time zone:** `timezone` in `config.js` decides what "today" means. Scan times are always shown exactly as the scanner sent them.
- **HR delivery:** a failed send is retried after 30 s, 2 min and 10 min, then shown as *Failed* with a **Retry send** button. A retry after a timeout can reach HR twice if the first request actually got through.
- **Check:** `npm test` runs the automated tests.

Run on Cloudflare instead of a PC: see **[CLOUDFLARE.md](CLOUDFLARE.md)**.

## Office view

Open `http://<YOUR-PC-IP>:8080/office`.
The page connects to the WebSocket of the same host on port 8080 by itself.
When a dashboard password is set, open it once as `/office?token=<password>`; the browser remembers it.

The page shows:

- **Office floor plan** — seats, people, and the door. Employees walk in, sit,
  and walk out to the door. Hover a seat to see the last check-in and last
  check-out time. These times stay for 12 hours, then reset.
- **Activity log** — newest scan at the top:
  `[Time] : Employee Name : Checkedin ✅` / `Checkout ↘️`.
- **Scanner card** — status, device serial number, scans today, connection
  history, and the last scans from the device.
- **Editor** — click Edit to add or change seats and computers, assign
  employees, edit colors, and run a test scan. Click Save to keep the layout.

Health check: `GET http://localhost:8080/health` returns `{"ok":true,"uptime":...}`.

## Scanner connection log

Within ~10–60 s of enabling ADMS on the device:

```
[PUSH]   Device connected from 192.168.50.33:xxxxx
[PUSH]   ✅ Device <ip> speaks HTTP-ADMS push (newer firmware)   ← or "raw line PUSH protocol"
[HTTP]   ✅ Device REGISTERED  SN=<your-serial>  IP=192.168.50.33:xxxxx  ver=2.2.16
[BRIDGE] 🔌 Scanner connected (first contact) — SN=<your-serial>
```

The bridge stays running — leave it open. The Scanner card on the page also
turns online and shows the SN.

## Scan log and HR API

Every scan appears in the terminal and on the page:

```
[BRIDGE] 📦 employeeID=5   checkinTime=2026-10-12 01:55:00
[SCAN]   📦 ... (all columns of the scan)
[API]    ✅ → HR 5 @ 2026-10-12 01:55:00  resp=...
```

- `employeeID` = the user number on the device.
- `checkinTime` = the clock time from the device.
- Each new scan is sent to the HR API as
  `GET <hrApi.url>?finger_id=<employeeID>&in_out_time=<checkinTime>`.
- Re-sent device records are deduped and are not sent again.
- If the HR API fails, the terminal shows `[API] ❌ FAILED for <id>` — the bridge
  does not retry it. Set `hrApi.enabled: false` to turn forwarding off.

## WebSocket API (for your own backend)

Any WebSocket client that connects to `ws://<pc-ip>:8080` receives:

```json
{ "type": "attendance", "data": [{ "userId": "5", "timestamp": "...", "statusLabel": "check-in",
  "verifyModeLabel": "fingerprint", "serialNumber": "CJT33227610247", "deviceIp": "192.168.50.33" }] }
{ "type": "device", "data": { "event": "connected", "serialNumber": "CJT33227610247" } }
```

---

# Testing without the scanner

```bash
npm start                    # terminal 1
npm test                     # terminal 2 — simulated scanner pushes 3 punches
node tests/ws-client.js      # terminal 3 — shows the JSON API clients receive
```

Then open `http://localhost:8080/` to see the scans in the Office view.
Both push modes (raw line and HTTP-ADMS) are detected per connection.

---

# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Device "connected" but no `📦` lines | firewall drops the push packets | `sudo ufw allow 4370/tcp` |
| `EADDRINUSE` on start | old process on the port | `sudo lsof -t -i :4370 -i :8080 \| xargs -r kill` |
| `Cannot bind to <ip>` | `bindIp` is not an IP this PC owns | run `hostname -I`, use one of those or `0.0.0.0` |
| `Rejected connection from 192.168.50.33` | whitelist mismatch | add the device IP to `allowedDeviceIps` |
| Connects, then disconnects repeatedly | device firmware expects a reply format it did not get | check the log — both line and HTTP modes are handled |
| Page opens, but Scanner card says offline | page is open, device is not connected | check the connection log and the `?ws=` address |
| `[API] ❌ FAILED for ...` | HR API is not reachable or returned an error | check the network, or set `hrApi.enabled: false` |
| `Unknown cmd "GET"` warnings | device speaks HTTP-ADMS | not a problem — the bridge detects HTTP mode |

---

# Project structure

```
config.js                  # device IP, whitelist, bind IP, ports, HR API
src/index.js               # entry point, scan handling, HR forward, watchdog
src/push-server.js         # TCP listener, detects raw-line or HTTP-ADMS device
src/protocol.js            # packet and record parsing (ATTLOG, options)
src/device-log.js          # dedupes re-sent device records
src/scan-detail.js         # full scan detail for the terminal and logs
src/ws-hub.js              # WebSocket broadcaster + HTTP server on port 8080
src/dashboard.js           # serves the Office view page and /health
src/OfficeView.html        # Office live view page (floor plan, log, scanner card)
src/api-forwarder.js       # sends each scan to the HR API
src/logger.js              # console and daily file logs
tests/simulate-device.js   # fake device for testing
tests/ws-client.js         # demo WebSocket client
SETUP.md                   # full setup and testing guide
```
