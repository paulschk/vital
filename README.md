# Vital

**Health tracker that runs entirely on your phone — fasting, nutrition and sleep.**

Vital is a single-user health app with two faces: an **Android application that works
without any server**, and an optional self-hosted web version. It combines an
intermittent-fasting timer, a full food diary, and sleep analysis read straight from
Sleep as Android. No account, no cloud, no telemetry.

The Android build embeds its own interface and keeps every record in IndexedDB on the
device. Nothing is uploaded anywhere, and the app opens without a network connection.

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
- Follow-up alerts at the end of the fast — Web Push in the browser, exact
  on-device alarms in the APK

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
- **Direct read from Sleep as Android** in the Android app (content provider, no
export step)
- Live webhook ingestion of every event Sleep as Android emits (web version)
- Connection card with live status, one-tap copy, self-test and import

## Two ways to run it

### Android app — local, no server (default)

```
┌──────────────────────────────────────────────┐
│  APK — fr.poshaa.vital                       │
│  WebView  ← assets embarqués (index/app/css) │
│  IndexedDB ← toutes les données              │
│  Ponts natifs :                              │
│    • Sleep as Android (content provider)     │
│    • AlarmManager (fin de jeûne)             │
│    • FileProvider + installeur (OTA)         │
└──────────────────────────────────────────────┘
```

- Fully offline: no API, no account, no sync.
- Sleep nights are read directly from `content://com.urbandroid.sleep.history/records`,
  which requires the runtime permission `com.urbandroid.sleep.READ`.
- Fasting follow-up notifications are exact alarms scheduled on-device and restored
  after a reboot.
- Self-update: the app checks GitHub releases and hands the APK to the system installer.

### Web version — self-hosted (optional)

```
browser / PWA ──▶ Caddy (TLS, LAN-only guard) ──▶ FastAPI + SQLite
                                                    │
                                     OpenFoodFacts ─┘ (search, barcodes)
```

- **Backend** — FastAPI, Pydantic v2, SQLite, no ORM
- **Frontend** — the same vanilla JS assets as the APK; `local.js` is skipped, so the
  page talks to the API instead of IndexedDB
- **Push** — `pywebpush` + VAPID, for browser notifications
- **Deployment** — Docker Compose, single container, SQLite volume

Both modes share `app/static`. The single switch is the URL: `?local=1` (or the APK,
which loads its assets that way) enables the IndexedDB backend; without it the page uses
the HTTP API.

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

## Building the Android app

The wrapper lives in `android/` (Gradle + Java, no framework). The interface is copied
from `app/static` by the `syncAssets` task, so there is exactly one frontend to maintain.

```bash
cd android
./gradlew assembleRelease            # assets are synced automatically
```

Requirements: JDK 17 and Android SDK with `platforms;android-36`. The SDK tools are
x86_64-only, so build on an x86_64 host.

Sign, then install:

```bash
BT=$ANDROID_SDK_ROOT/build-tools/36.1.0
"$BT/zipalign" -f 4 app/build/outputs/apk/release/app-release-unsigned.apk /tmp/vital.apk
"$BT/apksigner" sign --ks release.keystore --ks-key-alias android \
  --ks-pass pass:"$KEYSTORE_PASS" --out Vital.apk /tmp/vital.apk
```

The signing key never changes: Android only accepts an update signed by the same
certificate, and in-place updates keep the app's data.

### Permissions

| Permission | Why |
|------------|-----|
| `com.urbandroid.sleep.READ` | Read nights from Sleep as Android. **Dangerous** — must be requested at runtime, declaring it in the manifest is not enough. |
| `POST_NOTIFICATIONS` | End-of-fast alerts |
| `SCHEDULE_EXACT_ALARM` / `USE_EXACT_ALARM` | Fire the alert at the exact end time |
| `RECEIVE_BOOT_COMPLETED` | Re-arm alarms after a reboot |
| `REQUEST_INSTALL_PACKAGES` | Self-update |

If the Sleep permission is refused, the app says so in *Settings → Sleep as Android*
and offers a button to grant it — it never silently reports "no nights".

### Self-update (OTA)

The app reads `api.github.com/repos/<owner>/vital/releases/latest`, compares the tag to
its own version, and shows a banner. Downloading hands the APK to the system installer
(silent install is impossible outside Play).

For that to work, a release must exist and be signed with the same key. See
[Releases](#releases). Until the signing secrets are configured, no release is published
and the banner correctly stays hidden.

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
