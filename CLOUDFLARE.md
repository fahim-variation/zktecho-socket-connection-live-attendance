# Running the bridge on Cloudflare

The same code runs two ways:

| | On your PC | On Cloudflare |
|---|---|---|
| Start | `npm start` | `npm run deploy` |
| Scanner talks to | PC address, port 4370 | your domain, port 80 |
| History kept in | `data/scans.jsonl` | the Worker's built-in database |
| Logs | `logs/` folder | Cloudflare dashboard → Workers → Logs |
| Dashboard | `http://<pc>:8080/` | `https://<your domain>/` |

## One-time setup

1. `npm install`
2. `npx wrangler login`
3. Edit `wrangler.jsonc` → `vars`: `TIMEZONE`, `ALLOWED_SERIALS` (your scanner serial numbers, comma separated), `HR_API_URL`, `HR_ENABLED`.
4. Set the dashboard password (it is stored as a secret, never in the file):
   `npx wrangler secret put DASHBOARD_TOKEN`
5. `npm run deploy`

## The domain

Cloudflare accepts plain HTTP from the scanner only on port 80 or 8080, never on 4370.
Use a name on your own Cloudflare domain, for example `attendance.example.com`:

1. Dashboard → Workers & Pages → `zkteco-attendance-bridge` → Settings → Domains & Routes → add the custom domain.
2. **Exempt `/iclock/*` from "Always Use HTTPS"** (SSL/TLS → Edge Certificates, or a Configuration Rule for the path). The scanner cannot follow a redirect to HTTPS and would stop sending scans.
3. A `workers.dev` address may redirect plain HTTP too, so use your own domain for the scanner. Browsers can use either.

## Scanner settings

Communication → Cloud server (ADMS): server address = your domain, port = `80`, domain-name mode on, proxy off.
Within about 30 seconds the scanner shows up on the dashboard.

Because Cloudflare hides the scanner's own IP, the bridge identifies it by serial number. Set `ALLOWED_SERIALS` so strangers cannot post scans.

## Local test of the Cloudflare build

`npm run dev:cf` starts it on http://localhost:8787. Put `DASHBOARD_TOKEN=...` in a `.dev.vars` file (see `.dev.vars.example`) to test the password.
`npm run test:worker` checks a running copy (set `BASE=https://your.domain` and `DASH_TOKEN` to check a deployed one).

## Good to know

- One Durable Object holds all state, so there is a single writer and no duplicate scans. Scans are kept until you remove them; export CSV from the dashboard for your own records.
- The offline check runs on a timer inside the Worker (`OFFLINE_AFTER_SEC`, default 300).
- Failed HR deliveries are retried (`HR_RETRY_DELAYS_SEC`, default `30,120,600`) and can be retried from the dashboard.
- The Office view is served at `/office`; open it once with `?token=<password>`.
