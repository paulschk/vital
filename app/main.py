"""Vital — backend (FastAPI + SQLite).

Trois domaines : sommeil (via webhook Sleep as Android), jeûne intermittent, alimentation.
Aucune dépendance externe hors OpenFoodFacts, appelée seulement à la demande.
"""
from __future__ import annotations

import asyncio
import base64
import csv
import io
import json
import os
import re
import threading
import zipfile
import sqlite3
import urllib.parse
import urllib.error
import urllib.request
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

DB_PATH = Path(os.environ.get("VITAL_DB", "/data/vital.db"))
STATIC_DIR = Path(__file__).parent / "static"
OFF_URL = "https://world.openfoodfacts.org/api/v2/product/{code}.json"

# Version servie par cette instance ; doit suivre le dernier tag publié.
APP_VERSION = "1.1.0"
GITHUB_REPO = "paulschk/vital"
OFF_TIMEOUT = 8

app = FastAPI(title="Vital", docs_url="/api/docs", openapi_url="/api/openapi.json")


# ─────────────────────────────── stockage ───────────────────────────────
@contextmanager
def db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    with db() as c:
        c.executescript(
            """
            CREATE TABLE IF NOT EXISTS sleep_nights (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                night_date TEXT UNIQUE,
                started_at TEXT, ended_at TEXT,
                duration_min INTEGER,
                deep_min INTEGER, light_min INTEGER, rem_min INTEGER, awake_min INTEGER,
                efficiency REAL, hr_avg REAL, comment TEXT,
                raw_json TEXT, received_at TEXT
            );
            CREATE TABLE IF NOT EXISTS fasting_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                started_at TEXT NOT NULL, ended_at TEXT,
                protocol_hours REAL NOT NULL DEFAULT 16,
                note TEXT
            );
            CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
            CREATE TABLE IF NOT EXISTS foods (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL, brand TEXT, barcode TEXT,
                kcal REAL, protein REAL, carbs REAL, fat REAL, fiber REAL, sugar REAL, salt REAL,
                source TEXT DEFAULT 'local', created_at TEXT
            );
            CREATE TABLE IF NOT EXISTS food_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                day TEXT NOT NULL, ts TEXT NOT NULL,
                label TEXT NOT NULL, food_id INTEGER,
                grams REAL NOT NULL DEFAULT 100,
                kcal REAL, protein REAL, carbs REAL, fat REAL, fiber REAL
            );
            CREATE INDEX IF NOT EXISTS idx_log_day ON food_log(day);
            CREATE TABLE IF NOT EXISTS webhook_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                received_at TEXT, payload TEXT
            );
            CREATE TABLE IF NOT EXISTS sleep_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                received_at TEXT NOT NULL,
                event TEXT,
                value1 TEXT, value2 TEXT, value3 TEXT,
                raw_json TEXT
            );
            CREATE TABLE IF NOT EXISTS push_subs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT, created_at TEXT
            );
            CREATE TABLE IF NOT EXISTS meals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                items TEXT NOT NULL,
                created_at TEXT
            );

            CREATE TABLE IF NOT EXISTS weight_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                day TEXT NOT NULL UNIQUE,
                kg REAL NOT NULL,
                note TEXT,
                created_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_events_ts ON sleep_events(received_at);
            """
        )
        # migration : repas sur le journal alimentaire
        cols = {r[1] for r in c.execute("PRAGMA table_info(food_log)")}
        if "meal" not in cols:
            c.execute("ALTER TABLE food_log ADD COLUMN meal TEXT")

        if not c.execute("SELECT 1 FROM settings WHERE k='fasting_protocol'").fetchone():
            c.execute("INSERT INTO settings(k,v) VALUES('fasting_protocol','16')")


@app.on_event("startup")
def _startup() -> None:
    init_db()
    try:
        _seed_common_foods()
    except Exception:
        pass


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().replace(microsecond=0).isoformat()


# ─────────────────────────────── sommeil ───────────────────────────────
NUM = re.compile(r"[^0-9.\-]")


