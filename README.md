# Vital

**Self-hosted health tracker: intermittent fasting, nutrition and sleep in one app.**

Vital is a single-user, self-hosted PWA that does what no mainstream app does — it
combines an intermittent-fasting timer, a full food diary backed by OpenFoodFacts, and
sleep analysis imported from Sleep as Android. Your data stays on your own server.

<p align="center"><img src="docs/screenshot.png" alt="Vital dashboard" width="360"></p>

---

## Why

Fasting apps sell you a timer (Zero, Fastic, BodyFast), nutrition trackers sell you a
food database, and sleep apps sell you a hypnogram. Vital was built around one
constraint: **the three belong together**. What you ate during your eating window
decides whether the fast produced a deficit; how you slept decides whether you can
sustain it.

Everything runs on a single small server, behind a private network. No account, no
subscription, no telemetry.

## Features

### Fasting
- Live timer with progress ring, target and remaining time — or a countdown when the
  start is scheduled
- Standard protocols (14:10, 16:8, 18:6, 20:4, 24:0) **plus custom targets** (4–48 h)
- **Phase timeline** — digestion → post-absorptive → lipolysis → ketosis → prolonged fast
- **Eating window** derived from the protocol, with weekday rollover
- **Adjustable start time** — backdate a forgotten start or schedule one ahead (±7 days),
  on a new session or on the running one
- Streaks (current and best), longest fast, 7-day average, total sessions
- Editing and deletion of past sessions
- Web Push alerts at the halfway point and at target

### Nutrition
- FoodYou-style day view: breakfast / lunch / dinner / snacks, each with its own subtotal
- **Search by name on OpenFoodFacts** (20 results, brand and quantity shown)
- Barcode scanning — native `BarcodeDetector` where available, embedded **ZXing** decoder
  everywhere else (Firefox has no native barcode API)
- One-call logging by barcode, macro breakdown, per-day navigation
- Weight tracking with sparkline and delta since first measurement

### Sleep
- Night detail: **hypnogram reconstructed from phase events**, deep/light/REM/awake split,
  heart rate (min/avg/max), SpO₂, cycles, rating, snoring and noise, tags and comments
- Import of the full Sleep as Android archive (`sleep-export.zip` / CSV) — idempotent,
  re-importing never duplicates a night
- Live webhook ingestion of every event Sleep as Android emits
- Connection card with live status, one-tap copy, self-test and import

## Architecture

```
                    ┌──────────────────────────┐
  browser / PWA ───▶│  Caddy (public edge)     │
  Android (TWA)     │  TLS · LAN-only guard    │
                    └────────────┬─────────────┘
                                 │ reverse_proxy
                    ┌────────────▼─────────────┐
                    │  FastAPI + Pydantic      │
                    │  uvicorn · SQLite         │
                    │  VAPID push · scheduler   │
                    └────────────┬─────────────┘
                                 │
              ┌──────────────────┼──────────────────┐
              │                  │                  │
        Sleep as Android   OpenFoodFacts      Web Push
        (webhook + zip)    (barcode + search) (service worker)
```

- **Backend** — FastAPI, Pydantic v2, SQLite (WAL), no ORM
- **Frontend** — vanilla JS, no framework, no build step; service worker for offline shell
- **Push** — `pywebpush` + VAPID keys generated on first run and persisted
- **Deployment** — Docker Compose, single container, SQLite volume

## Quick start

```bash
git clone https://github.com/paulschk/vital.git
cd vital
docker compose up -d --build
```

The app listens on port 8000 inside the container. `compose.yaml` publishes it on
`8097:8000` — restrict that binding to your LAN address in production.

```bash
# health check
curl http://localhost:8097/api/health
```

### Environment

| Variable       | Default            | Purpose                          |
|----------------|--------------------|----------------------------------|
| `VITAL_DB`     | `/data/vital.db`   | SQLite database path             |
| `TZ`           | `Europe/Paris`     | Timezone for local-day bucketing |
| `VITAL_BIND`   | `127.0.0.1`        | Host address the port binds to   |

Push keys are generated automatically on the first call to `/api/push/key` and stored in
the `settings` table — no configuration needed.

## Sleep as Android

Two ingestion paths, because the app offers two very different mechanisms.

**1. Webhook (live, events only).**
Sleep as Android → *Settings → Services → Automation → Webhooks*, POST to
`https://your-host/api/sleep/webhook`. The payload is
`{"event": "...", "value1": "...", "value2": "...", "value3": "..."}` — events, never a
full night. Everything received is stored verbatim.

**2. Archive (full nights, hypnogram included).**
Sleep as Android → *Backup → Export* produces a zip containing `sleep-export.csv`, whose
`Event` fields carry the sleep-stage markers. Import it from the UI or:

