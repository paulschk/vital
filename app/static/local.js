/* Vita local — couche de données autonome.
 *
 * Implémente côté navigateur/WebView le même contrat que l'API FastAPI, pour
 * que l'application fonctionne sans serveur. Les données vivent dans IndexedDB,
 * sur l'appareil. Rien ne sort de la machine sauf demande explicite.
 *
 * Chargé avant app.js ; expose `window.LocalAPI`.
 */
(function () {
  'use strict';

  // Mode autonome uniquement : depuis l'APK (file://) ou explicitement demandé.
  // La version hébergée continue de parler au serveur.
  const localMode = /^file:$/.test(location.protocol) ||
    /(?:^|[?&])local=1(?:&|$)/.test(location.search);
  if (!localMode) return;

  const DB_NAME = 'vital';
  const DB_VERSION = 3;
  const STORES = ['fasting', 'food_log', 'foods', 'meals', 'weight', 'sleep_nights', 'settings', 'offq'];

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('fasting')) {
          const s = db.createObjectStore('fasting', { keyPath: 'id', autoIncrement: true });
          s.createIndex('ended_at', 'ended_at');
        }
        if (!db.objectStoreNames.contains('food_log')) {
          const s = db.createObjectStore('food_log', { keyPath: 'id', autoIncrement: true });
          s.createIndex('day', 'day');
        }
        if (!db.objectStoreNames.contains('foods')) {
          const s = db.createObjectStore('foods', { keyPath: 'id', autoIncrement: true });
          s.createIndex('name', 'name');
        }
        if (!db.objectStoreNames.contains('meals')) db.createObjectStore('meals', { keyPath: 'id', autoIncrement: true });
        if (!db.objectStoreNames.contains('weight')) db.createObjectStore('weight', { keyPath: 'day' });
        if (!db.objectStoreNames.contains('sleep_nights')) db.createObjectStore('sleep_nights', { keyPath: 'night_date' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('offq')) db.createObjectStore('offq', { keyPath: 'q' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function tx(store, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const os = t.objectStore(store);
      let out;
      try {
        out = fn(os);
      } catch (e) {
        reject(e);
        return;
      }
      t.oncomplete = () => resolve(out && out.__req ? out.__req.result : out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const wrap = (req) => ({ __req: req });
  const all = (store) => tx(store, 'readonly', (os) => wrap(os.getAll()));
  const get = (store, key) => tx(store, 'readonly', (os) => wrap(os.get(key)));
  const put = (store, value) => tx(store, 'readwrite', (os) => wrap(os.put(value)));
  const del = (store, key) => tx(store, 'readwrite', (os) => wrap(os.delete(key)));

  /* ─────────────── dates ─────────────── */
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');

  function localISO(d = new Date()) {
    const off = -d.getTimezoneOffset();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
      `${off >= 0 ? '+' : '-'}${pad(off / 60)}:${pad(off % 60)}`;
  }

  const dayOf = (d = new Date()) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  const round1 = (n) => Math.round(n * 10) / 10;

  /* ─────────────── réglages ─────────────── */
  async function setting(k, fallback) {
    const row = await get('settings', k);
    return row ? row.v : fallback;
  }

  async function setSetting(k, v) {
    await put('settings', { k, v });
  }

  const PROTOCOLS = [14, 16, 18, 20, 24];
  const protocolHours = async () => Number(await setting('fasting_protocol', 16)) || 16;

  /* ─────────────── aliments ─────────────── */
  let seeded = false;

  async function seedFoods() {
    if (seeded) return;
    seeded = true;
    const rows = window.SEED_FOODS || [];
    const existing = await all('foods');
    if (existing.length >= rows.length) return;
    const names = new Set(existing.map((f) => (f.name || '').toLowerCase()));
    for (const f of rows) {
      if (names.has(f.name.toLowerCase())) continue;
      await put('foods', {
        name: f.name, brand: null, barcode: null,
        kcal: f.kcal, protein: f.protein, carbs: f.carbs, fat: f.fat, fiber: f.fiber,
        source: 'local',
      });
    }
  }

  const norm = (s) => String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  /* Repli réseau : la table locale ne contient que 42 aliments, une recherche
     sur « yaourt » ou « tofu » ne peut pas y répondre. On interroge alors
     OpenFoodFacts, avec un cache mémoire par requête. */
  const offCache = new Map();
  let offBlockedUntil = 0;
  let offLastError = null;   // 'timeout' | 'quota' | 'reseau'

  /* Le cache mémoire mourait à chaque relance de l'app : les mêmes recherches
     repartaient donc vers OpenFoodFacts et consommaient son quota (10 requêtes
     par minute jusqu'au 503). Celui-ci survit dans la base locale. */
  const OFF_TTL = 14 * 24 * 3600_000;        // réponse pleine
  const OFF_TTL_EMPTY = 24 * 3600_000;       // recherche sans résultat

  async function offStored(key) {
    try {
      const row = await get('offq', key);
      if (!row || !Array.isArray(row.rows)) return null;
      const ttl = row.rows.length ? OFF_TTL : OFF_TTL_EMPTY;
      return Date.now() - row.at > ttl ? null : row.rows;
    } catch (e) {
      return null;
    }
  }

  function offRemember(key, rows) {
    put('offq', { q: key, at: Date.now(), rows }).catch(() => {});
  }

  async function offSearch(q, limit) {
    const key = norm(q);
    if (offCache.has(key)) return offCache.get(key);
    const stored = await offStored(key);
    if (stored) {
      offCache.set(key, stored);
      return stored;
    }
    // Le moteur peut limiter : après un 503, on se met en retrait une minute
    // au lieu de marteler le service.
    if (Date.now() < offBlockedUntil) return [];
    try {
      /* Search-a-licious est le moteur que l'éditeur recommande désormais.
         L'ancien `cgi/search.pl` exige maintenant un compte : il répond une page
         « réservée aux utilisateurs avec un compte Open Food Facts » en 60 ms, ce
         que l'app prenait pour un dépassement de quota. Celui-ci répond en 80 ms,
         comprend les accents, et autorise l'origine de l'app (CORS). */
      const params = new URLSearchParams({
        q: q,
        page_size: String(Math.max(5, Math.min(limit, 20))),
        fields: 'code,product_name,brands,quantity,serving_size,nutriments',
      });
      const res = await fetch(`https://search.openfoodfacts.org/search?${params}`,
        {
          headers: { Accept: 'application/json' },
          // Sans plafond, une recherche inconnue fige l'interface plusieurs secondes.
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
            ? AbortSignal.timeout(5000) : undefined,
        });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.text();
      // Une page HTML à la place du JSON = blocage ou quota, jamais un résultat.
      if (body.trim().startsWith('<')) throw new Error('503');
      const data = JSON.parse(body);
      offLastError = null;
      /* `brands` arrive sous la forme ["xx:Marque"] : le préfixe est la langue. */
      const brandOf = (b) => {
        const first = Array.isArray(b) ? b[0] : b;
        return String(first || '').replace(/^[a-z]{2}:/i, '').split(',')[0].trim().slice(0, 60) || null;
      };
      const rows = (data.hits || []).map((p) => {
        const n = p.nutriments || {};
        const kcal = n['energy-kcal_100g'] != null
          ? Number(n['energy-kcal_100g'])
          : (n.energy_100g ? Number(n.energy_100g) / 4.184 : null);
        const name = String(p.product_name || '').trim();
        if (!name || kcal == null) return null;
        return {
          name: name.slice(0, 120),
          brand: brandOf(p.brands),
          barcode: p.code || null,
          kcal: Math.round(kcal),
          protein: n.proteins_100g != null ? Number(n.proteins_100g) : null,
          carbs: n.carbohydrates_100g != null ? Number(n.carbohydrates_100g) : null,
          fat: n.fat_100g != null ? Number(n.fat_100g) : null,
          fiber: n.fiber_100g != null ? Number(n.fiber_100g) : null,
          qty: p.quantity || p.serving_size || null,
          source: 'off',
        };
      }).filter(Boolean);
      offCache.set(key, rows);
      offRemember(key, rows);
      offLastError = null;
      return rows;
    } catch (e) {
      /* Trois pannes très différentes, et l'utilisateur n'a pas le même geste
         pour chacune : un dépassement du plafond de 3,5 s se retente aussitôt,
         un 503 de quota demande d'attendre une minute, une absence de réseau
         demande d'en sortir. On ne les confond plus — et on ne met plus l'échec
         en cache : une recherche ratée doit pouvoir réussir à la suivante. */
      const name = String((e && e.name) || '');
      const msg = String((e && e.message) || '');
      offLastError = (name === 'TimeoutError' || name === 'AbortError')
        ? 'timeout'
        : (msg === '503' ? 'quota' : 'reseau');
      if (offLastError === 'quota') offBlockedUntil = Date.now() + 60_000;
      return [];
    }
  }

  async function searchFoods(q, limit, net) {
    await seedFoods();
    const max = limit || 30;
    const words = norm(q).split(/\s+/).filter((w) => w.length > 2);
    const rows = await all('foods');

    // Correspondance par mots, pas par phrase : « soupe de lentille » doit
    // trouver « Soupe de lentilles » alors que la phrase exacte n'existe pas.
    const matches = (f) => {
      const hay = norm(`${f.name} ${f.brand || ''}`);
      if (!words.length) return true;
      return words.every((w) => hay.split(/[^a-z0-9]+/).some((tok) => tok.startsWith(w)));
    };
    const local = words.length ? rows.filter(matches) : rows;
    local.sort((a, b) => (a.name || '').length - (b.name || '').length);
    const hits = local.slice(0, max).map((f) => ({ ...f, source: 'local' }));

    /* Un seul résultat local suffit : on n'attend pas le réseau pour l'afficher.
       Et sans appui explicite sur le bouton (`net`), on ne touche pas au réseau du
       tout : chaque préfixe tapé serait une requête, dix par minute au mieux. */
    if (hits.length >= 1 || navigator.onLine === false || !net) return hits;

    const remote = await offSearch(q, max);
    const seen = new Set(hits.map((f) => norm(f.name)));
    for (const item of remote) {
      if (hits.length >= max) break;
      if (seen.has(norm(item.name))) continue;
      seen.add(norm(item.name));
      hits.push(item);
    }
    return hits;
  }

  /* ─────────────── jeûne ─────────────── */
  async function fastingRows() {
    const rows = await all('fasting');
    return rows.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  }

  async function currentFast() {
    const rows = await all('fasting');
    const open = rows.filter((f) => !f.ended_at);
    return open.length ? open.sort((a, b) => b.id - a.id)[0] : null;
  }

  async function fastingState() {
    const proto = await protocolHours();
    const rows = await all('fasting');
    const current = rows.filter((s) => !s.ended_at).sort((a, b) => b.id - a.id)[0] || null;
    const history = rows.filter((s) => s.ended_at)
      .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
      .slice(0, 20);
    return { protocol_hours: proto, protocols: PROTOCOLS, current: current || null, history };
  }

  async function fastingStats() {
    const rows = (await all('fasting')).filter((r) => r.ended_at);
    const durations = [];
    const days = new Set();
    const week = [];
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const weekAgo = new Date(today.getTime() - 7 * 864e5);

    for (const r of rows) {
      const start = new Date(r.started_at);
      const end = new Date(r.ended_at);
      if (isNaN(start) || isNaN(end)) continue;
      const hours = (end - start) / 36e5;
      if (hours <= 0) continue;
      durations.push(hours);
      const endDay = new Date(end); endDay.setHours(0, 0, 0, 0);
      days.add(dayOf(endDay));
      if (endDay >= weekAgo && endDay <= today) week.push(hours);
    }

    let cursor = new Date(today);
    if (!days.has(dayOf(cursor))) cursor = new Date(today.getTime() - 864e5);
    let streak = 0;
    while (days.has(dayOf(cursor))) { streak += 1; cursor = new Date(cursor.getTime() - 864e5); }

    let best = 0, run = 0, previous = null;
    for (const d of [...days].sort()) {
      const cur = new Date(d + 'T00:00:00');
      run = previous && (cur - previous) === 864e5 ? run + 1 : 1;
      best = Math.max(best, run);
      previous = cur;
    }

    const sum = durations.reduce((a, b) => a + b, 0);
    return {
      sessions: durations.length,
      total_hours: round1(sum),
      longest_hours: durations.length ? round1(Math.max(...durations)) : 0,
      average_hours: durations.length ? round1(sum / durations.length) : 0,
      average_7d: week.length ? round1(week.reduce((a, b) => a + b, 0) / week.length) : 0,
      streak_days: streak,
      best_streak_days: best,
      current: await currentFast(),
    };
  }

  /* Notification persistante (minuteur + phase) et alerte de fin. */
  async function syncFastNotification() {
    const bridge = window.VitalNative;
    if (!bridge) return;
    try {
      const cur = await currentFast();
      if (!cur) {
        if (bridge.fastStop) bridge.fastStop();
        else if (bridge.cancelFast) bridge.cancelFast();
        return;
      }
      const start = new Date(cur.started_at).getTime();
      const proto = Number(cur.protocol_hours) || 16;
      const target = start + proto * 36e5;

      if (bridge.fastStart) bridge.fastStart(String(start), String(proto));

      if (target <= Date.now()) return;
      if (bridge.scheduleFast) {
        bridge.scheduleFast(
          String(target),
          "Jeûne terminé",
          "Objectif de " + proto + " h atteint — fenêtre alimentaire ouverte.",
        );
      }
    } catch (e) { /* ignore */ }
  }

  /* ─────────────── journal ─────────────── */
  async function logDay(day) {
    const d = day || dayOf();
    const rows = (await all('food_log')).filter((e) => e.day === d)
      .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const totals = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
    for (const e of rows) for (const k of Object.keys(totals)) totals[k] += Number(e[k]) || 0;
    for (const k of Object.keys(totals)) totals[k] = round1(totals[k]);
    return { day: d, entries: rows, totals };
  }

  /* ─────────────── décodage des phases ─────────────── */
  /* Sleep as Android horodate ses transitions dans la colonne `events` :
     DEEP_START / DEEP_END / LIGHT_START / REM_START / AWAKE_START… L'encodage
     exact varie selon la version, donc on essaie plusieurs écritures :
       - étiquette puis horodatage (DEEP_START-1734000000000)
       - horodatage puis étiquette (1734000000000,DEEP_START)
       - JSON (label/label + timestamp/time)
     Le premier passage qui trouve des transitions gagne. */
  const PHASE_WORD = /^[A-Za-z_]{3,24}$/;

  function normPhase(word) {
    const w = word.toUpperCase();
    if (w.startsWith('REM')) return 'rem';
    if (w.startsWith('DEEP')) return 'deep';
    if (w.startsWith('LIGHT')) return 'light';
    if (w.startsWith('AWAKE') || w.startsWith('AWAKEN')) return 'awake';
    if (w.startsWith('BROKEN') || w.startsWith('SNOOZE')) return 'broken';
    return null;
  }

  /** Nombre de couples début/fin cohérents — sert à choisir le bon sens de lecture. */
  function decodeScore(events) {
    const starts = {}, ends = {};
    for (const e of events) {
      const bag = e.edge === 'START' ? starts : ends;
      (bag[e.phase] = bag[e.phase] || []).push(e.at);
    }
    let ok = 0;
    for (const phase of Object.keys(starts)) {
      const s = starts[phase].sort((a, b) => a - b);
      const t = (ends[phase] || []).sort((a, b) => a - b);
      for (let i = 0; i < Math.min(s.length, t.length); i += 1) if (t[i] > s[i]) ok += 1;
    }
    return ok;
  }

  function fromTokens(raw) {
    const a = scanLabelFirst(raw);
    const b = scanTimestampFirst(raw);
    // Les deux sens sont tentés : celui qui produit le plus de couples début/fin
    // cohérents gagne. Une simple préférence pour le premier casse les encodages
    // où l'horodatage précède l'étiquette.
    return decodeScore(b) > decodeScore(a) ? b : a;
  }

  function scanLabelFirst(raw) {
    const out = [];
    // Le jeton doit accepter l'underscore : sans lui, « DEEP_START » se coupait
    // en « DEEP » et le nombre n'était jamais atteint.
    const re = /([A-Za-z_]{3,24})[\s_:;,.|\\-]{0,40}?(\d{10,13})/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const edge = /START|END/i.exec(m[1]);
      const phase = normPhase(m[1]);
      if (!phase || !edge) continue;
      let ts = Number(m[2]);
      if (ts < 1e11) ts *= 1000;
      out.push({ phase, edge: edge[0].toUpperCase(), at: ts });
    }
    return out;
  }

  function scanTimestampFirst(raw) {
    const out = [];
    const re = /(\d{10,13})[\s_:;,.|\\-]{0,10}?([A-Za-z_]{3,24})/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const edge = /START|END/i.exec(m[2]);
      const phase = normPhase(m[2]);
      if (!phase || !edge) continue;
      let ts = Number(m[1]);
      if (ts < 1e11) ts *= 1000;
      out.push({ phase, edge: edge[0].toUpperCase(), at: ts });
    }
    return out;
  }

  function fromJson(raw) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { return []; }
    const out = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const label = node.label || node.name || node.event || node.type;
      const at = node.timestamp || node.time || node.ts || node.at;
      if (typeof label === 'string' && at != null) {
        const phase = normPhase(label);
        const edge = /START|END/i.exec(label);
        if (phase && edge) {
          let ts = Number(at);
          if (ts < 1e11) ts *= 1000;
          out.push({ phase, edge: edge[0].toUpperCase(), at: ts });
        }
      }
      Object.values(node).forEach(walk);
    };
    walk(data);
    return out;
  }

  function decodePhaseEvents(raw) {
    if (!raw || typeof raw !== 'string') return [];
    let out = [];
    if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) out = fromJson(raw);
    if (!out.length) out = fromTokens(raw);
    out.sort((a, b) => a.at - b.at);
    // Dédoublonne les doubles détections des deux passes.
    const seen = new Set();
    return out.filter((e) => {
      const k = `${e.phase}|${e.edge}|${e.at}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  /** Transforme les transitions en segments continus. */
  function buildSegments(events, start, end) {
    if (!events.length) return [];
    const open = {};
    const segs = [];
    for (const e of events) {
      if (e.edge === 'START') {
        open[e.phase] = e.at;
      } else if (open[e.phase] != null) {
        const from = open[e.phase];
        delete open[e.phase];
        if (e.at > from) segs.push({ from, to: e.at, stage: e.phase });
      }
    }
    for (const [phase, from] of Object.entries(open)) {
      if (end > from) segs.push({ from, to: end, stage: phase });
    }
    segs.sort((a, b) => a.from - b.from);
    return segs.filter((s) => s.stage !== 'broken');
  }

  function minutesByStage(segs) {
    const out = { deep: 0, light: 0, rem: 0, awake: 0 };
    for (const s of segs) {
      if (out[s.stage] == null) continue;
      out[s.stage] += Math.round((s.to - s.from) / 60000);
    }
    return out;
  }

  /* ─────────────── sommeil ─────────────── */
  let sleepSynced = false;
  let sleepError = null;

  async function syncSleep(force) {
    if (sleepSynced && !force) return;
    sleepSynced = true;
    const bridge = window.VitalSaa;
    if (!bridge || !bridge.list) { sleepError = null; return; }
    let parsed;
    try {
      const since = Date.now() - 400 * 864e5;
      parsed = JSON.parse(bridge.list(String(since)) || '[]');
    } catch (e) {
      sleepError = 'réponse illisible du pont sommeil';
      return;
    }
    // Le pont renvoie un objet {error, detail} quand il ne peut pas lire : on
    // remonte la cause au lieu de la confondre avec « zéro nuit ».
    if (!Array.isArray(parsed)) {
      sleepError = parsed && parsed.error
        ? `${parsed.error}${parsed.detail ? ' — ' + parsed.detail : ''}`
        : 'lecture impossible';
      return;
    }
    sleepError = null;
    const raw = parsed;

    for (const r of raw) {
      if (!r || !r.start || !r.to) continue;
      const startMs = Number(r.start);
      const endMs = Number(r.to);
      if (!isFinite(startMs) || !isFinite(endMs) || endMs <= startMs) continue;

      const start = new Date(startMs);
      const end = new Date(endMs);
      const nightDate = dayOf(end);
      const duration = Math.round((endMs - startMs) / 60000);

      // Phases : le pont décode déjà le blob binaire de SAA. Le décodeur texte
      // reste en secours pour les versions qui exposent des étiquettes ASCII.
      let events = [];
      if (Array.isArray(r.phaseEvents) && r.phaseEvents.length) {
        events = r.phaseEvents.map((e) => ({
          phase: String(e.label).split('_')[0].toLowerCase(),
          edge: String(e.label).endsWith('_START') ? 'START' : 'END',
          at: Number(e.t),
        })).sort((a, b) => a.at - b.at);
      }
      if (!events.length) events = decodePhaseEvents(r.events);
      if (!events.length && typeof r.recordFullData === 'string') {
        events = decodePhaseEvents(r.recordFullData);
      }
      const segments = buildSegments(events, startMs, endMs);
      const stages = minutesByStage(segments);

      const eff = r.efficiency != null
        ? Number(r.efficiency)
        : (typeof r.quality === 'number' && r.quality <= 1 ? Math.round(r.quality * 100) : null);

      await put('sleep_nights', {
        night_date: nightDate,
        started_at: localISO(start),
        ended_at: localISO(end),
        duration_min: duration,
        deep_min: segments.length ? stages.deep : null,
        light_min: segments.length ? stages.light : null,
        rem_min: segments.length ? stages.rem : null,
        awake_min: segments.length ? stages.awake : null,
        efficiency: eff,
        hr_avg: r.hrAvg != null ? Number(r.hrAvg) : null,
        comment: r.comment || null,
        quality: typeof r.quality === 'number' ? Number(r.quality) : null,
        noise: r.noiseLevel != null ? Number(r.noiseLevel) : null,
        snore_sec: r.snore != null && r.snore >= 0 ? Number(r.snore) : null,
        cycles: r.cycles != null && r.cycles > 0 ? Number(r.cycles) : null,
        segments,
        stages_found: events.length,
        raw_json: null,
      });
    }
  }

  async function sleepList(limit) {
    await syncSleep();
    const rows = (await all('sleep_nights'))
      .sort((a, b) => String(b.night_date).localeCompare(String(a.night_date)));
    return rows.slice(0, limit || 30);
  }

  async function sleepStats(days) {
    await syncSleep();
    const span = days || 14;
    const since = dayOf(new Date(Date.now() - span * 864e5));
    const rows = (await all('sleep_nights')).filter((r) => r.night_date >= since)
      .sort((a, b) => String(a.night_date).localeCompare(String(b.night_date)));
    if (!rows.length) {
      return { nights: 0, avg_duration: null, avg_efficiency: null, avg_deep: null, avg_rem: null, series: [] };
    }
    const n = rows.length;
    const effs = rows.filter((r) => r.efficiency != null).map((r) => r.efficiency);
    return {
      nights: n,
      avg_duration: Math.round(rows.reduce((a, r) => a + (r.duration_min || 0), 0) / n),
      avg_efficiency: effs.length ? round1(effs.reduce((a, b) => a + b, 0) / effs.length) : null,
      avg_deep: Math.round(rows.reduce((a, r) => a + (r.deep_min || 0), 0) / n) || null,
      avg_rem: Math.round(rows.reduce((a, r) => a + (r.rem_min || 0), 0) / n) || null,
      series: rows,
    };
  }

  async function sleepStatus() {
    await syncSleep();
    const rows = await all('sleep_nights');
    const last = rows.map((r) => r.night_date).sort().pop() || null;
    return {
      last_event_at: null,
      events_48h: 0,
      last_night: last,
      nights: rows.length,
      live: false,
      local: true,
      error: sleepError,
      permission: (window.VitalNative && window.VitalNative.sleepPermission)
        ? window.VitalNative.sleepPermission() : null,
    };
  }

  async function sleepNight(date) {
    await syncSleep();
    const night = await get('sleep_nights', date);
    if (!night) throw new Error('nuit inconnue');
    const segs = Array.isArray(night.segments) ? night.segments : [];
    const stages = minutesByStage(segs);
    return {
      night,
      segments: segs,
      stage_minutes: {
        deep: night.deep_min ?? stages.deep,
        light: night.light_min ?? stages.light,
        rem: night.rem_min ?? stages.rem,
        awake: night.awake_min ?? stages.awake,
      },
      sensors: { hr: null, spo2: null },
      extra: {
        // `quality` est une fraction 0–1 ; la note SAA est une note 0–5 saisie
        // par l'utilisateur, absente du provider : ne pas les confondre.
        rating: null,
        noise: night.noise,
        snore_sec: night.snore_sec,
        cycles: night.cycles,
        tags: [],
        timezone: null,
      },
      events: [],
    };
  }

  /* ─────────────── poids ─────────────── */
  async function weightList(days) {
    const span = days || 365;
    const since = dayOf(new Date(Date.now() - span * 864e5));
    const rows = (await all('weight')).filter((p) => p.day >= since)
      .sort((a, b) => String(a.day).localeCompare(String(b.day)));
    const points = rows.map((p) => ({ date: p.day, kg: p.kg }));
    return {
      points,
      latest: points.length ? points[points.length - 1] : null,
      start: points.length ? points[0] : null,
      delta: points.length >= 2 ? round1(points[points.length - 1].kg - points[0].kg) : null,
    };
  }

  /* ─────────────── répartition ─────────────── */
  function err(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
  }

  const routes = [];
  const route = (method, pattern, fn) => routes.push({ method, pattern, fn });

  route('GET', /^\/api\/health$/, async () => ({
    ok: true, time: localISO(), version: 'local', db: 'indexeddb',
  }));

  /* jeûne */
  route('GET', /^\/api\/fasting$/, fastingState);
  route('GET', /^\/api\/fasting\/stats$/, fastingStats);
  route('POST', /^\/api\/fasting\/start$/, async (m, q, body) => {
    const open = await currentFast();
    if (open) throw err(409, 'Un jeûne est déjà en cours');
    const proto = Number(body.protocol_hours) || (await protocolHours());
    await put('fasting', {
      started_at: body.started_at ? localISO(new Date(body.started_at)) : localISO(),
      ended_at: null, protocol_hours: proto, note: body.note || null,
    });
    await syncFastNotification();
    return { ok: true };
  });
  route('POST', /^\/api\/fasting\/stop$/, async () => {
    const open = await currentFast();
    if (!open) throw err(409, 'Aucun jeûne en cours');
    open.ended_at = localISO();
    await put('fasting', open);
    await syncFastNotification();
    return { ok: true };
  });
  route('POST', /^\/api\/fasting\/protocol$/, async (m, q, body) => {
    const h = Number(body.protocol_hours);
    if (!(h >= 4 && h <= 48)) throw err(400, 'objectif attendu entre 4 et 48 heures');
    await setSetting('fasting_protocol', h);
    await syncFastNotification();
    return { ok: true, protocol_hours: h };
  });
  route('PATCH', /^\/api\/fasting\/(\d+)$/, async (m, q, body, groups) => {
    const id = Number(groups[0]);
    const row = await get('fasting', id);
    if (!row) throw err(404, 'jeûne inconnu');
    if (body.started_at) row.started_at = localISO(new Date(body.started_at));
    if (body.ended_at) row.ended_at = localISO(new Date(body.ended_at));
    if (body.note !== undefined) row.note = body.note;
    await put('fasting', row);
    await syncFastNotification();
    return { ok: true };
  });
  route('DELETE', /^\/api\/fasting\/(\d+)$/, async (m, q, body, groups) => {
    await del('fasting', Number(groups[0]));
    await syncFastNotification();
    return { ok: true };
  });

  /* aliments */
  route('GET', /^\/api\/foods$/, async (m, q) => searchFoods(q.get('q') || '', Number(q.get('limit')) || 30));
  route('GET', /^\/api\/foods\/search$/, async (m, q) => {
    const rows = await searchFoods(q.get('q') || '', Number(q.get('limit')) || 20, q.get('off') === '1');
    if (!rows.length && offLastError) {
      throw err(503, offLastError === 'timeout'
        ? 'Open Food Facts n’a pas répondu dans les 3,5 s — réessaie.'
        : offLastError === 'quota'
          ? 'Open Food Facts refuse la recherche pour l’instant — réessaie dans une minute.'
          : 'Pas de réseau pour interroger Open Food Facts.');
    }
    return rows;
  });
  route('GET', /^\/api\/foods\/barcode\/([^/]+)$/, async (m, q, body, groups) => {
    const code = decodeURIComponent(groups[0]);
    const rows = await all('foods');
    const hit = rows.find((f) => f.barcode === code);
    if (hit) return hit;

    // Pas en local : on demande le produit à OpenFoodFacts par son code.
    try {
      const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`,
        {
          headers: { Accept: 'application/json' },
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
            ? AbortSignal.timeout(6000) : undefined,
        });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const p = data.product;
      if (!p) throw new Error('produit inconnu');
      const n = p.nutriments || {};
      const kcal = n['energy-kcal_100g'] != null ? Number(n['energy-kcal_100g']) : null;
      if (kcal == null) throw new Error('valeurs nutritionnelles absentes');
      const row = {
        name: String(p.product_name || `Produit ${code}`).slice(0, 120),
        brand: (String(p.brands || '').split(',')[0] || '').slice(0, 60) || null,
        barcode: code,
        kcal: Math.round(kcal),
        protein: n.proteins_100g != null ? Number(n.proteins_100g) : null,
        carbs: n.carbohydrates_100g != null ? Number(n.carbohydrates_100g) : null,
        fat: n.fat_100g != null ? Number(n.fat_100g) : null,
        fiber: n.fiber_100g != null ? Number(n.fiber_100g) : null,
        qty: p.quantity || null,
        source: 'off',
      };
      await put('foods', row);
      return row;
    } catch (e) {
      const n = String((e && e.name) || '');
      if (n === 'TimeoutError' || n === 'AbortError') {
        throw err(504, 'Open Food Facts n’a pas répondu à temps — réessaie.');
      }
      throw err(404, 'produit introuvable hors ligne');
    }
  });
  route('POST', /^\/api\/foods$/, async (m, q, body) => {
    const row = {
      name: body.name, brand: body.brand || null, barcode: body.barcode || null,
      kcal: body.kcal, protein: body.protein, carbs: body.carbs, fat: body.fat,
      fiber: body.fiber, source: 'local',
    };
    await put('foods', row);
    return { ok: true, ...row };
  });

  /* journal */
  route('GET', /^\/api\/log$/, async (m, q) => logDay(q.get('day')));
  route('POST', /^\/api\/log$/, async (m, q, body) => {
    const day = body.day || dayOf();
    const grams = Number(body.grams) || 100;
    let kcal = body.kcal, protein = body.protein, carbs = body.carbs, fat = body.fat, fiber = body.fiber;

    /* Un aliment trouvé sur Open Food Facts n'a pas d'identifiant local : il
       n'arrive qu'avec son code-barres. Le serveur résolvait ce cas, l'app
       locale non — d'où « macros ou aliment requis » sur une quantité
       personnalisée alors que les valeurs étaient connues de la recherche. */
    if (body.food_id == null && body.off_code && kcal == null) {
      const code = String(body.off_code);
      let f = (await all('foods')).find((x) => x.barcode === code) || null;
      if (!f) {
        try {
          const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`,
            {
              headers: { Accept: 'application/json' },
              signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
                ? AbortSignal.timeout(6000) : undefined,
            });
          if (!res.ok) throw new Error(String(res.status));
          const data = await res.json();
          const p = data && data.product;
          const n = (p && p.nutriments) || {};
          const k = n['energy-kcal_100g'] != null
            ? Number(n['energy-kcal_100g'])
            : (n.energy_100g ? Number(n.energy_100g) / 4.184 : null);
          if (!p || k == null) throw new Error('valeurs absentes');
          f = {
            name: String(p.product_name || `Produit ${code}`).slice(0, 120),
            brand: (String(p.brands || '').split(',')[0] || '').slice(0, 60) || null,
            barcode: code,
            kcal: Math.round(k),
            protein: n.proteins_100g != null ? Number(n.proteins_100g) : null,
            carbs: n.carbohydrates_100g != null ? Number(n.carbohydrates_100g) : null,
            fat: n.fat_100g != null ? Number(n.fat_100g) : null,
            fiber: n.fiber_100g != null ? Number(n.fiber_100g) : null,
            qty: p.quantity || null,
            source: 'off',
          };
          f.id = await put('foods', f);
        } catch (e) {
          throw err(404, 'produit introuvable hors ligne — ajoute-le par son nom');
        }
      }
      body.food_id = f.id;
    }

    if (body.food_id != null && kcal == null) {
      const f = await get('foods', Number(body.food_id));
      if (!f) throw err(404, 'Aliment inconnu');
      const k = grams / 100;
      kcal = (f.kcal || 0) * k; protein = (f.protein || 0) * k;
      carbs = (f.carbs || 0) * k; fat = (f.fat || 0) * k; fiber = (f.fiber || 0) * k;
    }
    if (kcal == null) throw err(400, 'valeurs nutritionnelles inconnues pour cet aliment');
    const meal = ['breakfast', 'lunch', 'dinner', 'snack'].includes(String(body.meal || '').toLowerCase())
      ? String(body.meal).toLowerCase() : 'snack';
    await put('food_log', {
      day, ts: localISO(), label: body.label || 'Aliment',
      food_id: body.food_id ?? null, grams, meal,
      kcal: Number(kcal), protein: Number(protein) || 0, carbs: Number(carbs) || 0,
      fat: Number(fat) || 0, fiber: Number(fiber) || 0,
    });
    return { ok: true, meal };
  });
  route('DELETE', /^\/api\/log\/(\d+)$/, async (m, q, body, groups) => {
    await del('food_log', Number(groups[0]));
    return { ok: true };
  });

  /* poids */
  route('GET', /^\/api\/weight$/, async (m, q) => weightList(Number(q.get('days')) || 365));
  route('POST', /^\/api\/weight$/, async (m, q, body) => {
    const day = body.day || dayOf();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw err(400, 'date attendue au format YYYY-MM-DD');
    if (!(body.kg >= 20 && body.kg <= 400)) throw err(400, 'poids invraisemblable');
    await put('weight', { day, kg: round1(Number(body.kg)), note: body.note || null });
    return { ok: true, day, weight: body.kg };
  });
  route('DELETE', /^\/api\/weight\/([^/]+)$/, async (m, q, body, groups) => {
    await del('weight', decodeURIComponent(groups[0]));
    return { ok: true };
  });

  /* sommeil */
  route('GET', /^\/api\/sleep$/, async (m, q) => sleepList(Number(q.get('limit')) || 30));
  route('GET', /^\/api\/sleep\/stats$/, async (m, q) => sleepStats(Number(q.get('days')) || 14));
  route('GET', /^\/api\/sleep\/status$/, sleepStatus);
  route('GET', /^\/api\/sleep\/night\/([^/]+)$/, async (m, q, body, groups) =>
    sleepNight(decodeURIComponent(groups[0])));


  /* ─────────────── repas enregistrés ─────────────── */
  const mealTotals = (items) => {
    const out = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
    for (const i of items) for (const k of Object.keys(out)) out[k] += Number(i[k]) || 0;
    for (const k of Object.keys(out)) out[k] = round1(out[k]);
    return out;
  };

  route('GET', /^\/api\/meals$/, async () => {
    const rows = await all('meals');
    return rows
      .map((m) => ({ ...m, totals: mealTotals(m.items || []) }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'fr'));
  });

  route('POST', /^\/api\/meals$/, async (m, q, body) => {
    const name = String(body.name || '').trim();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!name || !items.length) throw err(400, 'nom et au moins un aliment requis');
    const db = await openDb();
    const id = await new Promise((resolve, reject) => {
      const t = db.transaction('meals', 'readwrite');
      const req = t.objectStore('meals').add({ name: name.slice(0, 80), items, created_at: localISO() });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return { ok: true, id };
  });

  route('PATCH', /^\/api\/meals\/(\d+)$/, async (m, q, body, groups) => {
    const id = Number(groups[0]);
    const row = await get('meals', id);
    if (!row) throw err(404, 'repas inconnu');
    if (body.name) row.name = String(body.name).slice(0, 80);
    if (Array.isArray(body.items)) row.items = body.items;
    await put('meals', row);
    return { ok: true };
  });

  route('DELETE', /^\/api\/meals\/(\d+)$/, async (m, q, body, groups) => {
    await del('meals', Number(groups[0]));
    return { ok: true };
  });

  route('POST', /^\/api\/meals\/(\d+)\/log$/, async (m, q, body, groups) => {
    const row = await get('meals', Number(groups[0]));
    if (!row) throw err(404, 'repas inconnu');
    const day = (body && body.day) || dayOf();
    const slot = ['breakfast', 'lunch', 'dinner', 'snack'].includes(String(body && body.slot))
      ? String(body.slot) : 'lunch';
    const now = localISO();
    for (const i of row.items || []) {
      await put('food_log', {
        day, ts: now, label: i.label || 'Aliment', food_id: i.food_id ?? null,
        grams: Number(i.grams) || 100, meal: slot,
        kcal: Number(i.kcal) || 0, protein: Number(i.protein) || 0,
        carbs: Number(i.carbs) || 0, fat: Number(i.fat) || 0, fiber: Number(i.fiber) || 0,
      });
    }
    return { ok: true, added: (row.items || []).length, meal: slot };
  });

  /* Ce que l'utilisateur mange réellement : fréquence dans le journal. */
  route('GET', /^\/api\/foods\/frequent$/, async (m, q) => {
    const days = Number(q.get('days')) || 60;
    const limit = Math.min(Number(q.get('limit')) || 12, 40);
    const since = Date.now() - days * 864e5;
    const entries = (await all('food_log')).filter((e) => {
      const t = new Date(e.ts || `${e.day}T12:00:00`).getTime();
      return t >= since;
    });
    const agg = new Map();
    for (const e of entries) {
      const key = (e.label || '').toLowerCase();
      if (!key) continue;
      const cur = agg.get(key) || { name: e.label, count: 0, grams: 0, kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
      cur.count += 1;
      for (const k of ['grams', 'kcal', 'protein', 'carbs', 'fat', 'fiber']) cur[k] += Number(e[k]) || 0;
      agg.set(key, cur);
    }
    return [...agg.values()]
      .map((x) => ({
        name: x.name, count: x.count,
        grams: Math.round(x.grams / x.count), kcal: round1(x.kcal / x.count),
        protein: round1(x.protein / x.count), carbs: round1(x.carbs / x.count),
        fat: round1(x.fat / x.count), fiber: round1(x.fiber / x.count),
        source: 'history',
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, limit);
  });


  /* mise à jour : interrogée directement depuis GitHub, sans serveur */
  route('GET', /^\/api\/update$/, async () => {
    const current = (window.VitalNative && window.VitalNative.appVersion)
      ? String(window.VitalNative.appVersion()) : 'local';
    try {
      const r = await fetch(`https://api.github.com/repos/${window.GITHUB_REPO || 'paulschk/vital'}/releases/latest`,
        { headers: { Accept: 'application/vnd.github+json' } });
      if (!r.ok) throw new Error(String(r.status));
      const rel = await r.json();
      const latest = String(rel.tag_name || '').replace(/^v/, '') || null;
      const asset = (rel.assets || []).find((a) => /\.apk$/i.test(a.name));
      return {
        latest,
        url: asset ? asset.browser_download_url : rel.html_url,
        apk_url: asset ? asset.browser_download_url : null,
        published_at: rel.published_at || null,
        current,
        behind: !!(latest && latest !== current),
        local: true,
      };
    } catch (e) {
      return { latest: null, url: null, published_at: null, current, behind: false, local: true };
    }
  });

  /* ─────────────── sauvegarde / restauration ─────────────── */
  async function dumpAll() {
    const out = {};
    for (const s of STORES) out[s] = await all(s);
    return { app: 'vital', schema: 1, exported_at: localISO(), data: out };
  }

  async function restoreAll(payload) {
    const data = payload && payload.data ? payload.data : payload;
    if (!data || typeof data !== 'object') throw err(400, 'fichier illisible');
    for (const s of STORES) {
      const rows = Array.isArray(data[s]) ? data[s] : [];
      for (const r of rows) {
        try { await put(s, r); } catch (e) { /* ligne invalide : on continue */ }
      }
    }
  }

  async function clearAll() {
    for (const s of STORES) await tx(s, 'readwrite', (os) => wrap(os.clear()));
    seeded = false;
    sleepSynced = false;
  }

  async function counts() {
    return {
      fasting: (await all('fasting')).length,
      log: (await all('food_log')).length,
      foods: (await all('foods')).length,
      nights: (await all('sleep_nights')).length,
      weight: (await all('weight')).length,
    };
  }

  async function sleepDiagnostics() {
    const out = { permission: null, columns: [], rows: 0, phasesDecoded: 0, samples: {} };
    if (window.VitalSaa && window.VitalSaa.status) {
      try {
        const st = JSON.parse(window.VitalSaa.status());
        out.permission = st.granted;
        out.columns = st.columns || [];
      } catch (e) { /* ignore */ }
    }
    const rows = await all('sleep_nights');
    out.rows = rows.length;
    out.phasesDecoded = rows.reduce((a, r) => a + (r.stages_found || 0), 0);
    if (window.VitalSaa && window.VitalSaa.list) {
      try {
        const arr = JSON.parse(window.VitalSaa.list(String(Date.now() - 60 * 864e5)) || '[]');
        // La dernière nuit peut être une entrée manuelle sans phases : on prend
        // le plus récent enregistrement qui porte réellement des données.
        const withData = arr.filter((r) => r && (r.events || r.eventLabels || r.recordData || r.recordFullData));
        const rec = withData.length ? withData[withData.length - 1] : (arr[arr.length - 1] || null);
        if (rec) {
          out.types = rec.types || {};
          for (const key of ['events', 'eventLabels', 'recordData', 'recordFullData', 'comment']) {
            const v = rec[key];
            if (v == null) continue;
            out.samples[key] = {
              len: String(v).length,
              head: String(v).slice(0, 240),
              decoded: decodePhaseEvents(String(v)).length,
            };
          }
        }
      } catch (e) { out.samples.error = String(e); }
    }
    return out;
  }

  async function handle(method, path, body) {
    const url = new URL(path, 'http://local.invalid');
    const q = url.searchParams;
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      return r.fn(method, q, body || {}, m.slice(1));
    }
    throw err(404, `route locale inconnue : ${method} ${url.pathname}`);
  }

  window.LocalAPI = {
    handle,
    syncFastNotification,
    syncSleep,
    sleepError: () => sleepError,
    resyncSleep: () => syncSleep(true),
    dump: dumpAll,
    restore: restoreAll,
    clear: clearAll,
    counts,
    sleepDiagnostics,
  };
  window.VITAL_LOCAL = true;

  /* Au démarrage, un jeûne déjà en cours doit avoir sa notification : sans cela
     elle n'apparaît qu'après une action dans l'interface. */
  if (window.VitalNative && window.VitalNative.fastStart) {
    setTimeout(() => { syncFastNotification(); }, 600);
  }

  // Le natif rappelle après la demande de permission Sleep as Android.
  window.__sleepPermissionChanged = (granted) => {
    sleepSynced = false;
    syncSleep(true).then(() => {
      if (typeof window.__vitalRefreshSleep === 'function') window.__vitalRefreshSleep();
    });
  };
})();