def _num(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    m = NUM.sub("", str(value))
    try:
        return float(m) if m not in ("", "-", ".") else None
    except ValueError:
        return None


def _first(payload: dict, *keys: str) -> Any:
    """Première clé présente, insensible à la casse (Sleep as Android varie)."""
    lowered = {k.lower(): v for k, v in payload.items()}
    for key in keys:
        if key.lower() in lowered:
            return lowered[key.lower()]
    return None


def _str(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)[:2000]
    return str(value)[:2000]


def parse_sleep(payload: dict) -> dict:
    """Extrait ce qu'on peut d'un événement Sleep as Android, sans supposer son schéma.

    Les clés varient selon la version et le type d'événement ; tout ce qui n'est pas
    reconnu est conservé dans raw_json, et un échantillon est gardé pour affiner.
    """
    duration = _num(_first(payload, "duration", "sleepDuration", "durationMinutes"))
    if duration and duration > 1440:  # millisecondes
        duration = duration / 60000

    deep = _num(_first(payload, "deepSleep", "deep", "deepMinutes"))
    light = _num(_first(payload, "lightSleep", "light"))
    rem = _num(_first(payload, "remSleep", "rem"))
    awake = _num(_first(payload, "awake", "awakeMinutes"))

    start = _first(payload, "startDate", "start", "from", "sleepStart")
    end = _first(payload, "endDate", "end", "to", "sleepEnd", "timestamp")

    night = _first(payload, "nightDate", "date", "label")
    if isinstance(night, str) and re.match(r"^\d{4}-\d{2}-\d{2}", night):
        night_date = night[:10]
    else:
        # la nuit porte la date du réveil
        night_date = date.today().isoformat()

    efficiency = _num(_first(payload, "efficiency", "sleepEfficiency"))
    if efficiency is None and duration and awake:
        efficiency = round(100 * duration / (duration + awake), 1)

    return {
        "night_date": night_date,
        "started_at": str(start) if start is not None else None,
        "ended_at": str(end) if end is not None else None,
        "duration_min": int(duration) if duration else None,
        "deep_min": int(deep) if deep else None,
        "light_min": int(light) if light else None,
        "rem_min": int(rem) if rem else None,
        "awake_min": int(awake) if awake else None,
        "efficiency": efficiency,
        "hr_avg": _num(_first(payload, "heartRateAvg", "hrAvg", "pulse")),
        "comment": str(_first(payload, "comment", "note") or "")[:500] or None,
    }


@app.post("/api/sleep/webhook")
async def sleep_webhook(request: Request) -> JSONResponse:
    """Cible des « Custom Webhooks » de Sleep as Android.

    Tolérant par construction : on stocke toujours le payload brut, puis on
    tente une extraction. Ainsi aucun événement n'est perdu si le format change.
    """
    raw = await request.body()
    try:
        payload = json.loads(raw)
    except Exception:
        # certains clients envoient du formulaire plutôt que du JSON
        try:
            from urllib.parse import parse_qsl
            txt = (raw or b"").decode("utf-8", "replace")
            pairs = dict(parse_qsl(txt, keep_blank_values=True))
            payload = pairs if pairs else {"_raw_text": txt}
        except Exception:
            payload = {"_raw_text": (raw or b"").decode("utf-8", "replace")}
    if not isinstance(payload, dict):
        payload = {"_payload": payload}

    with db() as c:
        c.execute(
            "INSERT INTO webhook_samples(received_at, payload) VALUES (?,?)",
            (now_iso(), json.dumps(payload, ensure_ascii=False)),
        )
        # ne garder que les 40 derniers échantillons
        c.execute(
            "DELETE FROM webhook_samples WHERE id NOT IN "
            "(SELECT id FROM webhook_samples ORDER BY id DESC LIMIT 40)"
        )

        # tout événement est conservé tel quel — c'est la matière première
        ev = payload.get("event") or payload.get("Event") or payload.get("_raw_text")
        c.execute(
            "INSERT INTO sleep_events(received_at, event, value1, value2, value3, raw_json)"
            " VALUES (?,?,?,?,?,?)",
            (now_iso(), str(ev) if ev else None,
             _str(payload.get("value1")), _str(payload.get("value2")),
             _str(payload.get("value3")),
             json.dumps(payload, ensure_ascii=False)),
        )

        row = parse_sleep(payload)
        if row["duration_min"] is None:
            # événement sans données de nuit : conservé comme événement, pas comme nuit
            return JSONResponse({"ok": True, "stored": False, "kind": "event", "event": ev})

        c.execute(
            """
            INSERT INTO sleep_nights
              (night_date, started_at, ended_at, duration_min, deep_min, light_min,
               rem_min, awake_min, efficiency, hr_avg, comment, raw_json, received_at)
            VALUES (:night_date,:started_at,:ended_at,:duration_min,:deep_min,:light_min,
                    :rem_min,:awake_min,:efficiency,:hr_avg,:comment,:raw,:received)
            ON CONFLICT(night_date) DO UPDATE SET
              duration_min=excluded.duration_min, deep_min=excluded.deep_min,
              light_min=excluded.light_min, rem_min=excluded.rem_min,
              awake_min=excluded.awake_min, efficiency=excluded.efficiency,
              hr_avg=excluded.hr_avg, comment=excluded.comment,
              raw_json=excluded.raw_json, received_at=excluded.received_at
            """,
            {**row, "raw": json.dumps(payload, ensure_ascii=False), "received": now_iso()},
        )
    return JSONResponse({"ok": True, "stored": True, "night": row["night_date"]})


@app.get("/api/sleep")
def sleep_list(limit: int = 30) -> list[dict]:
    with db() as c:
        rows = c.execute(
            """SELECT night_date, started_at, ended_at, duration_min, deep_min, light_min,
                      rem_min, awake_min, efficiency, hr_avg, comment
               FROM sleep_nights ORDER BY night_date DESC LIMIT ?""",
            (max(1, min(limit, 365)),),
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/sleep/stats")
def sleep_stats(days: int = 14) -> dict:
    since = (date.today() - timedelta(days=days)).isoformat()
    with db() as c:
        rows = c.execute(
            """SELECT duration_min, efficiency, deep_min, rem_min, night_date
               FROM sleep_nights WHERE night_date >= ? ORDER BY night_date""",
            (since,),
        ).fetchall()
    if not rows:
        return {"nights": 0, "avg_duration": None, "avg_efficiency": None,
                "avg_deep": None, "avg_rem": None, "series": []}
    n = len(rows)
    return {
        "nights": n,
        "avg_duration": round(sum(r["duration_min"] or 0 for r in rows) / n),
        "avg_efficiency": round(
            sum(r["efficiency"] for r in rows if r["efficiency"] is not None)
            / max(1, sum(1 for r in rows if r["efficiency"] is not None)), 1),
        "avg_deep": round(sum(r["deep_min"] or 0 for r in rows) / n) or None,
        "avg_rem": round(sum(r["rem_min"] or 0 for r in rows) / n) or None,
        "series": [dict(r) for r in rows],
    }


@app.get("/api/sleep/samples")
def sleep_samples() -> list[dict]:
    """Les payloads bruts reçus — pour ajuster le parseur sur du réel."""
    with db() as c:
        rows = c.execute(
            "SELECT received_at, payload FROM webhook_samples ORDER BY id DESC LIMIT 5"
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/sleep/events")
def sleep_events(limit: int = 50) -> list[dict]:
    """Tous les événements envoyés par Sleep as Android, dans l'ordre inverse."""
    with db() as c:
        rows = c.execute(
            "SELECT id, received_at, event, value1, value2, value3 FROM sleep_events "
            "ORDER BY id DESC LIMIT ?", (max(1, min(limit, 1000)),)
        ).fetchall()
    return [dict(r) for r in rows]


# ── import CSV (nuits complètes exportées depuis Sleep as Android) ──
CSV_ALIASES = {
    "night_date": ["nightdate", "date", "night", "date of sleep", "day"],
    "start": ["start", "from", "sleep start", "startdate", "started", "start date"],
    "end": ["end", "to", "sleep end", "enddate", "ended", "end date"],
    "duration": ["duration", "sleep duration", "total sleep", "sleep"],
    "deep": ["deep", "deep sleep"],
    "light": ["light", "light sleep"],
    "rem": ["rem", "rem sleep"],
    "awake": ["awake", "time awake", "awake time"],
    "efficiency": ["efficiency", "sleep efficiency", "efficiency %"],
    "hr": ["heart rate", "hr", "pulse", "hr average", "average heart rate", "avg hr"],
    "comment": ["comment", "note", "notes"],
    "snoring": ["snoring", "snore", "snore duration", "snoring duration"],
    "rating": ["rating", "sleep rating", "stars"],
}


def _to_minutes(value: str) -> Optional[int]:
    """« 7:12 » → 432 · « 432 » → 432 (minutes) · « 7.5 » → 450 (heures décimales)."""
    if value is None:
        return None
    v = str(value).strip().replace(",", ".")
    if not v:
        return None
    if ":" in v:
        h, _, m = v.partition(":")
        try:
            return int(float(h) * 60 + float(m))
        except ValueError:
            return None
    try:
        num = float(v)
    except ValueError:
        return None
    if num <= 0:
        return None
    # un décimal est presque toujours des heures ; un entier, des minutes
    return int(round(num * 60)) if "." in value.replace(",", ".") and num < 24 else int(round(num))


def _canon(header: str) -> Optional[str]:
    h = re.sub(r"\s+", " ", header.strip().lower())
    for field, names in CSV_ALIASES.items():
        if h in names:
            return field
    for field, names in CSV_ALIASES.items():
        if any(n in h for n in names):
            return field
    return None


@app.post("/api/sleep/import/csv")
async def import_csv(request: Request) -> dict:
    """Importe un export CSV de Sleep as Android (corps = texte CSV brut).

    Les colonnes sont reconnues par leur intitulé, tolérant aux variantes de
    langue et de version — un en-tête inconnu est simplement ignoré.
    """
    text = (await request.body()).decode("utf-8", "replace").lstrip("\ufeff")
    if not text.strip():
        raise HTTPException(400, "corps vide")
    lines = [ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
    reader = csv.reader(lines)
    try:
        header = next(reader)
    except StopIteration:
        raise HTTPException(400, "aucune ligne d'en-tête")
    mapping = {}
    for idx, col in enumerate(header):
        field = _canon(col)
        if field and field not in mapping:
            mapping[field] = idx
    if "duration" not in mapping:
        raise HTTPException(400, f"colonne de durée introuvable parmi : {header}")

    imported = skipped = 0
    with db() as c:
        for row in reader:
            def cell(name: str) -> Optional[str]:
                i = mapping.get(name)
                return row[i].strip() if i is not None and i < len(row) else None

            dur = _to_minutes(cell("duration"))
            if not dur or dur < 30:
                skipped += 1
                continue
            start = cell("start")
            night = (cell("night_date") or (start or "")[:10] or date.today().isoformat())[:10]
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", night):
                skipped += 1
                continue
            eff = cell("efficiency")
            eff_v = _num((eff or "").replace("%", ""))
            c.execute(
                """INSERT INTO sleep_nights
                   (night_date, started_at, ended_at, duration_min, deep_min, light_min,
                    rem_min, awake_min, efficiency, hr_avg, comment, raw_json, received_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(night_date) DO UPDATE SET
                     duration_min=excluded.duration_min, deep_min=excluded.deep_min,
                     light_min=excluded.light_min, rem_min=excluded.rem_min,
                     awake_min=excluded.awake_min, efficiency=excluded.efficiency,
                     hr_avg=excluded.hr_avg, comment=excluded.comment""",
                (night, start, cell("end"), dur,
                 _to_minutes(cell("deep")), _to_minutes(cell("light")),
                 _to_minutes(cell("rem")), _to_minutes(cell("awake")),
                 eff_v, _num(cell("hr")), cell("comment"),
                 json.dumps(dict(zip(header, row)), ensure_ascii=False), now_iso()),
            )
            imported += 1
    return {"ok": True, "imported": imported, "skipped": skipped,
            "columns_used": sorted(mapping)}


# ── export intégral ──
def _saa_diary(text: str) -> list[dict]:
    """Analyse le `sleep-export.csv` de Sleep as Android (schéma positionnel documenté).

    Chaque nuit occupe plusieurs lignes : la première porte les métadonnées, les
    suivantes l'activimétrie et le bruit. Seule la première commence par un
    identifiant de 13 chiffres (millisecondes epoch) — c'est le discriminant.
    """
    rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        return []
    header = [h.strip().lower() for h in rows[0]]
    if "id" not in header or "hours" not in header:
        return []
    idx = {h: i for i, h in enumerate(header)}

    def cell(row: list[str], name: str) -> str:
        i = idx.get(name)
        return row[i].strip() if i is not None and i < len(row) else ""

    out: list[dict] = []
    for row in rows[1:]:
        if not row:
            continue
        ident = row[0].strip()
        if not re.fullmatch(r"\d{12,14}", ident):
            continue  # ligne d'activimétrie ou de bruit
        hours = _num(cell(row, "hours"))
        if not hours:
            continue
        start = datetime.fromtimestamp(int(ident) / 1000)
        end = start + timedelta(hours=hours)
        deep = _num(cell(row, "deepsleep"))
        comment = cell(row, "comment")
        events = []
        # champs « Event » après les colonnes horaires : LABEL-timestampMs[-valeur]
        for raw in row[1:]:
            m = re.fullmatch(r"([A-Z][A-Z0-9_]{1,})[-](\d{12,14})(?:-([\d.]+))?", raw.strip())
            if m:
                events.append({"label": m.group(1), "ts": int(m.group(2)),
                               "value": m.group(3)})
        out.append({
            "night_date": end.date().isoformat(),
            "started_at": start.isoformat(timespec="seconds"),
            "ended_at": end.isoformat(timespec="seconds"),
            "duration_min": int(round(hours * 60)),
            "deep_min": int(round(deep * hours * 60)) if deep is not None and 0 <= deep <= 1 else None,
            "efficiency": None,
            "hr_avg": None,
            "comment": comment[:500] if comment else None,
            "tags": re.findall(r"#(\w+)", comment),
            "rating": _num(cell(row, "rating")),
            "snore_sec": _num(cell(row, "snore")),
            "noise": _num(cell(row, "noise")),
            "cycles": _num(cell(row, "cycles")),
            "timezone": cell(row, "tz"),
            "events": events,
            "raw": dict(zip(header, [c.strip() for c in row])),
        })
    return out


@app.post("/api/sleep/import/zip")
async def import_zip(request: Request) -> dict:
    """Importe une sauvegarde Sleep as Android (zip contenant sleep-export.csv)."""
    payload = await request.body()
    if not payload[:2] == b"PK":
        raise HTTPException(400, "ce n'est pas une archive zip")
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as zf:
            names = [n for n in zf.namelist() if n.lower().endswith(".csv")]
            if not names:
                raise HTTPException(400, f"aucun CSV dans l'archive ({zf.namelist()[:6]})")
            name = next((n for n in names if "sleep-export" in n.lower()), names[0])
            text = zf.read(name).decode("utf-8", "replace").lstrip("\ufeff")
    except zipfile.BadZipFile:
        raise HTTPException(400, "archive illisible")

    nights = _saa_diary(text)
    if not nights:
        raise HTTPException(
            422, "CSV reconnu mais aucune nuit lisible — en-tête attendu : Id,Hours,…")

    imported = events_added = 0
    with db() as c:
        for n in nights:
            c.execute(
                """INSERT INTO sleep_nights
                   (night_date, started_at, ended_at, duration_min, deep_min, light_min,
                    rem_min, awake_min, efficiency, hr_avg, comment, raw_json, received_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(night_date) DO UPDATE SET
                     started_at=excluded.started_at, ended_at=excluded.ended_at,
                     duration_min=excluded.duration_min, deep_min=excluded.deep_min,
                     comment=excluded.comment, raw_json=excluded.raw_json""",
                (n["night_date"], n["started_at"], n["ended_at"], n["duration_min"],
                 n["deep_min"], None, None, None, n["efficiency"], n["hr_avg"],
                 n["comment"], json.dumps(n, ensure_ascii=False), now_iso()),
            )
            imported += 1
            for ev in n["events"]:
                seen = c.execute(
                    "SELECT 1 FROM sleep_events WHERE event=? AND value1=? AND value3=?",
                    (ev["label"], str(ev["ts"]), n["night_date"]),
                ).fetchone()
                if seen:
                    continue
                c.execute(
                    "INSERT INTO sleep_events"
                    "(received_at, event, value1, value2, value3, raw_json)"
                    " VALUES (?,?,?,?,?,?)",
                    (n["started_at"], ev["label"], str(ev["ts"]), ev["value"], n["night_date"],
                     json.dumps(ev, ensure_ascii=False)),
                )
                events_added += 1
    return {"ok": True, "nights": imported, "events": events_added, "file": name}


@app.get("/api/export/sleep.json")
def export_sleep_json() -> dict:
    with db() as c:
        nights = [dict(r) for r in c.execute(
            "SELECT * FROM sleep_nights ORDER BY night_date").fetchall()]
        events = [dict(r) for r in c.execute(
            "SELECT * FROM sleep_events ORDER BY id").fetchall()]
    return {"exported_at": now_iso(), "nights": nights, "events": events}


@app.get("/api/export/sleep.csv")
def export_sleep_csv() -> Any:
    from fastapi.responses import Response
    cols = ["night_date", "started_at", "ended_at", "duration_min", "deep_min",
            "light_min", "rem_min", "awake_min", "efficiency", "hr_avg", "comment"]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(cols)
    with db() as c:
        for r in c.execute(f"SELECT {','.join(cols)} FROM sleep_nights ORDER BY night_date"):
            w.writerow([r[k] for k in cols])
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="vital-sommeil.csv"'})


@app.get("/api/export/all.json")
def export_all() -> dict:
    """Tout ce que la base contient — sauvegarde complète, indépendante de l'app."""
    out: dict[str, Any] = {"exported_at": now_iso()}
    with db() as c:
        for table in ("sleep_nights", "sleep_events", "fasting_sessions",
                      "foods", "food_log", "settings"):
            try:
                out[table] = [dict(r) for r in c.execute(f"SELECT * FROM {table}").fetchall()]
            except sqlite3.Error as e:
                out[table] = {"error": str(e)}
    return out


# ─────────────────────── détail d'une nuit (hypnogramme) ───────────────────────
STAGE_OF = {
    "DEEP": "deep", "LIGHT": "light", "REM": "rem", "AWAKE": "awake",
    "SNORING": None, "ALARM_STARTED": None, "TRACKING_PAUSED": None,
}


def _stages(events: list[dict], start_ts: int, end_ts: int) -> list[dict]:
    """Reconstitue les phases depuis les marqueurs START — robuste aux END manquants."""
    marks: list[tuple[int, str]] = []
    for e in events:
        label = (e.get("event") or "").upper()
        if not label.endswith("_START"):
            continue
        stage = STAGE_OF.get(label[:-6])
        if not stage:
            continue
        try:
            ts = int(e.get("value1"))
        except (TypeError, ValueError):
            continue
        if start_ts <= ts <= end_ts:
            marks.append((ts, stage))
    marks.sort()

    segs: list[dict] = []
    if not marks:
        return segs
    if marks[0][0] > start_ts:
        segs.append({"from": start_ts, "to": marks[0][0], "stage": "light"})
    for i, (ts, stage) in enumerate(marks):
        nxt = marks[i + 1][0] if i + 1 < len(marks) else end_ts
        if nxt > ts:
            segs.append({"from": ts, "to": nxt, "stage": stage})
    return segs


@app.get("/api/sleep/night/{night}")
def sleep_night(night: str) -> dict:
    """Tout ce qu'on sait d'une nuit : mesures, phases, capteurs, événements bruts."""
    with db() as c:
        row = c.execute("SELECT * FROM sleep_nights WHERE night_date=?", (night,)).fetchone()
        if not row:
            raise HTTPException(404, "nuit inconnue")
        night_row = dict(row)
        events = [dict(r) for r in c.execute(
            "SELECT event, value1, value2 FROM sleep_events WHERE value3=? ORDER BY CAST(value1 AS INTEGER)",
            (night,)).fetchall()]

    start = datetime.fromisoformat(night_row["started_at"]) if night_row.get("started_at") else None
    end = datetime.fromisoformat(night_row["ended_at"]) if night_row.get("ended_at") else None
    start_ts = int(start.timestamp() * 1000) if start else 0
    end_ts = int(end.timestamp() * 1000) if end else 0

    segments = _stages(events, start_ts, end_ts) if start and end else []
    totals = {k: 0 for k in ("deep", "light", "rem", "awake")}
    for s in segments:
        totals[s["stage"]] += int((s["to"] - s["from"]) / 60000)

    def sensors(label: str) -> list[dict]:
        out = []
        for e in events:
            if (e.get("event") or "").upper() == label:
                try:
                    v = float(e["value2"])
                except (TypeError, ValueError):
                    continue
                try:
                    ts = int(e["value1"])
                except (TypeError, ValueError):
                    ts = 0
                out.append({"ts": ts, "v": v})
        return out

    hr = sensors("HR")
    spo2 = sensors("SPO2")
    raw = json.loads(night_row.get("raw_json") or "{}") or {}

    return {
        "night": night_row,
        "segments": segments,
        "stage_minutes": totals,
        "sensors": {
            "hr": ({"min": min(x["v"] for x in hr), "max": max(x["v"] for x in hr),
                    "avg": round(sum(x["v"] for x in hr) / len(hr), 1), "series": hr} if hr else None),
            "spo2": ({"min": min(x["v"] for x in spo2), "max": max(x["v"] for x in spo2),
                      "avg": round(sum(x["v"] for x in spo2) / len(spo2), 1), "series": spo2} if spo2 else None),
        },
        "extra": {
            "rating": raw.get("rating"),
            "snore_sec": raw.get("snore_sec"),
            "noise": raw.get("noise"),
            "cycles": raw.get("cycles"),
            "tags": raw.get("tags") or [],
            "timezone": raw.get("timezone"),
        },
        "events": events,
    }


# ───────────────────────── notifications push (VAPID) ─────────────────────────
@app.on_event("startup")
async def _boot_watchers() -> None:
    asyncio.create_task(_fast_watch())


def _vapid() -> tuple[str, str]:
    """Paire VAPID persistée — générée une seule fois, à la première demande."""
    with db() as c:
        priv = c.execute("SELECT v FROM settings WHERE k='vapid_private'").fetchone()
        pub = c.execute("SELECT v FROM settings WHERE k='vapid_public'").fetchone()
        if priv and pub:
            return priv["v"], pub["v"]
        from py_vapid import Vapid
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        v = Vapid()
        v.generate_keys()
        pem = v.private_pem()
        pem = pem.decode() if isinstance(pem, bytes) else pem
        public = base64.urlsafe_b64encode(
            v.public_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)).decode()
        c.execute("INSERT OR REPLACE INTO settings(k,v) VALUES('vapid_private',?)", (pem,))
        c.execute("INSERT OR REPLACE INTO settings(k,v) VALUES('vapid_public',?)", (public,))
        return pem, public


def _push_all(title: str, body: str, tag: str = "vital") -> int:
    """Envoie à tous les abonnements ; supprime ceux qui sont morts (404/410)."""
    pem, _ = _vapid()
    with db() as c:
        subs = [dict(r) for r in c.execute("SELECT * FROM push_subs").fetchall()]
    if not subs:
        return 0
    from pywebpush import WebPushException, webpush
    sent = 0
    for s in subs:
        try:
            webpush(
                subscription_info={"endpoint": s["endpoint"],
                                   "keys": {"p256dh": s["p256dh"], "auth": s["auth"]}},
                data=json.dumps({"title": title, "body": body, "tag": tag}),
                vapid_private_key=pem,
                vapid_claims={"sub": "mailto:vital@example.com"},
                timeout=10,
            )
            sent += 1
        except WebPushException as exc:
            if getattr(exc.response, "status_code", None) in (404, 410):
                with db() as c:
                    c.execute("DELETE FROM push_subs WHERE endpoint=?", (s["endpoint"],))
        except Exception:
            continue
    return sent


@app.get("/api/push/key")
def push_key() -> dict:
    _, public = _vapid()
    return {"public_key": public, "subscribers": _subscriber_count()}


def _subscriber_count() -> int:
    with db() as c:
        return c.execute("SELECT COUNT(*) n FROM push_subs").fetchone()["n"]


class PushBody(BaseModel):
    endpoint: str
    keys: dict


@app.post("/api/push/subscribe")
def push_subscribe(body: PushBody) -> dict:
    keys = body.keys or {}
    if not keys.get("p256dh") or not keys.get("auth"):
        raise HTTPException(400, "clés d'abonnement incomplètes")
    with db() as c:
        c.execute(
            "INSERT INTO push_subs(endpoint,p256dh,auth,created_at) VALUES (?,?,?,?) "
            "ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth",
            (body.endpoint, keys["p256dh"], keys["auth"], now_iso()),
        )
    return {"ok": True, "subscribers": _subscriber_count()}


@app.delete("/api/push/subscribe")
def push_unsubscribe(endpoint: str = "") -> dict:
    with db() as c:
        if endpoint:
            c.execute("DELETE FROM push_subs WHERE endpoint=?", (endpoint,))
        else:
            c.execute("DELETE FROM push_subs")
    return {"ok": True, "subscribers": _subscriber_count()}


@app.post("/api/push/test")
def push_test() -> dict:
    return {"ok": True, "sent": _push_all("Vital", "Notification de test — le canal fonctionne.")}


async def _fast_watch() -> None:
    """Veille le jeûne en cours : mi-parcours, puis objectif atteint. Une fois chacun."""
    while True:
        await asyncio.sleep(60)
        try:
            pending: Optional[tuple[str, str]] = None
            with db() as c:
                row = c.execute(
                    "SELECT id, started_at, protocol_hours FROM fasting_sessions "
                    "WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1").fetchone()
                if not row:
                    continue
                start = datetime.fromisoformat(row["started_at"])
                target = float(row["protocol_hours"] or 16)
                elapsed = (datetime.now(start.tzinfo) - start).total_seconds() / 3600
                for fraction, key, title in (
                    (0.5, f"fast_half_{row['id']}", "Jeûne — mi-parcours"),
                    (1.0, f"fast_done_{row['id']}", "Jeûne terminé"),
                ):
                    if elapsed < target * fraction:
                        continue
                    if c.execute("SELECT 1 FROM settings WHERE k=?", (key,)).fetchone():
                        continue
                    c.execute("INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)", (key, now_iso()))
                    pending = (title, f"{elapsed:.1f} h écoulées sur {target:g} h.")
                    break
                if pending:
                    tag = "fast-target" if "terminé" in pending[0] else "fast-half"
                    _push_all(pending[0], pending[1], tag)
        except Exception:
            continue


# ─────────────────────────────── jeûne ───────────────────────────────
PROTOCOLS = [14, 16, 18, 20, 24]


def _validate_start(value: str) -> str:
    """Accepte une heure passée (rattrapage) ou future (programmation), ±7 jours.

    Normalise en heure locale pour rester cohérent avec `now_iso()`.
    """
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "heure attendue au format ISO")
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    if abs((parsed.astimezone() - datetime.now().astimezone()).total_seconds()) > 7 * 86400:
        raise HTTPException(400, "l'heure doit se situer à moins de 7 jours")
    return parsed.astimezone().isoformat(timespec="seconds")


class FastStart(BaseModel):
    protocol_hours: Optional[float] = None
    note: Optional[str] = None
    started_at: Optional[str] = None


@app.get("/api/fasting")
def fasting_state() -> dict:
    with db() as c:
        protocol = float(
            (c.execute("SELECT v FROM settings WHERE k='fasting_protocol'").fetchone() or {"v": 16})["v"]
        )
        current = c.execute(
            "SELECT * FROM fasting_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
        history = c.execute(
            "SELECT * FROM fasting_sessions WHERE ended_at IS NOT NULL "
            "ORDER BY started_at DESC LIMIT 20"
        ).fetchall()
    return {
        "protocol_hours": protocol,
        "protocols": PROTOCOLS,
        "current": dict(current) if current else None,
        "history": [dict(r) for r in history],
    }


@app.post("/api/fasting/start")
def fasting_start(body: Optional[FastStart] = None) -> dict:
    body = body or FastStart()
    with db() as c:
        if c.execute("SELECT 1 FROM fasting_sessions WHERE ended_at IS NULL").fetchone():
            raise HTTPException(409, "Un jeûne est déjà en cours")
        protocol = body.protocol_hours or float(
            (c.execute("SELECT v FROM settings WHERE k='fasting_protocol'").fetchone() or {"v": 16})["v"]
        )
        c.execute(
            "INSERT INTO fasting_sessions(started_at, protocol_hours, note) VALUES (?,?,?)",
            (_validate_start(body.started_at) if body.started_at else now_iso(),
             protocol, body.note),
        )
    return {"ok": True}


@app.post("/api/fasting/stop")
def fasting_stop() -> dict:
    with db() as c:
        row = c.execute(
            "SELECT id FROM fasting_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
        if not row:
            raise HTTPException(409, "Aucun jeûne en cours")
        c.execute("UPDATE fasting_sessions SET ended_at=? WHERE id=?", (now_iso(), row["id"]))
    return {"ok": True}


class ProtocolBody(BaseModel):
    protocol_hours: float


@app.post("/api/fasting/protocol")
def fasting_protocol(body: ProtocolBody) -> dict:
    if not 4 <= body.protocol_hours <= 48:
        raise HTTPException(400, "objectif attendu entre 4 et 48 heures")
    with db() as c:
        c.execute(
            "INSERT INTO settings(k,v) VALUES('fasting_protocol',?) "
            "ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            (str(body.protocol_hours),),
        )
    return {"ok": True, "protocol_hours": body.protocol_hours}


# ─────────────────────────────── alimentation ───────────────────────────────
def _off_lookup(code: str) -> Optional[dict]:
    try:
        req = urllib.request.Request(
            OFF_URL.format(code=urllib.parse.quote(code)),
            headers={"User-Agent": "Vital/1.0 (homelab perso)"},
        )
        with urllib.request.urlopen(req, timeout=OFF_TIMEOUT) as r:
            data = json.loads(r.read())
    except Exception:
        return None
    if data.get("status") != 1:
        return None
    p = data.get("product", {})
    nutr = p.get("nutriments", {}) or {}

    def g(key: str) -> Optional[float]:
        v = nutr.get(key)
        try:
            return round(float(v), 2) if v not in (None, "") else None
        except (TypeError, ValueError):
            return None

    name = p.get("product_name") or p.get("generic_name") or f"Produit {code}"
    return {
        "name": name[:120],
        "brand": (p.get("brands") or "")[:80] or None,
        "barcode": code,
        "kcal": g("energy-kcal_100g"),
        "protein": g("proteins_100g"),
        "carbs": g("carbohydrates_100g"),
        "fat": g("fat_100g"),
        "fiber": g("fiber_100g"),
        "sugar": g("sugars_100g"),
        "salt": g("salt_100g"),
        "source": "openfoodfacts",
    }


@app.get("/api/foods")
def foods_search(q: str = "", limit: int = 30) -> list[dict]:
    with db() as c:
        if q.strip():
            like = f"%{q.strip()}%"
            rows = c.execute(
                "SELECT * FROM foods WHERE name LIKE ? OR brand LIKE ? OR barcode = ? "
                "ORDER BY name LIMIT ?",
                (like, like, q.strip(), max(1, min(limit, 100))),
            ).fetchall()
        else:
            rows = c.execute("SELECT * FROM foods ORDER BY id DESC LIMIT ?",
                             (max(1, min(limit, 100)),)).fetchall()
    return [dict(r) for r in rows]


_SEARCH_CACHE: dict[str, tuple[float, list[dict]]] = {}
_SEARCH_TTL = 3600.0
_SEARCH_FAIL_TTL = 300.0
_SEARCH_LOCK = threading.Lock()

# Aliments courants, valeurs de référence pour 100 g (kcal, protéines, glucides,
# lipides, fibres). Sèment la table locale pour que la recherche soit instantanée
# et fonctionne hors ligne — OpenFoodFacts reste un complément, pas la base.
# Catalogue de base — 194 aliments courants, valeurs pour 100 g. Chargé depuis
# un JSON pour pouvoir l'enrichir sans toucher au code.
_SEED_FILE = Path(__file__).with_name("foods_seed.json")
try:
    _SEED_RAW = json.loads(_SEED_FILE.read_text(encoding="utf-8"))
except Exception:
    _SEED_RAW = []

COMMON_FOODS = tuple(
    (e["name"], e["kcal"], e["protein"], e["carbs"], e["fat"], e["fiber"])
    for e in _SEED_RAW
)


def _seed_common_foods() -> None:
    """Insère les aliments courants s'ils manquent. Idempotent."""
    with db() as c:
        for name, kcal, prot, carbs, fat, fiber in COMMON_FOODS:
            exists = c.execute("SELECT id FROM foods WHERE lower(name)=?", (name.lower(),)).fetchone()
            if exists:
                continue
            c.execute(
                """INSERT INTO foods(name,brand,barcode,kcal,protein,carbs,fat,fiber,sugar,salt,source,created_at)
                   VALUES (?,NULL,NULL,?,?,?,?,?,NULL,NULL,'local',?)""",
                (name, kcal, prot, carbs, fat, fiber, now_iso()),
            )


def _local_food_search(q: str, limit: int) -> list[dict]:
    """Cherche d'abord dans la table locale : instantané, et hors ligne."""
    like = f"%{q.lower()}%"
    with db() as c:
        rows = c.execute(
            """SELECT id, name, brand, barcode AS code, kcal, protein, carbs, fat, fiber
               FROM foods
               WHERE lower(name) LIKE ? OR lower(coalesce(brand,'')) LIKE ?
               ORDER BY length(name) LIMIT ?""",
            (like, like, limit),
        ).fetchall()
    return [{**dict(r), "source": "local"} for r in rows]


@app.get("/api/foods/search")
def foods_search_off(q: str = "", limit: int = 20, off: int = 0) -> list[dict]:
    """Base locale ; OpenFoodFacts seulement si `off=1` (mise en cache une heure).

    OpenFoodFacts limite son API de recherche à ~10 requêtes/minute. La recherche
    est déclenchée à la frappe, donc chaque préfixe (« y », « ya », « yao »…)
    était une requête distincte : un seul mot inconnu épuisait le quota. Le réseau
    n'est désormais interrogé que sur un appui explicite sur le bouton.
    """
    q = q.strip()
    if len(q) < 2:
        return []
    limit = max(1, min(limit, 40))

    local = _local_food_search(q, limit)
    if not off:
        return local

    key = q.lower()
    now = datetime.now().timestamp()
    with _SEARCH_LOCK:
        hit = _SEARCH_CACHE.get(key)
        if hit and now - hit[0] < (_SEARCH_TTL if hit[1] else _SEARCH_FAIL_TTL):
            remote = hit[1]
        else:
            remote = None

    if remote is None:
        params = urllib.parse.urlencode({
            "q": q,
            "page_size": limit,
            "fields": "code,product_name,brands,quantity,serving_size,nutriments",
        })
        # Search-a-licious : l'ancien cgi/search.pl exige désormais un compte et
        # répond une page de blocage en 60 ms — que l'app lisait comme un quota.
        url = "https://search.openfoodfacts.org/search?" + params
        remote = []
        failure = None
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "Vital/1.0 (homelab perso)", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=8) as r:
                raw = r.read().decode("utf-8", "replace")
            if raw.lstrip().startswith("<"):
                raise ValueError("page de blocage")
            data = json.loads(raw)
            for p in data.get("hits", []):
                name = (p.get("product_name") or "").strip()
                n = p.get("nutriments") or {}
                kcal = _num(n.get("energy-kcal_100g"))
                if kcal is None:
                    kj = _num(n.get("energy_100g"))
                    kcal = round(kj / 4.184, 1) if kj else None
                if not name or kcal is None:
                    continue
                tags = p.get("brands") or []
                first = tags[0] if isinstance(tags, list) else tags
                brand = re.sub(r"^[a-z]{2}:", "", str(first or "")).split(",")[0].strip()[:60]
                remote.append({
                    "code": (p.get("code") or "").strip(),
                    "name": name[:120],
                    "brand": brand,
                    "kcal": kcal,
                    "protein": _num(n.get("proteins_100g")),
                    "carbs": _num(n.get("carbohydrates_100g")),
                    "fat": _num(n.get("fat_100g")),
                    "fiber": _num(n.get("fiber_100g")),
                    "qty": (p.get("quantity") or p.get("serving_size") or "")[:30],
                    "source": "off",
                })
            with _SEARCH_LOCK:
                _SEARCH_CACHE[key] = (now, remote)
        except urllib.error.HTTPError as e:
            failure = "quota" if e.code in (429, 503) else "reseau"
        except Exception:
            failure = "reseau"

        # Une recherche demandée explicitement et refusée doit le dire : renvoyer
        # une liste vide ferait croire que le produit n'existe pas.
        if failure and not remote:
            raise HTTPException(503, "Open Food Facts refuse la recherche pour l’instant — réessaie dans une minute."
                                if failure == "quota" else
                                "Open Food Facts n’a pas répondu — réessaie.")

    seen = {(m.get("name") or "").lower() for m in local}
    merged = local + [m for m in remote if (m.get("name") or "").lower() not in seen]
    return merged[:limit]


@app.get("/api/foods/barcode/{code}")
def foods_barcode(code: str) -> dict:
    with db() as c:
        row = c.execute("SELECT * FROM foods WHERE barcode=?", (code,)).fetchone()
        if row:
            return {"found": True, "cached": True, "food": dict(row)}
    food = _off_lookup(code)
    if not food:
        return {"found": False}
    with db() as c:
        c.execute(
            """INSERT INTO foods(name,brand,barcode,kcal,protein,carbs,fat,fiber,sugar,salt,source,created_at)
               VALUES (:name,:brand,:barcode,:kcal,:protein,:carbs,:fat,:fiber,:sugar,:salt,:source,:created)""",
            {**food, "created": now_iso()},
        )
        row = c.execute("SELECT * FROM foods WHERE barcode=?", (code,)).fetchone()
    return {"found": True, "cached": False, "food": dict(row)}


class FoodBody(BaseModel):
    name: str
    brand: Optional[str] = None
    barcode: Optional[str] = None
    kcal: Optional[float] = None
    protein: Optional[float] = None
    carbs: Optional[float] = None
    fat: Optional[float] = None
    fiber: Optional[float] = None
    sugar: Optional[float] = None
    salt: Optional[float] = None


@app.post("/api/foods")
def foods_create(body: FoodBody) -> dict:
    with db() as c:
        cur = c.execute(
            """INSERT INTO foods(name,brand,barcode,kcal,protein,carbs,fat,fiber,sugar,salt,source,created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,'local',?)""",
            (body.name, body.brand, body.barcode, body.kcal, body.protein,
             body.carbs, body.fat, body.fiber, body.sugar, body.salt, now_iso()),
        )
        row = c.execute("SELECT * FROM foods WHERE id=?", (cur.lastrowid,)).fetchone()
    return dict(row)


class LogBody(BaseModel):
    day: str
    label: str
    grams: float = 100
    meal: Optional[str] = None
    food_id: Optional[int] = None
    off_code: Optional[str] = None
    kcal: Optional[float] = None
    protein: Optional[float] = None
    carbs: Optional[float] = None
    fat: Optional[float] = None
    fiber: Optional[float] = None


MEALS = ("breakfast", "lunch", "dinner", "snack")


@app.post("/api/log")
def log_add(body: LogBody) -> dict:
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", body.day):
        raise HTTPException(400, "day attendu au format YYYY-MM-DD")
    meal = (body.meal or "snack").lower()
    if meal not in MEALS:
        meal = "snack"
    factor = (body.grams or 100) / 100.0
    with db() as c:
        kcal, protein, carbs, fat, fiber = (body.kcal, body.protein, body.carbs, body.fat, body.fiber)

        # un aliment identifié par son code OpenFoodFacts : on l'enregistre d'abord
        if body.food_id is None and body.off_code and kcal is None:
            off = _off_lookup(body.off_code)
            if off:
                c.execute(
                    """INSERT INTO foods(name,brand,barcode,kcal,protein,carbs,fat,fiber,sugar,salt,source,created_at)
                       VALUES (:name,:brand,:barcode,:kcal,:protein,:carbs,:fat,:fiber,:sugar,:salt,:source,:created)""",
                    {**off, "created": now_iso()},
                )
                row = c.execute("SELECT id FROM foods WHERE barcode=?", (body.off_code,)).fetchone()
                body.food_id = row["id"] if row else None

        if body.food_id is not None and kcal is None:
            f = c.execute("SELECT * FROM foods WHERE id=?", (body.food_id,)).fetchone()
            if not f:
                raise HTTPException(404, "Aliment inconnu")
            kcal = (f["kcal"] or 0) * factor
            protein = (f["protein"] or 0) * factor
            carbs = (f["carbs"] or 0) * factor
            fat = (f["fat"] or 0) * factor
            fiber = (f["fiber"] or 0) * factor
        c.execute(
            """INSERT INTO food_log(day,ts,label,food_id,grams,meal,kcal,protein,carbs,fat,fiber)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (body.day, now_iso(), body.label, body.food_id, body.grams, meal,
             kcal, protein, carbs, fat, fiber),
        )
    return {"ok": True, "meal": meal}


@app.get("/api/log")
def log_day(day: Optional[str] = None) -> dict:
    day = day or date.today().isoformat()
    with db() as c:
        rows = c.execute(
            "SELECT * FROM food_log WHERE day=? ORDER BY ts", (day,)
        ).fetchall()
    entries = [dict(r) for r in rows]
    totals = {
        k: round(sum(e.get(k) or 0 for e in entries), 1)
        for k in ("kcal", "protein", "carbs", "fat", "fiber")
    }
    return {"day": day, "entries": entries, "totals": totals}


@app.delete("/api/log/{entry_id}")
def log_delete(entry_id: int) -> dict:
    with db() as c:
        c.execute("DELETE FROM food_log WHERE id=?", (entry_id,))
    return {"ok": True}


@app.get("/.well-known/assetlinks.json")
def assetlinks() -> Any:
    """Autorise l'APK (TWA) à s'ouvrir plein écran sur ce domaine, sans barre d'URL."""
    from fastapi.responses import JSONResponse
    return JSONResponse([{
        "relation": ["delegate_permission/common.handle_all_urls"],
        "target": {
            "namespace": "android_app",
            "package_name": "fr.poshaa.vital",
            "sha256_cert_fingerprints": [
                "FE:00:6A:59:4F:25:25:77:87:6B:BE:2D:42:D1:AF:F4:16:FC:6C:2B:81:79:15:6D:76:92:AE:E5:A5:D1:EC:15",
            ],
        },
    }])


# ─────────────────────── poids, statistiques, édition ───────────────────────
class WeightBody(BaseModel):
    day: Optional[str] = None
    kg: float
    note: Optional[str] = None


@app.post("/api/weight")
def weight_add(body: WeightBody) -> dict:
    day = body.day or date.today().isoformat()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", day):
        raise HTTPException(400, "date attendue au format YYYY-MM-DD")
    if not 20 <= body.kg <= 400:
        raise HTTPException(400, "poids invraisemblable")
    with db() as c:
        c.execute(
            "INSERT INTO weight_log(day,kg,note,created_at) VALUES (?,?,?,?) "
            "ON CONFLICT(day) DO UPDATE SET kg=excluded.kg, note=excluded.note",
            (day, round(body.kg, 1), body.note, now_iso()),
        )
    return {"ok": True, "day": day, "weight": body.kg}



# ─────────────────────────── repas enregistrés ───────────────────────────
class MealItem(BaseModel):
    label: str
    grams: float = 100
    kcal: float = 0
    protein: float = 0
    carbs: float = 0
    fat: float = 0
    fiber: float = 0
    food_id: Optional[int] = None


class MealBody(BaseModel):
    name: str
    items: list[MealItem]


class MealRename(BaseModel):
    name: Optional[str] = None
    items: Optional[list[MealItem]] = None


def _meal_totals(items: list[dict]) -> dict:
    out = {}
    for k in ("kcal", "protein", "carbs", "fat", "fiber"):
        out[k] = round(sum(float(i.get(k) or 0) for i in items), 1)
    return out


@app.get("/api/meals")
def meals_list() -> list[dict]:
    with db() as c:
        rows = c.execute("SELECT * FROM meals ORDER BY name COLLATE NOCASE").fetchall()
    out = []
    for r in rows:
        items = json.loads(r["items"] or "[]")
        out.append({"id": r["id"], "name": r["name"], "items": items,
                    "totals": _meal_totals(items), "created_at": r["created_at"]})
    return out


@app.post("/api/meals")
def meals_create(body: MealBody) -> dict:
    name = body.name.strip()
    if not name or not body.items:
        raise HTTPException(400, "nom et au moins un aliment requis")
    with db() as c:
        cur = c.execute(
            "INSERT INTO meals(name, items, created_at) VALUES (?,?,?)",
            (name[:80], json.dumps([i.model_dump() for i in body.items], ensure_ascii=False), now_iso()),
        )
    return {"ok": True, "id": cur.lastrowid}


@app.patch("/api/meals/{meal_id}")
def meals_update(meal_id: int, body: MealRename) -> dict:
    with db() as c:
        row = c.execute("SELECT * FROM meals WHERE id=?", (meal_id,)).fetchone()
        if not row:
            raise HTTPException(404, "repas inconnu")
        name = (body.name or row["name"])[:80]
        items = json.dumps([i.model_dump() for i in body.items], ensure_ascii=False) if body.items is not None else row["items"]
        c.execute("UPDATE meals SET name=?, items=? WHERE id=?", (name, items, meal_id))
    return {"ok": True}


@app.delete("/api/meals/{meal_id}")
def meals_delete(meal_id: int) -> dict:
    with db() as c:
        c.execute("DELETE FROM meals WHERE id=?", (meal_id,))
    return {"ok": True}


@app.post("/api/meals/{meal_id}/log")
def meals_log(meal_id: int, day: Optional[str] = None, slot: str = "lunch") -> dict:
    day = day or date.today().isoformat()
    with db() as c:
        row = c.execute("SELECT items FROM meals WHERE id=?", (meal_id,)).fetchone()
        if not row:
            raise HTTPException(404, "repas inconnu")
        items = json.loads(row["items"])
        target = slot if slot in ("breakfast", "lunch", "dinner", "snack") else "snack"
        now = now_iso()
        for i in items:
            c.execute(
                """INSERT INTO food_log(day,ts,label,food_id,grams,meal,kcal,protein,carbs,fat,fiber)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (day, now, i.get("label"), i.get("food_id"), i.get("grams", 100), target,
                 i.get("kcal", 0), i.get("protein", 0), i.get("carbs", 0), i.get("fat", 0), i.get("fiber", 0)),
            )
    return {"ok": True, "added": len(items), "meal": target}


@app.get("/api/foods/frequent")
def foods_frequent(days: int = 60, limit: int = 12) -> list[dict]:
    """Ce que l'utilisateur mange réellement : les aliments les plus journalisés."""
    span = max(1, min(days, 365))
    with db() as c:
        rows = c.execute(
            """SELECT label, COUNT(*) n, AVG(grams) g, AVG(kcal) k, AVG(protein) p,
                      AVG(carbs) cb, AVG(fat) f, AVG(fiber) fb
               FROM food_log WHERE day >= date('now', ?)
               GROUP BY label ORDER BY n DESC, label LIMIT ?""",
            (f"-{span} days", max(1, min(limit, 40))),
        ).fetchall()
    return [{"name": r["label"], "count": r["n"],
             "grams": round(r["g"] or 0), "kcal": round((r["k"] or 0), 1),
             "protein": round((r["p"] or 0), 1), "carbs": round((r["cb"] or 0), 1),
             "fat": round((r["f"] or 0), 1), "fiber": round((r["fb"] or 0), 1),
             "source": "history"} for r in rows]


@app.get("/api/weight")
def weight_list(days: int = 365) -> dict:
    with db() as c:
        rows = c.execute(
            "SELECT day, kg FROM weight_log WHERE day >= date('now', ?) ORDER BY day",
            (f"-{max(1, min(days, 3650))} days",),
        ).fetchall()
    points = [{"date": r["day"], "kg": r["kg"]} for r in rows]
    trend = None
    if len(points) >= 2:
        trend = round(points[-1]["kg"] - points[0]["kg"], 1)
    return {
        "points": points,
        "latest": points[-1] if points else None,
        "start": points[0] if points else None,
        "delta": trend,
    }


@app.delete("/api/weight/{entry_day}")
def weight_delete(entry_day: str) -> dict:
    with db() as c:
        c.execute("DELETE FROM weight_log WHERE day=?", (entry_day,))
    return {"ok": True}


@app.get("/api/fasting/stats")
def fasting_stats() -> dict:
    """Séries, record, moyenne récente — les chiffres que les apps de jeûne vendent."""
    with db() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT started_at, ended_at, protocol_hours FROM fasting_sessions "
            "WHERE ended_at IS NOT NULL ORDER BY started_at").fetchall()]
        current = c.execute(
            "SELECT * FROM fasting_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()

    durations: list[float] = []
    days: set[str] = set()
    for r in rows:
        try:
            start = datetime.fromisoformat(r["started_at"])
            end = datetime.fromisoformat(r["ended_at"])
        except Exception:
            continue
        hours = (end - start).total_seconds() / 3600
        if hours <= 0:
            continue
        durations.append(hours)
        days.add(end.date().isoformat())

    today = date.today()
    cursor = today if today.isoformat() in days else today - timedelta(days=1)
    streak = 0
    while cursor.isoformat() in days:
        streak += 1
        cursor -= timedelta(days=1)

    best = run = 0
    previous: Optional[date] = None
    for d in sorted(date.fromisoformat(x) for x in days):
        run = run + 1 if previous and (d - previous).days == 1 else 1
        best = max(best, run)
        previous = d

    week_ago = today - timedelta(days=7)
    week: list[float] = []
    for r in rows:
        try:
            end = datetime.fromisoformat(r["ended_at"])
            start = datetime.fromisoformat(r["started_at"])
        except Exception:
            continue
        if week_ago <= end.date() <= today:
            week.append((end - start).total_seconds() / 3600)

    return {
        "sessions": len(durations),
        "total_hours": round(sum(durations), 1),
        "longest_hours": round(max(durations), 1) if durations else 0,
        "average_hours": round(sum(durations) / len(durations), 1) if durations else 0,
        "average_7d": round(sum(week) / len(week), 1) if week else 0,
        "streak_days": streak,
        "best_streak_days": best,
        "current": dict(current) if current else None,
    }


class FastPatch(BaseModel):
    started_at: Optional[str] = None
    ended_at: Optional[str] = None
    note: Optional[str] = None


@app.patch("/api/fasting/{session_id}")
def fasting_patch(session_id: int, body: FastPatch) -> dict:
    fields, values = [], []
    for name in ("started_at", "ended_at", "note"):
        value = getattr(body, name)
        if value is not None:
            if name != "note":
                value = _validate_start(value)
            fields.append(f"{name}=?")
            values.append(value)
    if not fields:
        raise HTTPException(400, "aucun champ à modifier")
    values.append(session_id)
    with db() as c:
        cur = c.execute(f"UPDATE fasting_sessions SET {', '.join(fields)} WHERE id=?", values)
        if cur.rowcount == 0:
            raise HTTPException(404, "session inconnue")
    return {"ok": True}


@app.delete("/api/fasting/{session_id}")
def fasting_delete(session_id: int) -> dict:
    with db() as c:
        cur = c.execute("DELETE FROM fasting_sessions WHERE id=?", (session_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "session inconnue")
    return {"ok": True}


@app.get("/api/sleep/status")
def sleep_status() -> dict:
    """État de la liaison Sleep as Android, pour la carte de connexion."""
    since = (datetime.now() - timedelta(hours=48)).isoformat(timespec="seconds")
    with db() as c:
        last_event = c.execute("SELECT MAX(received_at) t FROM sleep_events").fetchone()["t"]
        last_night = c.execute("SELECT MAX(night_date) d FROM sleep_nights").fetchone()["d"]
        nights = c.execute("SELECT COUNT(*) n FROM sleep_nights").fetchone()["n"]
        recent = c.execute(
            "SELECT COUNT(*) n FROM sleep_events WHERE received_at >= ?", (since,)
        ).fetchone()["n"]
    return {
        "last_event_at": last_event,
        "events_48h": recent,
        "last_night": last_night,
        "nights": nights,
        "live": bool(recent),
    }


@app.get("/api/update")
def update_check() -> dict:
    """Dernière release GitHub, en cache une heure. Source de vérité pour l'APK."""
    with db() as c:
        cached = c.execute("SELECT v FROM settings WHERE k='update_cache'").fetchone()
    data: dict[str, Any] | None = None
    if cached:
        try:
            blob = json.loads(cached["v"])
            stamp = datetime.fromisoformat(blob["at"])
            if datetime.now().astimezone() - stamp < timedelta(hours=1):
                data = blob["data"]
        except Exception:
            data = None

    if data is None:
        data = {"latest": None, "url": None, "published_at": None}
        try:
            req = urllib.request.Request(
                f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest",
                headers={"Accept": "application/vnd.github+json", "User-Agent": "Vital"},
            )
            with urllib.request.urlopen(req, timeout=8) as r:
                payload = json.load(r)
            tag = (payload.get("tag_name") or "").lstrip("v")
            assets = payload.get("assets") or []
            apk = next((a.get("browser_download_url") for a in assets
                        if str(a.get("name", "")).endswith(".apk")), None)
            data = {"latest": tag or None,
                    "url": apk or payload.get("html_url"),
                    "published_at": payload.get("published_at")}
            with db() as c:
                c.execute("INSERT OR REPLACE INTO settings(k,v) VALUES('update_cache',?)",
                          (json.dumps({"at": now_iso(), "data": data}),))
        except Exception:
            pass

    def parts(v: str) -> tuple[int, ...]:
        try:
            return tuple(int(x) for x in v.split(".")[:3])
        except ValueError:
            return (0,)

    behind = bool(data.get("latest")) and parts(str(data["latest"])) > parts(APP_VERSION)
    return {**data, "current": APP_VERSION, "behind": behind}


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "time": now_iso(), "version": APP_VERSION, "db": str(DB_PATH)}


# ─────────────────────────────── fichiers statiques ───────────────────────────────
@app.get("/manifest.webmanifest")
def manifest() -> FileResponse:
    return FileResponse(STATIC_DIR / "manifest.webmanifest",
                        media_type="application/manifest+json")


@app.get("/sw.js")
def service_worker() -> FileResponse:
    return FileResponse(STATIC_DIR / "sw.js", media_type="application/javascript")


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