```bash
curl -X POST https://your-host/api/sleep/import/zip \
     -H 'Content-Type: application/zip' --data-binary @sleep-export.zip
```

Re-importing is idempotent: nights are upserted, events are de-duplicated.

> **SleepCloud API** exists and returns richer data (activimetry, SpO₂ series, labels),
> but access requires an OAuth client whitelisted by the editor — it is not a self-serve
> option.

## API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | Liveness and DB path |
| GET | `/api/fasting` | Current session, history, protocol |
| GET | `/api/fasting/stats` | Streaks, record, averages |
| POST | `/api/fasting/start` | Start (optional `started_at`, `protocol_hours`) |
| POST | `/api/fasting/stop` | Stop the running session |
| POST | `/api/fasting/protocol` | Set target hours (4–48) |
| PATCH | `/api/fasting/{id}` | Edit a session |
| DELETE | `/api/fasting/{id}` | Delete a session |
| GET/POST | `/api/log` | Food diary for a day / add an entry |
| DELETE | `/api/log/{id}` | Remove an entry |
| GET | `/api/foods/search?q=` | OpenFoodFacts text search |
| GET | `/api/foods/barcode/{code}` | Product lookup (cached locally) |
| GET/POST | `/api/weight` | Weight log |
| GET | `/api/sleep` | Recent nights |
| GET | `/api/sleep/night/{date}` | Full night: segments, sensors, events |
| GET | `/api/sleep/status` | Link state (live webhook, archive) |
| POST | `/api/sleep/webhook` | Sleep as Android event ingestion |
| POST | `/api/sleep/import/zip` | Archive import |
| POST | `/api/sleep/import/csv` | Flat CSV import |
| GET | `/api/export/all.json` | Full database export |
| GET | `/api/push/key` | VAPID public key |
| POST | `/api/push/subscribe` | Register a push subscription |
| POST | `/api/push/test` | Send a test notification |

Interactive docs at `/docs` (FastAPI default).

## Android app

Firefox on Android cannot install a PWA as a standalone app, so the repo ships the
tooling for a **Trusted Web Activity** (`apk/`): Bubblewrap builds an APK that runs the
real Chrome engine on the site — which keeps service workers and Web Push working, unlike
a WebView wrapper.

Build it on an **x86_64** host (Google ships the SDK tools only for x86_64):

```bash
cd apk
export KEYSTORE_PASS='…'
docker build -f Dockerfile.build -t vital-apk-builder .
docker run --name vitalb --volume "$PWD:/app" --workdir /app vital-apk-builder sleep infinity
docker exec -e KEYSTORE_PASS vitalb bash /app/build-inner.sh
```

The signing certificate's SHA-256 must be published at `/.well-known/assetlinks.json`
(served by `main.py`) or the TWA opens with a URL bar.

`apk/twa-manifest.json` and the `assetlinks` route carry the live package id and hostname
(`fr.poshaa.vital` / `vital.poshaa.fr`). They are the app's identity, not a secret — change
both together if you rebuild under your own identity.

## Releases

Pushing a `vX.Y.Z` tag builds, signs and publishes the APK:

```bash
git tag v1.2.0 && git push origin v1.2.0
```

`.github/workflows/release.yml` derives `versionCode` from the tag, compiles the TWA
under `android/`, signs it and attaches `Vital-<version>.apk` to the GitHub Release.

Signing needs three repository secrets (Settings → Secrets and variables → Actions):

| Secret              | Value                              |
|---------------------|------------------------------------|
| `KEYSTORE_BASE64`   | `base64 -w0 android.keystore`      |
| `KEYSTORE_PASSWORD` | the keystore password              |
| `KEYSTORE_ALIAS`    | `android`                          |

**The signing key must never change.** Android only accepts an update signed with the
same certificate, and `/.well-known/assetlinks.json` pins its SHA-256 — a new key means a
new app, not an update.

Without those secrets the workflow still compiles the APK but fails at the end on
purpose, rather than publishing something uninstallable.

The home screen calls `/api/update` and shows a banner when the latest release is newer
than the version served by the instance.

## Deployment notes

- **TLS is terminated by the edge**, one vhost per hostname; a missing block means a
  silent TLS failure, not a 404.
- The default posture is **LAN-only**: `@external not remote_ip 192.168.1.0/24 → 403`.
  A Tailscale exit node makes remote traffic arrive as LAN, so the same guard permits
  remote access without exposing the app publicly.
- `.well-known/assetlinks.json` must remain reachable from the LAN for the APK.

## Data model

`fasting_sessions`, `foods`, `food_log`, `weight_log`, `sleep_nights`, `sleep_events`,
`webhook_samples`, `push_subs`, `settings` — all in one SQLite file, exported whole via
`/api/export/all.json`.

## License

MIT — see [LICENSE](LICENSE).
