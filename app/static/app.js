/* Vital — logique cliente. Vanilla, sans dépendance. */

const API = '';
const GITHUB_REPO = 'paulschk/vital';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  view: 'home',
  fasting: null,
  today: null,
  timer: null,
  scanStream: null,
  weight: null,
  stats: null,
  sleepStatus: null,
};

/* ─────────────── utilitaires ─────────────── */
const fmtMin = (m) => {
  if (m == null) return '—';
  const h = Math.floor(m / 60), r = Math.round(m % 60);
  return h ? `${h} h ${String(r).padStart(2, '0')}` : `${r} min`;
};
const fmtClock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
};
const frDate = (iso) => {
  const d = new Date(iso + 'T12:00:00');
  return d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Date locale — jamais UTC : à 00 h 30, la journée est déjà celle du jour. */
const localDay = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function api(path, opts = {}) {
  // Mode autonome : la même surface d'appels, servie par IndexedDB.
  if (window.LocalAPI) {
    const method = (opts.method || 'GET').toUpperCase();
    return window.LocalAPI.handle(method, path, opts.body || null);
  }
  const res = await fetch(API + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch {}
    throw new Error(detail);
  }
  return res.status === 204 ? null : res.json();
}

function setRing(el, ratio) {
  const C = 327;
  el.style.strokeDashoffset = String(C - Math.max(0, Math.min(1, ratio)) * C);
}

function toast(msg) {
  const t = document.createElement('div');
  t.textContent = msg;
  Object.assign(t.style, {
    position: 'fixed', left: '50%', bottom: 'calc(84px + env(safe-area-inset-bottom))',
    transform: 'translateX(-50%)', background: '#1f2937', color: '#e0e0e0',
    padding: '10px 18px', borderRadius: '999px', fontSize: '.85rem', zIndex: 200,
    border: '1px solid #374151', maxWidth: '90vw',
  });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

/* ─────────────── thème : accent dynamique ─────────────── */
const SEEDS = [
  { name: 'Bleu',   a: '#3b82f6', d: '#2563eb', s: '#93c5fd' },
  { name: 'Turquoise', a: '#14b8a6', d: '#0d9488', s: '#5eead4' },
  { name: 'Ambre',  a: '#f59e0b', d: '#d97706', s: '#fcd34d' },
  { name: 'Rose',   a: '#f43f5e', d: '#e11d48', s: '#fda4af' },
  { name: 'Violet', a: '#8b5cf6', d: '#7c3aed', s: '#c4b5fd' },
];
const hexA = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
function applySeed(i) {
  const s = SEEDS[i] || SEEDS[0];
  const r = document.documentElement.style;
  r.setProperty('--accent', s.a);
  r.setProperty('--accent-dark', s.d);
  r.setProperty('--accent-soft', s.s);
  r.setProperty('--accent-a08', hexA(s.a, 0.12));
  r.setProperty('--accent-a16', hexA(s.a, 0.16));
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', '#0b0c10');
  localStorage.setItem('vital.seed', String(i));
}
applySeed(Number(localStorage.getItem('vital.seed') || 0));

$('#accentBtn').addEventListener('click', () => {
  const cur = Number(localStorage.getItem('vital.seed') || 0);
  applySeed((cur + 1) % SEEDS.length);
  toast(SEEDS[(cur + 1) % SEEDS.length].name);
});

/* ─────────────── navigation ─────────────── */
function showView(v) {
  state.view = v;
  $$('.view').forEach((s) => {
    const on = s.id === `view-${v}`;
    s.hidden = !on;
    // Relance l'animation d'entrée à chaque changement d'onglet.
    if (on) { s.classList.remove('enter'); void s.offsetWidth; s.classList.add('enter'); }
  });
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  window.scrollTo(0, 0);
  if (v === 'home') loadHome();
  if (v === 'sleep') loadSleep();
  if (v === 'fast') loadFasting();
  if (v === 'food') loadFood();
  if (v === 'settings') renderSettings();
}
$$('.tab').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

/* ─────────────── SOMMEIL ─────────────── */
async function loadSleep() {
  loadSleepStatus();
  try {
    const [nights, stats] = await Promise.all([api('/api/sleep?limit=30'), api('/api/sleep/stats?days=14')]);
    $('#statusDot').classList.remove('off');

    if (!nights.length) {
      $('#sleepSub').textContent = 'Aucune nuit enregistrée pour l’instant.';
      $('#sleepDur').textContent = '—';
      setRing($('#sleepRing'), 0);
      $('#sleepList').innerHTML = `<li class="empty">${window.VITAL_LOCAL ? 'Aucune nuit lue' : 'En attente du premier webhook'}</li>`;
      $('#sleepBars').innerHTML = '';
      return;
    }

    const last = nights[0];
    $('#sleepSub').textContent = `Dernière nuit · ${frDate(nights[0].night_date)}`;
    if ($('#sleepListHint')) $('#sleepListHint').textContent = `${nights.length} nuit${nights.length > 1 ? 's' : ''}`;
    $('#sleepDur').textContent = fmtMin(last.duration_min);
    setRing($('#sleepRing'), (last.duration_min || 0) / 480);
    $('#sleepEff').textContent = last.efficiency != null ? `${Math.round(last.efficiency)} %` : '—';
    $('#sleepDeep').textContent = fmtMin(last.deep_min);
    $('#sleepRem').textContent = fmtMin(last.rem_min);

    const max = Math.max(...stats.series.map((s) => s.duration_min || 0), 1);
    $('#sleepBars').innerHTML = stats.series
      .map((s) => `<div class="bar" style="height:${Math.max(4, ((s.duration_min || 0) / max) * 100)}%"
        title="${esc(s.night_date)} · ${fmtMin(s.duration_min)}"></div>`)
      .join('');

    $('#sleepList').innerHTML = nights.slice(0, 12).map((n) => `
      <li class="night" data-night="${esc(n.night_date)}">
        <button class="night-head" type="button" aria-expanded="false">
          <span class="night-main">
            <span class="li-title">${esc(frDate(n.night_date))}</span>
            <span class="li-sub">profond ${fmtMin(n.deep_min)} · REM ${fmtMin(n.rem_min)}${n.efficiency != null ? ` · ${Math.round(n.efficiency)} %` : ''}</span>
            ${stageBar(n)}
          </span>
          <span class="night-dur">${fmtMin(n.duration_min)}</span>
          <span class="li-chev" aria-hidden="true">›</span>
        </button>
        <div class="night-body"><div class="night-inner"></div></div>
      </li>`).join('');
    $$('#sleepList .night-head').forEach((h) => h.addEventListener('click', () => toggleNight(h.closest('.night'))));
    loadSleepStatus();
  } catch (e) {
    $('#statusDot').classList.add('off');
    $('#sleepSub').textContent = 'Hors ligne — ' + e.message;
  }
}

/* ── détail d'une nuit : hypnogramme et mesures ── */
const STAGE_COLOR = { awake: '#f59e0b', rem: '#a78bfa', light: '#60a5fa', deep: '#1d4ed8' };
const STAGE_LABEL = { awake: 'éveillé', rem: 'REM', light: 'léger', deep: 'profond' };
const NIGHT_CACHE = new Map();

/** Répartition de la nuit, lisible sans déplier : une barre de proportions. */
function stageBar(n) {
  const parts = [['deep', n.deep_min], ['light', n.light_min], ['rem', n.rem_min], ['awake', n.awake_min]]
    .filter(([, v]) => Number(v) > 0);
  if (!parts.length) return '';
  return `<span class="stage-bar" aria-hidden="true">${parts
    .map(([k, v]) => `<i style="flex:${v};background:${STAGE_COLOR[k]}"></i>`).join('')}</span>`;
}

function hypnogram(d) {
  const segs = d.segments || [];
  if (!segs.length) return '<p class="hint">Pas d’hypnogramme pour cette nuit.</p>';
  const t0 = segs[0].from;
  const t1 = segs[segs.length - 1].to;
  const span = Math.max(1, t1 - t0);
  const lane = { awake: 0, rem: 1, light: 2, deep: 3 };
  const laneH = 20;
  const W = 360;
  const parts = segs.map((s) => {
    const x = ((s.from - t0) / span) * W;
    const w = Math.max(1.2, ((s.to - s.from) / span) * W);
    const y = lane[s.stage] * laneH + 1;
    return `<rect x="${x.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${laneH - 4}" rx="2" fill="${STAGE_COLOR[s.stage] || '#60a5fa'}"/>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${laneH * 4}" class="hypno" preserveAspectRatio="none" role="img"
    aria-label="Hypnogramme de la nuit">${parts}</svg>`;
}

/** Ouvre une nuit, referme la précédente : un seul volet ouvert à la fois. */
async function toggleNight(li) {
  if (!li) return;
  const wasOpen = li.classList.contains('open');

  $$('#sleepList .night.open').forEach((other) => collapseNight(other));
  if (wasOpen) return;

  li.classList.add('open');
  li.querySelector('.night-head').setAttribute('aria-expanded', 'true');

  const inner = li.querySelector('.night-inner');
  if (!inner || inner.dataset.loaded === '1') return;

  const date = li.dataset.night;
  inner.innerHTML = '<p class="hint">Chargement…</p>';
  try {
    const d = NIGHT_CACHE.get(date) || (await api(`/api/sleep/night/${date}`));
    NIGHT_CACHE.set(date, d);
    inner.innerHTML = nightDetailHTML(date, d);
    inner.dataset.loaded = '1';
  } catch (e) {
    inner.innerHTML = `<p class="hint">Échec : ${esc(e.message)}</p>`;
  }
}

function collapseNight(li) {
  li.classList.remove('open');
  const h = li.querySelector('.night-head');
  if (h) h.setAttribute('aria-expanded', 'false');
}

/** Contenu déplié d'une nuit : hypnogramme, répartition, mesures. */
function nightDetailHTML(date, d) {
  const n = d.night || {}, sm = d.stage_minutes || {}, s = d.sensors || {}, x = d.extra || {};
  const stat = (v, l) => `<div class="stat"><span class="stat-v">${v}</span><span class="stat-l">${l}</span></div>`;
  return `
    <div class="card night-card">
      <div class="card-head">
        <h2>${esc(frDate(date))}</h2>
      </div>
      <div class="hypno-wrap">${hypnogram(d)}</div>
    <div class="legend">
      ${Object.keys(STAGE_LABEL).map((k) => `<span><i style="background:${STAGE_COLOR[k]}"></i>${STAGE_LABEL[k]}</span>`).join('')}
    </div>
    <div class="grid">
      ${stat(fmtMin(n.duration_min), 'durée')}
      ${stat(fmtMin(sm.deep), 'profond')}
      ${stat(fmtMin(sm.light), 'léger')}
      ${stat(fmtMin(sm.rem), 'REM')}
      ${stat(fmtMin(sm.awake), 'éveillé')}
      ${s.hr ? stat(`${s.hr.avg}`, 'FC moy.') : ''}
      ${s.hr ? stat(`${s.hr.min}–${s.hr.max}`, 'FC min–max') : ''}
      ${s.spo2 ? stat(`${s.spo2.avg} %`, 'SpO₂ moy.') : ''}
      ${x.cycles != null && x.cycles >= 0 ? stat(`${x.cycles}`, 'cycles') : ''}
      ${x.rating ? stat(`${x.rating} / 5`, 'note') : ''}
      ${x.snore_sec != null && x.snore_sec >= 0 ? stat(fmtMin(Math.round(x.snore_sec / 60)), 'ronflement') : ''}
      ${x.noise != null && x.noise >= 0 ? stat(`${x.noise.toFixed(3)}`, 'bruit') : ''}
    </div>
    ${x.tags && x.tags.length ? `<p class="hint">${x.tags.map((t) => '#' + esc(t)).join(' ')}</p>` : ''}
    ${n.comment && !String(n.comment).startsWith('#') ? `<p class="hint">« ${esc(n.comment)} »</p>` : ''}
    <p class="hint">${hm(n.started_at)} → ${hm(n.ended_at)}${(d.events || []).length ? ` · ${d.events.length} événement(s)` : ''}</p>
    </div>`;
}

/** Heure locale « 23:21 » à partir d'un horodatage ISO. */
function hm(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── notifications push ── */
function b64ToUint8(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

function pushState(msg) {
  const el = $('#pushState');
  el.hidden = false;
  el.textContent = msg;
}

$('#pushEnable').addEventListener('click', async () => {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    pushState('Ce navigateur ne gère pas les notifications push.');
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { pushState('Permission refusée.'); return; }
    const reg = await navigator.serviceWorker.ready;
    const { public_key: publicKey } = await api('/api/push/key');
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64ToUint8(publicKey),
    });
    const r = await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
    pushState(`Notifications activées — ${r.subscribers} appareil(s) abonné(s).`);
  } catch (e) { pushState(`Échec : ${e.message}`); }
});

$('#pushTest').addEventListener('click', async () => {
  try {
    const r = await api('/api/push/test', { method: 'POST', body: {} });
    pushState(r.sent ? `Test envoyé à ${r.sent} appareil(s).` : 'Aucun appareil abonné — active d’abord.');
  } catch (e) { pushState(`Échec : ${e.message}`); }
});

$('#hookUrl').textContent = `${location.origin}/api/sleep/webhook`;
$('#copyHook').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#hookUrl').textContent);
    toast('URL copiée');
  } catch { toast('Copie impossible'); }
});

/* ─────────────── JEÛNE ─────────────── */
async function loadFasting() {
  try {
    state.fasting = await api('/api/fasting');
    const { protocol_hours, protocols, current, history } = state.fasting;

    $('#protocolChips').innerHTML = protocols.map((h) => `
      <button class="chip ${h === protocol_hours ? 'active' : ''}" data-h="${h}">${h}:${24 - h}</button>`).join('');
    $$('#protocolChips .chip').forEach((c) => c.addEventListener('click', async () => {
      await api('/api/fasting/protocol', { method: 'POST', body: { protocol_hours: Number(c.dataset.h) } });
      loadFasting();
    }));

    $('#fastTarget').textContent = `${protocol_hours} h`;
    $('#fastToggle').textContent = current ? 'Terminer' : 'Démarrer';
    $('#fastToggle').className = 'btn' + (current ? ' danger' : '');
    $('#fastState').textContent = current ? 'en cours' : 'inactif';

    renderHours(state.fasting);

    renderPhases(current, protocol_hours);
    loadFastStats();
    loadWeight();

    $('#fastHistory').innerHTML = history.length
      ? history.slice(0, 12).map((f) => {
          const mins = f.ended_at ? Math.round((new Date(f.ended_at) - new Date(f.started_at)) / 60000) : 0;
          const done = mins >= f.protocol_hours * 60;
          return `<li>
            <div class="li-main">
              <span class="li-title">${esc(frDate(f.started_at.slice(0, 10)))}</span>
              <span class="li-sub">objectif ${f.protocol_hours} h · ${done ? 'atteint' : 'écourté'}</span>
            </div>
            <span class="li-val">${fmtMin(mins)}</span>
            <button class="li-del" data-fast="${f.id}" aria-label="Supprimer">✕</button>
          </li>`;
        }).join('')
      : '<li class="empty">Aucun jeûne terminé</li>';

    $$('#fastHistory .li-del').forEach((b) => b.addEventListener('click', async () => {
      try {
        await api(`/api/fasting/${b.dataset.fast}`, { method: 'DELETE' });
        loadFasting();
      } catch (e) { toast(e.message); }
    }));

    tickFasting();
  } catch (e) {
    toast('Jeûne indisponible : ' + e.message);
  }
}

function tickFasting() {
  clearInterval(state.timer);
  const step = () => {
    const f = state.fasting;
    if (!f) return;
    const { current, protocol_hours } = f;
    if (!current) {
      $('#fastElapsed').textContent = '—';
      $('#fastRemain').textContent = '—';
      $('#fastState').textContent = 'inactif';
      $('#fastRing').style.strokeDashoffset = '326';
      renderFeedWindow(null, protocol_hours);
      return;
    }
    const startAt = new Date(current.started_at).getTime();
    const target = protocol_hours * 3600 * 1000;
    const delta = Date.now() - startAt;

    // Objectif franchi pendant que l'app est ouverte (ou à la réouverture).
    if (delta >= target) {
      const id = current.id || current.started_at;
      if (!congratsSeen(id)) {
        markCongrats(id);
        celebrate(new Date(startAt), new Date(startAt + delta), protocol_hours);
      }
    }

    // Période d'alimentation : elle suit immédiatement l'objectif, sur 24 h.
    const windowEnd = startAt + 24 * 3600000;
    if (delta < 0) {
      // départ programmé dans le futur : on compte à rebours
      $('#fastElapsed').textContent = fmtClock(-delta);
      $('#fastRemain').textContent = 'départ programmé';
      $('#fastRemainLabel').textContent = 'restant';
      $('#fastState').textContent = 'programmé';
      setRing($('#fastRing'), 0);
      updatePhaseCursor(0, protocol_hours);
    } else if (delta >= target && protocol_hours < 24 && Date.now() < windowEnd) {
      // Objectif atteint : ce qui compte maintenant, c'est le temps qu'il reste
      // pour manger — le même chiffre que dans la notification.
      $('#fastElapsed').textContent = fmtClock(delta);
      $('#fastRemain').textContent = fmtClock(windowEnd - Date.now());
      $('#fastRemainLabel').textContent = 'repas';
      $('#fastState').textContent = 'à manger';
      setRing($('#fastRing'), 1);
      updatePhaseCursor(delta / 3600000, protocol_hours);
    } else if (delta >= target) {
      $('#fastElapsed').textContent = fmtClock(delta);
      $('#fastRemain').textContent = '—';
      $('#fastRemainLabel').textContent = 'repas';
      $('#fastState').textContent = protocol_hours >= 24 ? 'jeûne 24 h' : 'fenêtre close';
      setRing($('#fastRing'), 1);
      updatePhaseCursor(delta / 3600000, protocol_hours);
    } else {
      $('#fastElapsed').textContent = fmtClock(delta);
      $('#fastRemain').textContent = fmtClock(target - delta);
      $('#fastRemainLabel').textContent = 'restant';
      $('#fastState').textContent = 'en cours';
      setRing($('#fastRing'), delta / target);
      updatePhaseCursor(delta / 3600000, protocol_hours);
    }
    renderFeedWindow(current, protocol_hours);
  };
  step();
  state.timer = setInterval(step, 1000);
}

/* ── heure de départ libre : rattrapage ou programmation ── */
const hhmm = (d) => d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

function isoDay(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayTag(d) {
  return isoDay(d) === localDay() ? '' : ` (${d.toLocaleDateString('fr-FR', { weekday: 'short' })})`;
}

function renderFeedWindow(current, protocolHours) {
  const el = $('#feedWindow');
  if (!el) return;
  const remaining = 24 - protocolHours;
  if (!current) { el.textContent = '—'; return; }
  if (remaining <= 0) { el.textContent = 'aucune — jeûne de 24 h ou plus'; return; }
  const endMs = new Date(current.started_at).getTime() + protocolHours * 3600000;
  const from = new Date(endMs);
  const to = new Date(endMs + remaining * 3600000);
  const windowEndMs = new Date(current.started_at).getTime() + 24 * 3600000;
  const left = windowEndMs - Date.now();
  el.textContent = `${hhmm(from)}${dayTag(from)} → ${hhmm(to)}${dayTag(to)} · ${remaining} h`
    + (Date.now() >= endMs && left > 0 ? ` · reste ${fmtClock(left)}` : '');
}

function toInputValue(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${isoDay(d)}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ── carte Horaires : départ libre, fin à l'heure choisie ── */
/* hm() existe plus haut et accepte une date comme une chaîne ISO. */

/* L'heure de fin est une heure du jour, pas une date : le jour se déduit du
   départ. Une fin antérieure ou égale au départ appartient au lendemain. */
function resolveEndDate(startDate, value) {
  if (!value || !startDate) return null;
  const [h, m] = String(value).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const d = new Date(startDate);
  d.setHours(h, m, 0, 0);
  if (d <= startDate) d.setDate(d.getDate() + 1);
  return d;
}

function fastRef() {
  const fast = state.fasting || {};
  return {
    cur: fast.current || null,
    ref: fast.current || (fast.history || []).find((x) => x.ended_at) || null,
    goal: fast.protocol_hours || 16,
  };
}

/* Une fin n'est proposée que si le jeûne est déjà terminé. Sur un jeûne en cours
   le champ reste VIDE : préremplir une heure faisait qu'« Enregistrer » après
   une correction du départ envoyait aussi une fin — et arrêtait le jeûne. */
function defaultEndTime(ref, cur) {
  if (!ref) return '';
  if (ref.ended_at) return hm(new Date(ref.ended_at));
  return '';
}

/* Aperçu vivant : la durée se lit avant d'enregistrer, et l'objectif est dit. */
function updateEndPreview() {
  const el = $('#endPreview');
  if (!el) return;
  const { ref, goal } = fastRef();
  const field = $('#hoursEndTime');
  const val = field ? field.value : '';
  if (!ref) {
    el.textContent = 'Choisis une heure de fin pour voir la durée.';
    return;
  }
  const targetNow = Number(ref.protocol_hours || goal) || 16;
  if (!val) {
    /* Pas de fin choisie : on montre où en est le jeûne, et on dit que la fin
       reste ouverte — un verdict « objectif manqué » n'aurait aucun sens ici. */
    const started = new Date(ref.started_at);
    const mins = ref.ended_at
      ? Math.round((new Date(ref.ended_at) - started) / 60000)
      : Math.round((Date.now() - started) / 60000);
    el.innerHTML = `<b>${hm(started)} → …</b> · ${(mins / 60).toFixed(1).replace('.', ',')} h de jeûne`
      + (ref.ended_at ? '' : ` · objectif ${targetNow} h · la fin reste ouverte`);
    return;
  }
  const start = new Date(ref.started_at);
  const end = resolveEndDate(start, val);
  if (!end) { el.textContent = 'Heure de fin invalide.'; return; }
  const target = Number(ref.protocol_hours || goal) || 16;
  /* Comparaison à la minute : un départ à 19:49:35 et une fin posée à 11:49:00
     font 15,99 h — arrondir évite de lire « manqué de 1 min » sur un objectif tenu. */
  const minutes = Math.round((end - start) / 60000);
  const diff = minutes - target * 60;
  const hours = minutes / 60;
  /* Le champ d'heure ne retient pas les secondes du départ : à la minute près,
     un objectif posé pile à l'heure est tenu, pas manqué d'une minute. */
  const verdict = diff >= -1
    ? `<span class="ok">objectif ${target} h atteint</span>`
    : `<span class="off">objectif manqué de ${spanText(-diff)}</span>`;
  const future = end.getTime() - Date.now() > 120000 ? ' · <span class="off">dans le futur</span>' : '';
  /* Une fin posée sur un jeûne qui court l'arrête : on le dit AVANT d'enregistrer. */
  const { cur } = fastRef();
  const stop = cur && !cur.ended_at ? ' · <span class="off">le jeûne sera terminé</span>' : '';
  el.innerHTML = `<b>${hm(start)}${dayTag(start)} → ${hm(end)}${dayTag(end)}</b> · `
    + `${hours.toFixed(1).replace('.', ',')} h · ${verdict}${future}${stop}`;
}

function renderHours(fast) {
  const { cur, ref } = fastRef();
  const badge = $('#hoursBadge');

  if (cur) {
    const ended = cur.ended_at ? new Date(cur.ended_at) : null;
    badge.textContent = ended ? 'terminé' : 'en cours';
    badge.className = 'badge' + (ended ? '' : ' live');
  } else {
    badge.textContent = ref ? 'dernier jeûne' : 'aucun jeûne';
    badge.className = 'badge';
  }

  const startInput = $('#hoursStart');
  if (startInput && document.activeElement !== startInput) {
    startInput.value = ref && ref.started_at ? toInputValue(new Date(ref.started_at)) : '';
  }
  const endInput = $('#hoursEndTime');
  if (endInput && document.activeElement !== endInput) {
    endInput.value = defaultEndTime(ref, cur);
  }
  if ($('#hoursEndNow')) $('#hoursEndNow').disabled = !cur;

  // Résumé lisible : l'édition est repliée derrière « Modifier ».
  const summary = $('#hoursSummary');
  if (summary) {
    if (!ref) {
      summary.textContent = 'Aucun jeûne enregistré.';
    } else {
      const st = new Date(ref.started_at);
      const en = ref.ended_at ? new Date(ref.ended_at) : null;
      const dur = en ? `${((en - st) / 3600000).toFixed(1).replace('.', ',')} h` : 'en cours';
      summary.textContent = `${hhmm(st)} → ${en ? hhmm(en) : '…'} · ${dur}`;
    }
  }
  updateEndPreview();
}

/* Raccourcis : l'heure qu'on veut poser est presque toujours l'une des trois. */
$$('#endChips .chip').forEach((c) => c.addEventListener('click', () => {
  const { ref, goal } = fastRef();
  const start = ref ? new Date(ref.started_at) : new Date();
  const now = new Date();
  let d = now;
  if (c.dataset.end === 'goal') {
    const at = new Date(start.getTime() + (Number(ref && ref.protocol_hours || goal) || 16) * 3600000);
    if (at.getTime() - Date.now() > 60000) {
      toast('Objectif pas encore atteint — fin ramenée à maintenant.');
    } else {
      d = at;
    }
  } else if (c.dataset.end !== 'now') {
    d = new Date(now.getTime() + Number(c.dataset.end) * 60000);
  }
  if ($('#hoursEndTime')) {
    $('#hoursEndTime').value = hm(d);
    updateEndPreview();
  }
}));

['#hoursEndTime', '#hoursStart'].forEach((sel) => {
  const el = $(sel);
  if (el) el.addEventListener('input', updateEndPreview);
});

$('#hoursSave').addEventListener('click', async () => {
  const startVal = $('#hoursStart').value;
  const endVal = $('#hoursEndTime').value;
  const { cur, ref } = fastRef();
  if (!startVal && !endVal) { toast('Choisis au moins une heure'); return; }

  const startDate = startVal ? new Date(startVal) : (ref ? new Date(ref.started_at) : null);
  if (!startDate || Number.isNaN(startDate.getTime())) { toast('Heure de départ invalide'); return; }

  const body = { started_at: startDate.toISOString() };
  let endDate = null;
  if (endVal) {
    endDate = resolveEndDate(startDate, endVal);
    if (!endDate || Number.isNaN(endDate.getTime())) { toast('Heure de fin invalide'); return; }
    if (endDate.getTime() - Date.now() > 120000) {
      toast('Une fin dans le futur n’a pas de sens ici — « Finir maintenant » la pose à l’instant.');
      return;
    }
    body.ended_at = endDate.toISOString();
  }

  try {
    if (cur) {
      await api(`/api/fasting/${cur.id}`, { method: 'PATCH', body });
    } else {
      await api('/api/fasting/start', { method: 'POST', body: { started_at: body.started_at } });
      if (body.ended_at) {
        const fresh = await api('/api/fasting');
        const id = fresh && fresh.current ? fresh.current.id : (fresh.history && fresh.history[0] ? fresh.history[0].id : null);
        if (id) await api(`/api/fasting/${id}`, { method: 'PATCH', body: { ended_at: body.ended_at } });
      }
    }
    await loadFasting();
    toast('Horaires enregistrés');
    if (endDate) celebrate(startDate, endDate, ref && ref.protocol_hours);
  } catch (e) { toast(e.message); }
});

$('#hoursEndNow').addEventListener('click', async () => {
  const { cur } = fastRef();
  if (!cur) return;
  const start = new Date(cur.started_at);
  const now = new Date();
  try {
    await api(`/api/fasting/${cur.id}`, { method: 'PATCH', body: { ended_at: now.toISOString() } });
    await loadFasting();
    toast('Jeûne terminé');
    celebrate(start, now, cur.protocol_hours);
  } catch (e) { toast(e.message); }
});

$('#fastToggle').addEventListener('click', async () => {
  const { cur } = fastRef();
  const start = cur ? new Date(cur.started_at) : null;
  const goal = cur ? cur.protocol_hours : null;
  try {
    await api(cur ? '/api/fasting/stop' : '/api/fasting/start', { method: 'POST', body: {} });
    await loadFasting();
    toast(cur ? 'Jeûne terminé' : 'Jeûne démarré');
    if (start) celebrate(start, new Date(), goal);
  } catch (e) { toast(e.message); }
});

/* ─────────────── BRAVO À LA FIN DU JEÛNE ─────────────── */
/* Une fois par session : les identifiants déjà félicités sont gardés sur
   l'appareil, sinon la fenêtre reviendrait à chaque ouverture. */
const CONGRATS_KEY = 'vital.congrats';

function congratsSeen(id) {
  try {
    const a = JSON.parse(localStorage.getItem(CONGRATS_KEY) || '[]');
    return Array.isArray(a) && a.includes(String(id));
  } catch (e) { return false; }
}

function markCongrats(id) {
  let a = [];
  try { a = JSON.parse(localStorage.getItem(CONGRATS_KEY) || '[]') || []; } catch (e) { a = []; }
  if (!Array.isArray(a)) a = [];
  a = a.filter((x) => x !== String(id));
  a.push(String(id));
  while (a.length > 30) a.shift();
  try { localStorage.setItem(CONGRATS_KEY, JSON.stringify(a)); } catch (e) { /* plein */ }
}

function fmtHours(ms) {
  const total = Math.max(0, Math.round(ms / 60000));
  return `${Math.floor(total / 60)} h ${String(total % 60).padStart(2, '0')}`;
}

function celebrate(start, end, goalH) {
  if (!start || !end) return;
  const goal = Number(goalH) || 0;
  const box = $('#congrats');
  if (!goal || !box) return;
  const minutes = Math.round((end - start) / 60000);
  if (minutes < goal * 60 - 1) return;           // objectif non atteint : rien à fêter

  $('#congratsHours').textContent = fmtHours(end - start);
  let sub = `Objectif ${goal} h atteint`;
  if (goal < 24) {
    const win = new Date(start.getTime() + 24 * 3600000);
    sub += ` · fenêtre repas jusqu’à ${hm(win)}`;
  }
  const over = minutes - goal * 60;
  if (over >= 30) sub += ` · ${over} min au-delà`;
  $('#congratsSub').textContent = sub;

  /* Le jeûne court encore : c'est maintenant que la question de l'heure de fin
     se pose, donc le sélecteur est dans la fenêtre. S'il est déjà terminé, il
     n'y a plus rien à régler — un simple accusé de réception. */
  const cur = state.fasting && state.fasting.current;
  const pick = $('#congratsPick');
  const ok = $('#congratsOk');
  const running = !!(cur && !cur.ended_at);
  if (pick) pick.hidden = !running;
  if (ok) ok.hidden = running;
  if (running && $('#congratsEndTime')) {
    $('#congratsEndTime').value = hm(new Date());
    updateCongratsPreview();
  }
  box.hidden = false;
}

/* Même calcul que la carte Horaires : durée lue avant d'enregistrer. */
/* Écart lisible : au-delà d'une heure, on parle en heures. */
function spanText(min) {
  const m = Math.abs(Math.round(min));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r}` : `${h} h`;
}

function updateCongratsPreview() {
  const el = $('#congratsPreview');
  const field = $('#congratsEndTime');
  const cur = state.fasting && state.fasting.current;
  if (!el || !field || !cur) return;
  const start = new Date(cur.started_at);
  const end = resolveEndDate(start, field.value);
  if (!end) { el.textContent = 'Heure invalide.'; return; }
  const minutes = Math.round((end - start) / 60000);
  const goal = Number(cur.protocol_hours || (state.fasting && state.fasting.protocol_hours) || 16);
  const diff = minutes - goal * 60;
  const verdict = diff >= -1
    ? `<span class="ok">objectif ${goal} h atteint</span>`
    : `<span class="off">objectif manqué de ${spanText(-diff)}</span>`;
  const future = end.getTime() - Date.now() > 120000 ? ' · <span class="off">dans le futur</span>' : '';
  el.innerHTML = `<b>${hm(start)} → ${hm(end)}</b> · ${(minutes / 60).toFixed(1).replace('.', ',')} h · ${verdict}${future}`;
}

function pickCongratsEnd(what) {
  const cur = state.fasting && state.fasting.current;
  if (!cur) return;
  const start = new Date(cur.started_at);
  const goal = Number(cur.protocol_hours || 16);
  const now = new Date();
  let d = now;
  if (what === 'goal') {
    const at = new Date(start.getTime() + goal * 3600000);
    if (at.getTime() - Date.now() > 60000) toast('Objectif pas encore atteint — fin ramenée à maintenant.');
    else d = at;
  } else if (what !== 'now') {
    d = new Date(now.getTime() + Number(what) * 60000);
  }
  const field = $('#congratsEndTime');
  if (field) { field.value = hm(d); updateCongratsPreview(); }
}

async function stopFromCongrats() {
  const cur = state.fasting && state.fasting.current;
  if (!cur) return;
  const start = new Date(cur.started_at);
  const field = $('#congratsEndTime');
  const end = resolveEndDate(start, field ? field.value : '');
  if (!end) { toast('Heure de fin invalide.'); return; }
  if (end.getTime() - Date.now() > 120000) {
    toast('Cette heure est encore devant nous — « Maintenant » pose la fin à l’instant.');
    return;
  }
  try {
    await api(`/api/fasting/${cur.id}`, { method: 'PATCH', body: { ended_at: end.toISOString() } });
    hideCongrats();
    await loadFasting();
    toast(`Jeûne terminé à ${hm(end)}.`);
  } catch (e) { toast(e.message); }
}

function hideCongrats() {
  const box = $('#congrats');
  if (box) box.hidden = true;
}

/* Délégation au document : la fenêtre est déclarée avant les scripts, mais
   un rattachement direct au nœud dépendrait de l'ordre du fichier. */
document.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-cend]');
  if (chip) { pickCongratsEnd(chip.dataset.cend); return; }
  if (e.target.closest('[data-act="congrats-close"]')) { hideCongrats(); return; }
  if (e.target.closest('[data-act="congrats-later"]')) {
    hideCongrats();
    toast('Le jeûne continue.');
    return;
  }
  if (e.target.closest('[data-act="congrats-stop"]')) { stopFromCongrats(); return; }
  if (e.target.id === 'congrats') hideCongrats();
});

document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'congratsEndTime') updateCongratsPreview();
});

/* ─────────────── REPAS ─────────────── */
const MEAL_INFO = {
  breakfast: { label: 'Petit-déjeuner', icon: '🌅' },
  lunch: { label: 'Déjeuner', icon: '☀️' },
  dinner: { label: 'Dîner', icon: '🌙' },
  snack: { label: 'Collations', icon: '🍎' },
};
const MEAL_ORDER = ['breakfast', 'lunch', 'dinner', 'snack'];

/* ── repas suivis : le choix se fait dans les Réglages et s'applique partout.
      Stocké sur l'appareil : c'est une préférence d'affichage, pas une donnée
      de santé, elle n'a rien à faire dans un export. ── */
const MEALS_KEY = 'vital.meals';

/* ── objectifs calorique et protéique, réglés dans les Réglages.
      Préférence d'affichage : gardée sur l'appareil, hors export. ── */
const GOAL_KEY = 'vital.goals';
const GOAL_DEFAULT_KCAL = 2000;

function goals() {
  let g = null;
  try { g = JSON.parse(localStorage.getItem(GOAL_KEY) || 'null'); } catch (e) { g = null; }
  const rawK = g ? Number(g.kcal) : NaN;
  const kcal = rawK >= 500 && rawK <= 9000 ? Math.round(rawK) : GOAL_DEFAULT_KCAL;
  const rawP = g ? Number(g.protein) : NaN;
  const protein = rawP >= 20 && rawP <= 500 ? Math.round(rawP) : 0;
  return {
    kcal,
    protein,
    // Sans objectif de protéines explicite, on affiche une répartition de
    // référence (25 / 45 / 30 %) plutôt qu'un chiffre sans origine.
    autoProtein: !protein,
    proteinTarget: protein || Math.round((kcal * 0.25) / 4),
    carbTarget: Math.round((kcal * 0.45) / 4),
    fatTarget: Math.round((kcal * 0.3) / 9),
  };
}

function setGoals(kcal, protein) {
  const k = Number(kcal);
  if (!(k >= 500 && k <= 9000)) { toast('Objectif entre 500 et 9 000 kcal.'); return false; }
  const p = Number(protein) || 0;
  if (p && !(p >= 20 && p <= 500)) { toast('Protéines : entre 20 et 500 g, ou vide.'); return false; }
  localStorage.setItem(GOAL_KEY, JSON.stringify({ kcal: Math.round(k), protein: Math.round(p) }));
  return true;
}

function enabledMeals() {
  let prefs = null;
  try { prefs = JSON.parse(localStorage.getItem(MEALS_KEY) || 'null'); } catch (e) { prefs = null; }
  const on = MEAL_ORDER.filter((m) => !prefs || prefs[m] !== false);
  // Un menu sans aucun repas n'a pas de sens : on retombe sur les quatre.
  return on.length ? on : MEAL_ORDER.slice();
}

function isMealEnabled(m) { return enabledMeals().includes(m); }

function setMealEnabled(m, on) {
  const prefs = {};
  MEAL_ORDER.forEach((k) => { prefs[k] = isMealEnabled(k); });
  prefs[m] = !!on;
  if (!MEAL_ORDER.some((k) => prefs[k])) {
    toast('Il faut garder au moins un repas suivi.');
    return false;
  }
  localStorage.setItem(MEALS_KEY, JSON.stringify(prefs));
  // Le repas de destination ne peut pas être un repas masqué.
  if (!isMealEnabled(state.meal)) state.meal = enabledMeals()[0];
  return true;
}

state.day = localDay();
state.meal = defaultMeal();

function defaultMeal() {
  const h = new Date().getHours();
  const natural = h < 11 ? 'breakfast' : h < 15 ? 'lunch' : h < 22 ? 'dinner' : 'snack';
  // Si l'heure tombe sur un repas que l'utilisateur ne suit pas, on prend le
  // premier repas suivi plutôt que de sélectionner un repas invisible.
  return isMealEnabled(natural) ? natural : enabledMeals()[0];
}

/** Deux onglets : repas enregistrés et habitudes. */
function showFoodTab(tab) {
  state.foodTab = tab;
  $$('#foodTabs .subtab').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === tab));
  ['meals', 'habits'].forEach((t) => {
    const el = $('#foodTab-' + t);
    if (el) el.hidden = t !== tab;
  });
}

$$('#foodTabs .subtab').forEach((b) => b.addEventListener('click', () => showFoodTab(b.dataset.tab)));

function shiftDay(n) {
  const d = new Date(`${state.day}T12:00:00`);
  d.setDate(d.getDate() + n);
  const next = d.toISOString().slice(0, 10);
  if (next > localDay()) return;
  state.day = next;
  loadFood();
}

$('#dayPrev').addEventListener('click', () => shiftDay(-1));
$('#dayNext').addEventListener('click', () => shiftDay(1));

/* ─────────────── REPAS ENREGISTRÉS & HABITUDES ─────────────── */
async function loadMeals() {
  try { renderMealList(await api('/api/meals')); } catch (e) { /* silencieux */ }
}

function renderMealList(meals) {
  const ul = $('#mealList');
  if (!ul) return;
  const badge = $('#mealsBadge');
  if (badge) badge.textContent = meals.length ? String(meals.length) : '—';
  if (!meals.length) {
    ul.innerHTML = '<li class="empty">Aucun repas enregistré</li>';
    return;
  }
  ul.innerHTML = meals.map((m) => `
    <li class="saved-meal">
      <div class="li-main">
        <span class="li-title">${esc(m.name)}</span>
        <span class="li-sub">${Math.round(m.totals.kcal)} kcal · P ${Math.round(m.totals.protein)} · ${(m.items || []).length} aliment(s)</span>
      </div>
      <button class="li-add" data-log="${m.id}" aria-label="Ajouter à aujourd'hui">＋</button>
      <button class="li-icon" data-edit="${m.id}" aria-label="Renommer">✎</button>
      <button class="li-del" data-del="${m.id}" aria-label="Supprimer">✕</button>
    </li>`).join('');

  $$('#mealList [data-log]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await api(`/api/meals/${b.dataset.log}/log`, {
        method: 'POST', body: { day: state.day, slot: state.meal },
      });
      toast(`${r.added} aliment(s) ajouté(s)`);
      loadFood();
    } catch (e) { toast(e.message); }
  }));

  $$('#mealList [data-edit]').forEach((b) => b.addEventListener('click', () => {
    const m = meals.find((x) => String(x.id) === b.dataset.edit);
    if (!m) return;
    state.editingMeal = m.id;
    $('#mealName').value = m.name;
    $('#mealSaveRow').hidden = true;
    $('#mealSaveForm').hidden = false;
    $('#mealName').focus();
  }));

  // Suppression en deux appuis : `confirm()` n'existe pas dans le WebView.
  $$('#mealList [data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!b.dataset.armed) {
      b.dataset.armed = '1';
      b.textContent = '?';
      b.classList.add('armed');
      setTimeout(() => {
        if (!b.isConnected) return;
        delete b.dataset.armed;
        b.textContent = '✕';
        b.classList.remove('armed');
      }, 3000);
      return;
    }
    await api(`/api/meals/${b.dataset.del}`, { method: 'DELETE' });
    toast('Repas supprimé');
    loadMeals();
  }));
}

async function loadFrequent() {
  try {
    const items = await api('/api/foods/frequent?limit=14');
    const box = $('#frequentChips');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<span class="hint">Ajoute quelques aliments et tes habitudes apparaîtront ici.</span>';
      return;
    }
    box.innerHTML = items.map((f, i) =>
      `<button class="chip freq" data-freq="${i}">${esc(f.name)}<b>${f.count}</b></button>`).join('');
    $$('#frequentChips [data-freq]').forEach((b) => b.addEventListener('click', async () => {
      const f = items[Number(b.dataset.freq)];
      try {
        await api('/api/log', {
          method: 'POST',
          body: {
            day: state.day, meal: state.meal, label: f.name, grams: f.grams,
            kcal: f.kcal, protein: f.protein, carbs: f.carbs, fat: f.fat, fiber: f.fiber,
          },
        });
        toast(`${f.name} ajouté`);
        loadFood();
      } catch (e) { toast(e.message); }
    }));
  } catch (e) { /* silencieux */ }
}

function resetMealForm() {
  state.editingMeal = null;
  $('#mealSaveForm').hidden = true;
  $('#mealSaveRow').hidden = false;
  $('#mealName').value = '';
  $('#mealSaveHint').textContent = 'Enregistre le repas sélectionné pour le retrouver en un appui.';
}

$('#saveMealBtn').addEventListener('click', () => {
  // Si le repas sélectionné est vide, on prend celui qui contient réellement
  // quelque chose : enregistrer un repas vide n'a aucun sens.
  let entries = (state.today?.entries || []).filter((e) => e.meal === state.meal);
  if (!entries.length) {
    const alt = enabledMeals()
      .find((slot) => (state.today?.entries || []).some((e) => e.meal === slot));
    if (alt) {
      state.meal = alt;
      renderMealChips();
      entries = (state.today.entries || []).filter((e) => e.meal === alt);
    }
  }
  if (!entries.length) { toast('Aucun aliment dans la journée'); return; }
  state.editingMeal = null;
  const label = (isMealEnabled(state.meal) ? MEAL_INFO[state.meal].label : 'Repas');
  $('#mealName').value = label;
  $('#mealSaveRow').hidden = true;
  $('#mealSaveForm').hidden = false;
  $('#mealSaveHint').textContent = `${entries.length} aliment(s) · ${Math.round(entries.reduce((s, e) => s + (e.kcal || 0), 0))} kcal`;
  $('#mealName').focus();
});

$('#mealSaveCancel').addEventListener('click', resetMealForm);

$('#mealSaveOk').addEventListener('click', async () => {
  const name = $('#mealName').value.trim();
  if (!name) { toast('Donne un nom au repas'); return; }
  try {
    if (state.editingMeal) {
      await api(`/api/meals/${state.editingMeal}`, { method: 'PATCH', body: { name } });
      toast('Repas renommé');
    } else {
      const entries = (state.today?.entries || []).filter((e) => e.meal === state.meal);
      await api('/api/meals', {
        method: 'POST',
        body: {
          name,
          items: entries.map((e) => ({
            label: e.label, grams: e.grams, kcal: e.kcal, protein: e.protein,
            carbs: e.carbs, fat: e.fat, fiber: e.fiber, food_id: e.food_id ?? null,
          })),
        },
      });
      toast('Repas enregistré');
    }
    resetMealForm();
    loadMeals();
  } catch (e) { toast(e.message); }
});

async function loadFood() {
  try {
    const day = await api(`/api/log?day=${state.day}`);
    state.today = day;
    const t = day.totals;
    const d = new Date(`${state.day}T12:00:00`);
    const today = localDay();
    $('#foodSub').textContent = state.day === today
      ? 'Aujourd’hui'
      : d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    showFoodTab(state.foodTab || 'meals');
    $('#dayNext').disabled = state.day >= today;

    const g = goals();
    $('#kcalTotal').textContent = Math.round(t.kcal);
    setRing($('#kcalRing'), t.kcal / g.kcal);
    // Au-delà de l'objectif, l'anneau change de couleur : la progression seule
    // ne dit pas qu'on a dépassé, une fois le cercle complet.
    $('#kcalRing').style.stroke = t.kcal > g.kcal ? '#f87171' : '';
    $('#macroP').textContent = `${Math.round(t.protein)} / ${g.proteinTarget} g`;
    $('#macroC').textContent = `${Math.round(t.carbs)} / ${g.carbTarget} g`;
    $('#macroF').textContent = `${Math.round(t.fat)} / ${g.fatTarget} g`;
    const note = $('#kcalNote');
    if (note) {
      // L'activité du jour, quand elle est lue depuis Santé Connect, élargit
      // l'objectif : la dépense réelle n'est pas celle du repos.
      const act = hcActivityToday();
      const ref = g.kcal + (act ? act.kcal : 0);
      const left = Math.round(ref - t.kcal);
      note.innerHTML = (left >= 0
        ? `Reste <b>${left} kcal</b> sur ${ref} kcal`
        : `Objectif dépassé de <b>${Math.abs(left)} kcal</b> sur ${ref} kcal`)
        + (act ? ` (${g.kcal} + ${act.kcal} d’activité).` : '.');
    }

    renderMeals(day.entries);
    renderMealChips();
    loadMeals();
    loadFrequent();
  } catch (e) { toast('Repas indisponible : ' + e.message); }
}

function renderMeals(entries) {
  const groups = { breakfast: [], lunch: [], dinner: [], snack: [] };
  entries.forEach((e) => { (groups[e.meal] || groups.snack).push(e); });

  $('#mealCards').innerHTML = enabledMeals().map((m) => {
    const items = groups[m];
    const kcal = items.reduce((s, e) => s + (e.kcal || 0), 0);
    const info = MEAL_INFO[m];
    const body = items.length
      ? `<ul class="list">${items.map((e) => `
          <li>
            <div class="li-main">
              <span class="li-title">${esc(e.label)}</span>
              <span class="li-sub">${Math.round(e.grams)} g · P ${Math.round(e.protein || 0)} · G ${Math.round(e.carbs || 0)} · L ${Math.round(e.fat || 0)}</span>
            </div>
            <span class="li-val">${Math.round(e.kcal || 0)}</span>
            <button class="li-del" data-id="${e.id}" aria-label="Supprimer">✕</button>
          </li>`).join('')}</ul>`
      : '<p class="meal-empty">Rien pour l’instant</p>';
    return `
      <section class="meal${state.meal === m ? ' active' : ''}" data-meal="${m}">
        <header class="meal-head">
          <span class="meal-ico" aria-hidden="true">${info.icon}</span>
          <h2>${info.label}</h2>
          <span class="meal-kcal">${Math.round(kcal)} kcal</span>
        </header>
        ${body}
      </section>`;
  }).join('');

  // Un appui sur l'en-tête d'un repas le désigne comme destination : c'est le
  // geste naturel quand on voit les quatre repas d'un coup.
  $$('#mealCards .meal-head').forEach((h) => h.addEventListener('click', () => {
    const m = h.closest('.meal')?.dataset.meal;
    if (!m || m === state.meal) return;
    state.meal = m;
    renderMealChips();
    renderMeals(state.today?.entries || []);
    $('#mealHint').innerHTML = `Ajouts vers <b>${MEAL_INFO[state.meal].label.toLowerCase()}</b>.`;
  }));

  $$('#mealCards .li-del').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/log/${b.dataset.id}`, { method: 'DELETE' });
    loadFood();
  }));
}

let searchTimer;
$('#foodQuery').addEventListener('input', (ev) => {
  clearTimeout(searchTimer);
  const q = ev.target.value.trim();
  if (!q) { $('#searchResults').innerHTML = ''; $('#offSlot').innerHTML = ''; return; }
  searchTimer = setTimeout(() => searchFoods(q), 260);
});

/* Frappe = base locale seulement. Le réseau n'est interrogé que si l'on appuie
   sur le bouton : chaque préfixe tapé (« y », « ya », « yao »…) était jusqu'ici
   une requête distincte, et Open Food Facts n'en accepte que dix par minute —
   un seul mot inconnu suffisait à épuiser le quota. */
async function searchFoods(q, net) {
  const el = $('#searchResults');
  if (q.length < 2) { el.innerHTML = ''; return; }
  el.innerHTML = net
    ? '<li class="empty">Recherche sur Open Food Facts…</li>'
    : '<li class="empty">Recherche…</li>';
  try {
    const rows = await api(`/api/foods/search?q=${encodeURIComponent(q)}&limit=20${net ? '&off=1' : ''}`);
    if (!rows.length) {
      el.innerHTML = '';
      if (net) {
        $('#offSlot').innerHTML = `<p class="hint">Aucun résultat pour « ${esc(q)} », même sur Open Food Facts.</p>`;
        return;
      }
      $('#offSlot').innerHTML = `<p class="hint">Rien dans la base locale pour « ${esc(q)} ».</p>
        <button class="off-search">Chercher sur Open Food Facts</button>`;
      $('#offSlot').querySelector('.off-search').addEventListener('click', () => searchFoods(q, true));
      return;
    }
    $('#offSlot').innerHTML = '';
    el.innerHTML = rows.map((f, i) => `
      <li class="result-row">
        <button class="result-main" data-food-i="${i}">
          <span class="li-title">${esc(f.name)}</span>
          <span class="li-sub">${esc(f.brand || '')}${f.kcal != null ? ` · ${Math.round(f.kcal)} kcal/100 g` : ''}${f.qty ? ` · ${esc(f.qty)}` : ''}</span>
        </button>
        <div class="portion-row">
          ${[100, 150, 200].map((g) => `<button class="qbtn" data-q="${i}" data-g="${g}">${g} g</button>`).join('')}
          <button class="qbtn more" data-custom="${i}" aria-label="Autre quantité">…</button>
        </div>
      </li>`).join('');
    $$('#searchResults [data-q]').forEach((b) => b.addEventListener('click', () =>
      quickAdd(rows[Number(b.dataset.q)], Number(b.dataset.g))));
    $$('#searchResults [data-custom]').forEach((b) => b.addEventListener('click', () =>
      openPortionSheet(rows[Number(b.dataset.custom)])));
    $$('#searchResults [data-food-i]').forEach((b) => b.addEventListener('click', () =>
      openPortionSheet(rows[Number(b.dataset.foodI)])));
  } catch (e) { toast(e.message); }
}

/* ajout en un appui, sans feuille de portion */
async function quickAdd(food, grams) {
  try {
    await api('/api/log', {
      method: 'POST',
      body: {
        day: state.day, label: food.name, grams, meal: state.meal,
        food_id: food.id ?? null, /* les résultats portent `barcode` ; `code` n'existe pas — le code-barres
           partait donc nul et l'ajout échouait faute d'aliment identifiable. */
          off_code: food.id ? null : (food.code || food.barcode || null),
      },
    });
    toast(`${food.name} · ${grams} g → ${MEAL_INFO[state.meal].label}`);
    $('#foodQuery').value = '';
    $('#searchResults').innerHTML = '';
    loadFood();
  } catch (e) { toast(e.message); }
}

/* sélecteur de repas : dit où l'aliment va atterrir */
function renderMealChips() {
  $('#mealChips').innerHTML = enabledMeals().map((m) => `
    <button class="chip ${state.meal === m ? 'active' : ''}" data-meal-chip="${m}">
      ${MEAL_INFO[m].icon} ${MEAL_INFO[m].label}
    </button>`).join('');
  $$('#mealChips [data-meal-chip]').forEach((c) => c.addEventListener('click', () => {
    state.meal = c.dataset.mealChip;
    renderMealChips();
    renderMeals(state.today?.entries || []);
    $('#mealHint').innerHTML = `Ajouts vers <b>${MEAL_INFO[state.meal].label.toLowerCase()}</b>.`;
  }));
  $('#mealHint').innerHTML = `Ajouts vers <b>${MEAL_INFO[state.meal].label.toLowerCase()}</b>.`;
}

async function lookupBarcode(code) {
  if (!/^\d{6,14}$/.test(code)) { toast('Code-barres invalide'); return; }
  try {
    const res = await api(`/api/foods/barcode/${code}`);
    if (!res.found) { toast('Produit inconnu chez OpenFoodFacts'); return; }
    openPortionSheet(res.food);
  } catch (e) { toast(e.message); }
}

/* ── scan caméra : API native si présente (Chromium), sinon ZXing embarqué ── */
$('#scanBtn').addEventListener('click', startScan);

let zxingPromise = null;
function loadZXing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  zxingPromise ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'zxing.min.js';
    s.onload = () => (window.ZXing ? resolve(window.ZXing) : reject(new Error('bundle vide')));
    s.onerror = () => reject(new Error('décodeur non chargeable'));
    document.head.appendChild(s);
  });
  return zxingPromise;
}

async function startScan() {
  const hint = $('#scanHint');
  hint.hidden = false;

  // Dans l'app, la caméra exige une permission Android : sans elle, getUserMedia
  // échoue en silence et l'aperçu reste noir.
  const nat = window.VitalNative;
  if (nat && nat.cameraPermission && nat.cameraPermission() !== 'granted') {
    hint.textContent = 'Autorise l’accès à la caméra…';
    nat.requestCamera();
    await new Promise((r) => setTimeout(r, 1600));
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    hint.textContent = 'Accès caméra indisponible (contexte non sécurisé ?).';
    return;
  }
  hint.textContent = 'Vise le code-barres…';
  const video = $('#scanVideo');
  try {
    state.scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' }, audio: false,
    });
    video.srcObject = state.scanStream;
    video.hidden = false;
    await video.play();

    let native = null;
    if ('BarcodeDetector' in window) {
      try {
        native = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
      } catch { native = null; }
    }

    let zx = null;
    if (!native) {
      hint.textContent = 'Vise le code-barres… (décodeur embarqué)';
      const lib = await loadZXing();
      const reader = new lib.MultiFormatReader();
      zx = {
        lib, reader, canvas: document.createElement('canvas'),
      };
      zx.reader.setHints(new Map([[lib.DecodeHintType.POSSIBLE_FORMATS, [
        lib.BarcodeFormat.EAN_13, lib.BarcodeFormat.EAN_8,
        lib.BarcodeFormat.UPC_A, lib.BarcodeFormat.UPC_E,
        lib.BarcodeFormat.CODE_128,
      ]]]));
    }

    let last = 0;
    const loop = async () => {
      if (!state.scanStream) return;
      const now = performance.now();
      if (now - last > 250 && video.readyState === video.HAVE_ENOUGH_DATA) {
        last = now;
        let code = null;
        try {
          if (native) {
            const codes = await native.detect(video);
            if (codes.length) code = codes[0].rawValue;
          } else {
            const c = zx.canvas;
            c.width = video.videoWidth || 640;
            c.height = video.videoHeight || 480;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(video, 0, 0, c.width, c.height);
            const img = ctx.getImageData(0, 0, c.width, c.height);
            const src = new zx.lib.RGBLuminanceSource(img.data, c.width, c.height);
            const bitmap = new zx.lib.BinaryBitmap(new zx.lib.HybridBinarizer(src));
            code = zx.reader.decode(bitmap).getText();
          }
        } catch { code = null; }
        if (code) {
          stopScan();
          $('#barcodeInput').value = code;
          lookupBarcode(code);
          return;
        }
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  } catch (e) {
    stopScan();
    hint.hidden = false;
    hint.textContent = 'Caméra indisponible : ' + e.message;
  }
}

function stopScan() {
  state.scanStream?.getTracks().forEach((t) => t.stop());
  state.scanStream = null;
  $('#scanVideo').hidden = true;
  $('#scanHint').hidden = true;
}

/* ── import d'une sauvegarde Sleep as Android (.zip) ou d'un CSV ── */
$('#csvImport').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const out = $('#csvResult');
  if (!file) return;
  const isZip = /\.zip$/i.test(file.name);
  out.hidden = false;
  out.textContent = 'Import en cours…';
  try {
    const res = await fetch(`${API}${isZip ? '/api/sleep/import/zip' : '/api/sleep/import/csv'}`, {
      method: 'POST',
      headers: { 'Content-Type': isZip ? 'application/zip' : 'text/csv' },
      body: isZip ? await file.arrayBuffer() : await file.text(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || res.statusText);
    out.textContent = isZip
      ? `Archive : ${data.nights ?? 0} nuit(s), ${data.events ?? 0} événement(s) ajouté(s).`
      : `${data.imported ?? 0} nuit(s) importée(s), ${data.skipped ?? 0} ligne(s) ignorée(s).`;
    await loadSleep();
  } catch (err) {
    out.textContent = `Échec de l’import : ${err.message}`;
  }
  e.target.value = '';
});

/* ── feuille de portion ── */
const sheet = $('#sheet'), backdrop = $('#sheetBackdrop');
function closeSheet() {
  sheet.hidden = true; backdrop.hidden = true;
  window.__phasesLive = false; window.__phasesStamp = null;
}
backdrop.addEventListener('click', closeSheet);
$('#sheetClose').addEventListener('click', closeSheet);

const phaseCard = $('#phaseCard');
if (phaseCard) {
  phaseCard.addEventListener('click', openPhasesSheet);
  phaseCard.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPhasesSheet(); }
  });
}

function openPortionSheet(food) {
  $('#sheetTitle').textContent = food.name;
  const per100 = food.kcal != null;
  $('#sheetBody').innerHTML = `
    <p class="hint">Destination : <b>${MEAL_INFO[state.meal].label}</b> · ${esc(state.day)}</p>
    <label>Quantité (grammes)</label>
    <input class="input" id="grams" type="number" inputmode="decimal" value="100" min="1" step="1"/>
    <p class="hint">${per100 ? `Pour 100 g — ${Math.round(food.kcal)} kcal · P ${food.protein ?? '—'} · G ${food.carbs ?? '—'} · L ${food.fat ?? '—'}` : 'Pas de valeurs nutritionnelles connues.'}</p>
    <button class="btn" id="confirmAdd">Ajouter au ${MEAL_INFO[state.meal].label.toLowerCase()}</button>`;
  sheet.hidden = false; backdrop.hidden = false;

  $('#confirmAdd').addEventListener('click', async () => {
    const grams = Number($('#grams').value) || 100;
    try {
      await api('/api/log', {
        method: 'POST',
        body: {
          day: state.day,
          label: food.name,
          grams,
          meal: state.meal,
          food_id: food.id ?? null,
          /* les résultats portent `barcode` ; `code` n'existe pas — le code-barres
           partait donc nul et l'ajout échouait faute d'aliment identifiable. */
          off_code: food.id ? null : (food.code || food.barcode || null),
        },
      });
      closeSheet();
      $('#foodQuery').value = '';
      $('#barcodeInput').value = '';
      $('#searchResults').innerHTML = '';
      loadFood();
      toast('Ajouté');
    } catch (e) { toast(e.message); }
  });
}

/* ─────────────── service worker ─────────────── */
/* ─────────────── ACCUEIL ─────────────── */
/* ─────────────── SOMMAIRE SOMMEIL (7 jours) ─────────────── */
const WEEK_COLORS = { deep: '#1d4ed8', rem: '#a78bfa', light: '#60a5fa', awake: '#f59e0b' };

/* ── jeûne : une barre par jour, le trait marque l'objectif du protocole ── */
function renderFastWeek(f) {
  const box = $('#homeFastWeek');
  if (!box) return;
  const badge = $('#fastWeekBadge');
  const hint = $('#fastWeekHint');
  if (!f) return;
  const goal = Number(f.protocol_hours) || 16;
  const pad = (n) => String(n).padStart(2, '0');

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    days.push({ key, d, hours: 0, sessions: 0 });
  }
  const add = (startIso, endIso) => {
    if (!startIso) return;
    const s = new Date(startIso);
    const e = endIso ? new Date(endIso) : new Date();
    const key = `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`;
    const slot = days.find((x) => x.key === key);
    if (!slot) return;
    slot.hours += Math.max(0, (e - s) / 3600000);
    slot.sessions += 1;
  };
  (f.history || []).forEach((x) => add(x.started_at, x.ended_at));
  if (f.current) add(f.current.started_at, null);

  const live = days.filter((d) => d.sessions > 0);
  if (!live.length) {
    box.innerHTML = '';
    if (badge) badge.textContent = '—';
    if (hint) hint.textContent = 'Aucun jeûne sur les 7 derniers jours.';
    return;
  }

  const H = 66;
  const maxH = Math.max(goal, ...live.map((d) => d.hours), 1);
  const goalY = Math.round((goal / maxH) * H);
  const fr = (v) => v.toFixed(1).replace('.', ',');

  box.innerHTML = days.map((d) => {
    const h = d.hours ? Math.max(6, Math.round((d.hours / maxH) * H)) : 2;
    const done = d.hours >= goal;
    const label = d.d.toLocaleDateString('fr-FR', { weekday: 'narrow' });
    const fill = d.hours ? (done ? 'var(--accent)' : 'rgba(59,130,246,.45)') : 'rgba(255,255,255,.06)';
    return `<div class="week-bar" title="${esc(`${d.key} · ${d.hours ? fr(d.hours) + ' h' : 'aucun jeûne'}`)}">
      <div class="week-track">
        <span class="week-goal" style="bottom:${goalY}px"></span>
        <div class="week-stack" style="height:${h}px;background:${fill}"></div>
      </div>
      <span class="week-day">${esc(label)}</span>
    </div>`;
  }).join('');

  const avg = live.reduce((a, d) => a + d.hours, 0) / live.length;
  const hits = live.filter((d) => d.hours >= goal).length;
  if (badge) badge.textContent = `${fr(avg)} h`;
  if (hint) hint.textContent = `${live.length} jour(s) de jeûne · objectif ${goal} h atteint ${hits} fois · le trait marque l’objectif`;
}

function renderSleepWeek(stats) {
  const box = $('#homeSleepWeek');
  if (!box) return;
  const badge = $('#sleepWeekBadge');
  const hint = $('#homeSleepWeekHint');
  const series = (stats && stats.series) || [];

  if (!series.length) {
    box.innerHTML = '';
    if (badge) badge.textContent = '—';
    if (hint) hint.textContent = 'Aucune nuit sur les 7 derniers jours.';
    return;
  }

  if (badge) badge.textContent = fmtMin(stats.avg_duration);
  const max = Math.max(...series.map((n) => n.duration_min || 0), 60);

  box.innerHTML = series.map((n) => {
    const total = n.duration_min || 0;
    const height = Math.max(6, Math.round((total / max) * 66));
    const deep = n.deep_min || 0;
    const rem = n.rem_min || 0;
    const awake = n.awake_min || 0;
    const light = Math.max(0, total - deep - rem - awake);
    const seg = (v, key) => (total > 0 && v > 0
      ? `<span class="ws-seg" style="flex:${(v / total).toFixed(3)};background:${WEEK_COLORS[key]}"></span>`
      : '');
    const day = new Date(`${n.night_date}T12:00:00`)
      .toLocaleDateString('fr-FR', { weekday: 'narrow' });
    return `<div class="week-bar" title="${esc(n.night_date)} · ${fmtMin(total)}">
      <div class="week-stack" style="height:${height}px">
        ${seg(awake, 'awake')}${seg(rem, 'rem')}${seg(light, 'light')}${seg(deep, 'deep')}
      </div>
      <span class="week-day">${esc(day)}</span>
    </div>`;
  }).join('');

  const pct = (v) => (stats.avg_duration ? Math.round((v / stats.avg_duration) * 100) : null);
  const bits = [stats.avg_efficiency != null ? `efficacité ${stats.avg_efficiency} %` : 'efficacité —'];
  if (stats.avg_deep != null) bits.push(`profond ${pct(stats.avg_deep)} %`);
  if (stats.avg_rem != null) bits.push(`REM ${pct(stats.avg_rem)} %`);
  if (hint) hint.textContent = `${series.length} nuit(s) · ${bits.join(' · ')}`;
}

/* ─────────────── POIDS SUR L'ACCUEIL ─────────────── */
function renderWeightHome(w) {
  const box = $('#homeWeight');
  if (!box) return;
  const badge = $('#weightHomeBadge');
  const hint = $('#homeWeightHint');
  const pts = (w && w.points) || [];

  if (!pts.length) {
    box.innerHTML = '';
    if (badge) badge.textContent = '—';
    if (hint) hint.textContent = 'Aucune pesée enregistrée.';
    return;
  }

  const slice = pts.slice(-30);
  if (badge) badge.textContent = `${slice[slice.length - 1].kg} kg`;

  const values = slice.map((p) => p.kg);
  const min = Math.min(...values) - 0.6;
  const max = Math.max(...values) + 0.6;
  const W = 320;
  const H = 62;
  const x = (i) => (slice.length === 1 ? W / 2 : (i / (slice.length - 1)) * W);
  const y = (v) => H - ((v - min) / Math.max(0.2, max - min)) * H;
  const coords = slice.map((p, i) => `${x(i).toFixed(1)},${y(p.kg).toFixed(1)}`);
  const line = coords.join(' ');
  const area = `0,${H} ${line} ${W},${H}`;

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="weight-line" role="img"
      aria-label="Évolution du poids sur ${slice.length} mesure(s)">
      <polygon points="${area}" fill="rgba(96,165,250,.14)"/>
      <polyline points="${line}" fill="none" stroke="#60a5fa" stroke-width="2"
        stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${x(slice.length - 1).toFixed(1)}" cy="${y(slice[slice.length - 1].kg).toFixed(1)}" r="3" fill="#60a5fa"/>
    </svg>`;

  const d = w.delta;
  if (hint) {
    hint.textContent = d == null
      ? `${slice.length} mesure(s) · première pesée`
      : `${slice.length} mesure(s) · ${d > 0 ? '+' : ''}${d} kg depuis la première`;
  }
}

async function loadHome() {
  checkUpdate();
  const hour = new Date().getHours();
  $('#homeGreeting').textContent =
    hour < 6 ? 'Bonne nuit' : hour < 12 ? 'Bonjour' : hour < 18 ? 'Bon après-midi' : 'Bonsoir';
  $('#homeSub').textContent = new Date().toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long',
  });

  try {
    const [fast, day, nights, weight, week] = await Promise.all([
      api('/api/fasting'), api('/api/log'), api('/api/sleep?limit=1'),
      api('/api/weight?days=90'), api('/api/sleep/stats?days=7'),
    ]);
    $('#statusDot').classList.remove('off');
    renderSleepWeek(week);
    renderFastWeek(fast);
    renderWeightHome(weight);

    // jeûne
    const cur = fast.current;
    if (cur) {
      const h = (Date.now() - new Date(cur.started_at).getTime()) / 3600000;
      $('#homeFast').textContent = `${h.toFixed(1)} h`;
      $('#homeFastSub').textContent = `sur ${fast.protocol_hours} h · ${Math.max(0, fast.protocol_hours - h).toFixed(1)} h restantes`;
      $('#quickFast').textContent = 'Voir le jeûne';
    } else {
      $('#homeFast').textContent = '—';
      $('#homeFastSub').textContent = 'inactif';
      $('#quickFast').textContent = 'Démarrer un jeûne';
    }

    // repas
    const hg = goals();
    $('#homeKcal').textContent = String(Math.round(day.totals.kcal));
    $('#homeKcalSub').textContent =
      `sur ${hg.kcal} kcal · P ${Math.round(day.totals.protein)} · G ${Math.round(day.totals.carbs)} · L ${Math.round(day.totals.fat)}`;
    $('#homeMacros').innerHTML = miniBars([
      ['P', day.totals.protein, hg.proteinTarget],
      ['G', day.totals.carbs, hg.carbTarget],
      ['L', day.totals.fat, hg.fatTarget],
    ]);

    // sommeil
    const last = nights[0];
    if (last) {
      $('#homeSleep').textContent = fmtMin(last.duration_min);
      $('#homeSleepSub').textContent =
        `${frDate(last.night_date)} · profond ${fmtMin(last.deep_min)}`;
      $('#homeSleepSpark').innerHTML = '';
    } else {
      $('#homeSleep').textContent = '—';
      $('#homeSleepSub').textContent = 'aucune nuit importée';
    }

    // repères
    const stats = await api('/api/fasting/stats').catch(() => null);
    const tiles = [];
    if (stats) {
      tiles.push(['Série', `${stats.streak_days} j`, 'consécutifs']);
      tiles.push(['Record', `${stats.best_streak_days} j`, 'meilleure série']);
      tiles.push(['Moyenne', `${stats.average_7d} h`, '7 derniers jours']);
    }
    if (weight.latest) {
      tiles.push(['Poids', `${weight.latest.kg} kg`, weight.delta != null ? `${weight.delta > 0 ? '+' : ''}${weight.delta} kg` : 'mesure initiale']);
    }
    $('#homeStats').innerHTML = tiles.map(([label, value, sub]) => `
      <div class="stat"><span class="stat-v">${esc(value)}</span>
      <span class="stat-l">${esc(label)}</span>
      <span class="hint" style="font-size:.7rem">${esc(sub)}</span></div>`).join('');
  } catch (e) {
    $('#statusDot').classList.add('off');
    $('#homeSub').textContent = 'Hors ligne — ' + e.message;
  }
}

/* ── mise à jour : compare la version servie au dernier tag GitHub ── */
async function checkUpdate() {
  const card = $('#updateCard');
  if (!card) return;
  // Les gestionnaires sont posés avant toute sortie anticipée : un bouton sans
  // handler laisse le tap devenir une sélection de texte.
  let target = `https://github.com/${GITHUB_REPO}/releases/latest`;
  let apk = null;
  $('#updateLink').onclick = () => {
    const native = window.VitalNative;
    if (window.VITAL_LOCAL && apk && native && native.installUpdate) {
      native.installUpdate(apk);
      return;
    }
    const win = window.open(target, '_blank', 'noopener');
    if (!win) location.href = target;
  };
  $('#updateDismiss').onclick = () => {
    const pending = localStorage.getItem('vital.update.pending');
    if (pending) localStorage.setItem('vital.update.dismissed', pending);
    card.hidden = true;
  };
  card.hidden = true;
  try {
    const info = await api('/api/update');
    const dismissed = localStorage.getItem('vital.update.dismissed');
    if (!info.latest || !info.behind || dismissed === String(info.latest)) return;
    target = info.url || target;
    apk = info.apk_url || null;
    localStorage.setItem('vital.update.pending', String(info.latest));
    $('#updateText').textContent = `Version ${info.latest} disponible — tu utilises la ${info.current}.`;
    card.hidden = false;
  } catch { /* hors ligne : on n'affiche rien */ }
}

function miniBars(items) {
  const max = Math.max(...items.map((i) => i[2] || 1));
  return `<svg viewBox="0 0 120 22" preserveAspectRatio="none" aria-hidden="true">
    ${items.map(([label, value, target], i) => {
      const w = Math.max(3, Math.min(1, (value || 0) / (target || 1)) * 34);
      const x = 2 + i * 40;
      return `<rect x="${x}" y="4" width="34" height="6" rx="3" fill="rgba(255,255,255,.08)"/>
              <rect x="${x}" y="4" width="${w.toFixed(1)}" height="6" rx="3" fill="var(--accent)"/>`;
    }).join('')}
  </svg>`;
}

/* ─────────────── PHASES DE JEÛNE ─────────────── */
const PHASES = [
  { until: 4, label: 'digestion', note: 'Insuline élevée, glycogène disponible.',
    desc: 'Le repas est encore en cours de traitement : la glycémie monte, l’insuline reste haute, le corps stocke plutôt qu’il ne puise.' },
  { until: 12, label: 'post-absorptif', note: 'Glycogène en baisse, les graisses commencent à être mobilisées.',
    desc: 'La glycémie redescend et le foie libère son glycogène pour la maintenir. Le corps vit encore sur les réserves du dernier repas.' },
  { until: 16, label: 'lipolyse', note: 'Oxydation des graisses majoritaire.',
    desc: 'Les réserves de glycogène s’épuisent : le corps puise dans les graisses, qui deviennent le carburant dominant.' },
  { until: 24, label: 'cétose', note: 'Corps cétoniques en hausse, appétit souvent plus stable.',
    desc: 'Le foie fabrique des corps cétoniques, que le cerveau utilise à la place du glucose. L’appétit est souvent plus stable.' },
  { until: Infinity, label: 'jeûne prolongé', note: 'Au-delà de 24 h : à aborder avec prudence et de l’eau.',
    desc: 'Autophagie et renouvellement cellulaire s’installent. À mener avec prudence : bois de l’eau et surveille ton ressenti.' },
];

/* ── frise des phases : où j'en suis, et chaque étape expliquée ── */
const PHASE_SPAN = (i) => {
  const from = i === 0 ? 0 : PHASES[i - 1].until;
  const to = PHASES[i].until;
  return `${from} → ${to === Infinity ? '24 h et plus' : `${to} h`}`;
};

function renderPhasesSheet(hoursIn, target) {
  const hrs = Math.max(0, Number(hoursIn) || 0);
  const idx = phaseFor(Math.max(hrs, 0.0001));
  const pos = Math.min(hrs, 24) / 24 * 100;
  const goal = target ? Math.min(Number(target), 24) / 24 * 100 : null;
  const boundary = PHASES[idx].until;
  const nextPhase = PHASES[idx + 1];

  const header = hrs > 0
    ? `<div class="tl-head"><span class="tl-elapsed">${fmtH(hrs)}</span>
         <span class="tl-now">${esc(PHASES[idx].label)}</span></div>
       <p class="tl-meta">${boundary === Infinity
          ? 'Au-delà de 24 h : boire, saler raisonnablement, et s’arrêter au moindre malaise.'
          : `Prochaine étape « ${esc(nextPhase ? nextPhase.label : '—')} » dans ${fmtH(boundary - hrs)}.`}</p>`
    : `<div class="tl-head"><span class="tl-elapsed">—</span><span class="tl-now">aucun jeûne</span></div>
       <p class="tl-meta">Les cinq étapes se comptent à partir du dernier repas.</p>`;

  const gauge = hrs > 0 ? `
    <div class="tl-gauge" aria-hidden="true">
      <div class="tl-bar"><span style="width:${pos.toFixed(1)}%"></span></div>
      ${goal != null ? `<i class="tl-goal${goal > 78 ? ' tl-goal--end' : ''}" style="left:${goal.toFixed(1)}%">` +
          `<b>objectif ${String(target).replace('.', ',')} h</b></i>` : ''}
      <i class="tl-dot" style="left:${pos.toFixed(1)}%"></i>
      <div class="tl-scale">
        <i style="left:0">0 h</i><i style="left:16.7%">4 h</i><i style="left:50%">12 h</i>
        <i style="left:66.7%">16 h</i><i style="left:100%">24 h</i>
      </div>
    </div>` : '';

  const steps = PHASES.map((ph, i) => {
    const st = hrs <= 0 ? 'next' : (i < idx ? 'done' : (i === idx ? 'now' : 'next'));
    const flag = st === 'now' ? 'vous êtes ici' : (st === 'done' ? 'terminée' : '');
    return `<li class="tl-step ${st}">
      <div class="tl-line"><span class="tl-pin"></span>
        <span class="tl-when">${PHASE_SPAN(i)}</span>
        ${flag ? `<span class="tl-flag">${flag}</span>` : ''}</div>
      <div class="tl-name">${esc(ph.label.charAt(0).toUpperCase() + ph.label.slice(1))}</div>
      <p class="tl-desc">${esc(ph.desc)}</p>
    </li>`;
  }).join('');

  $('#sheetTitle').textContent = 'Les phases du jeûne';
  $('#sheetBody').innerHTML = `${header}${gauge}<ol class="tl">${steps}</ol>
    <p class="tl-foot">Repères physiologiques généraux, pas un avis médical : chaque corps suit son rythme.</p>`;
}

function openPhasesSheet() {
  const f = state.fasting || {};
  const cur = f.current;
  const hours = cur ? (Date.now() - new Date(cur.started_at).getTime()) / 3600000 : 0;
  const target = Number((cur && cur.protocol_hours) || f.protocol_hours || 16);
  renderPhasesSheet(Math.max(0, hours), target);
  sheet.hidden = false; backdrop.hidden = false;
  window.__phasesLive = true;
}

function phaseFor(hours) {
  return PHASES.findIndex((p) => hours < p.until);
}

const fmtH = (h) => {
  const m = Math.max(0, Math.round(h * 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
};

/* Affichage simple : le nom de la phase, une barre de progression dans cette
   phase, et le temps restant avant la suivante. Pas d'échelle à cinq segments. */
function renderPhases(current, target) {
  const hours = current ? (Date.now() - new Date(current.started_at).getTime()) / 3600000 : 0;
  updatePhaseCursor(hours, target);
}

function updatePhaseCursor(hours, target) {
  const nameEl = $('#phaseName');
  if (!nameEl) return;
  const fill = $('#phaseFill');
  const badge = $('#phaseBadge');
  const hint = $('#phaseHint');
  const desc = $('#phaseDesc');

  if (!(hours > 0)) {
    nameEl.textContent = 'Phase';
    badge.textContent = '—';
    badge.className = 'badge';
    fill.style.width = '0%';
    hint.textContent = 'Pas encore de jeûne en cours.';
    if (desc) desc.textContent = 'Démarre un jeûne pour voir où tu en es et ce qui se passe dans ton corps.';
    return;
  }

  const idx = phaseFor(hours);
  const phase = PHASES[idx];
  const from = idx === 0 ? 0 : PHASES[idx - 1].until;
  const to = phase.until === Infinity ? Math.max(hours + 1, target || 24) : phase.until;
  const pct = Math.max(0, Math.min(1, (hours - from) / Math.max(0.1, to - from)));

  nameEl.textContent = phase.label.charAt(0).toUpperCase() + phase.label.slice(1);
  badge.textContent = fmtH(hours);
  badge.className = 'badge pulse';
  fill.style.width = `${Math.round(pct * 100)}%`;
  // Ce que la phase veut dire, dit simplement : c'est la question qu'on se pose
  // en regardant la barre d'avancement.
  if (desc) desc.textContent = phase.desc;

  // La frise, si elle est ouverte, suit le compteur : on ne la reconstruit
  // qu'au changement de minute pour ne pas repeindre le DOM chaque seconde.
  if (window.__phasesLive && $('#sheetTitle').textContent === 'Les phases du jeûne') {
    const stamp = Math.floor(hours * 60);
    if (window.__phasesStamp !== stamp) {
      window.__phasesStamp = stamp;
      renderPhasesSheet(hours, target);
    }
  }

  const remaining = to - hours;
  const next = idx + 1 < PHASES.length ? PHASES[idx + 1].label : null;
  hint.textContent = remaining > 0.05 && next
    ? `${fmtH(remaining)} avant « ${next} ».`
    : phase.note;
}

/* ─────────────── SÉRIES & POIDS ─────────────── */
async function loadFastStats() {
  try {
    const s = await api('/api/fasting/stats');
    state.stats = s;
    const cells = [
      ['Série', `${s.streak_days} j`, 'jours consécutifs'],
      ['Record', `${s.longest_hours} h`, 'jeûne le plus long'],
      ['Moyenne 7 j', `${s.average_7d} h`, 'jeûnes terminés'],
      ['Total', `${s.sessions}`, 'jeûnes réalisés'],
    ];
    $('#fastStats').innerHTML = cells.map(([label, value, sub]) => `
      <div class="stat"><span class="stat-v">${esc(value)}</span>
      <span class="stat-l">${esc(label)}</span>
      <span class="hint" style="font-size:.68rem">${esc(sub)}</span></div>`).join('');
  } catch { /* silencieux */ }
}

async function loadWeight() {
  try {
    const w = await api('/api/weight?days=120');
    state.weight = w;
    const badge = $('#weightDelta');
    if (w.latest) {
      badge.textContent = w.delta == null
        ? `${w.latest.kg} kg`
        : `${w.delta > 0 ? '+' : ''}${w.delta} kg`;
      badge.className = 'badge' + (w.delta == null ? '' : w.delta < 0 ? ' ok' : ' off');
      $('#weightHint').textContent =
        `${w.points.length} mesure(s) · dernière le ${frDate(w.latest.date)}`;
    } else {
      badge.textContent = '—';
      badge.className = 'badge';
      $('#weightHint').textContent = 'Aucune mesure enregistrée.';
    }
    drawWeight(w.points);
  } catch { /* silencieux */ }
}

function drawWeight(points) {
  const svg = $('#weightSpark');
  if (!points.length) { svg.innerHTML = ''; return; }
  const W = 300, H = 64, pad = 8;
  const values = points.map((p) => p.kg);
  const min = Math.min(...values), max = Math.max(...values);
  const span = Math.max(0.4, max - min);
  const xy = points.map((p, i) => {
    const x = pad + (i * (W - 2 * pad)) / Math.max(1, points.length - 1);
    const y = H - pad - ((p.kg - min) / span) * (H - 2 * pad);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  svg.innerHTML = `
    <polyline points="${xy.join(' ')}" fill="none" stroke="var(--accent)"
      stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${xy[xy.length - 1].split(',')[0]}" cy="${xy[xy.length - 1].split(',')[1]}"
      r="3.5" fill="var(--accent)"/>`;
}

$('#weightSave').addEventListener('click', async () => {
  const kg = Number($('#weightInput').value);
  if (!kg || kg < 20 || kg > 400) { toast('Poids invraisemblable'); return; }
  try {
    await api('/api/weight', { method: 'POST', body: { kg, day: localDay() } });
    $('#weightInput').value = '';
    await loadWeight();
    // Santé Connect attend un instant précis : on enregistre l'heure réelle.
    hcWriteWeight(kg, new Date().toISOString());
    toast('Poids enregistré');
  } catch (e) { toast(e.message); }
});

/* ─────────────── CONNEXION SOMMEIL ─────────────── */
async function loadSleepStatus() {
  try {
    const s = await api('/api/sleep/status');
    state.sleepStatus = s;
    if (window.VITAL_LOCAL) {
      const badge = $('#sleepLinkState');
      const hint = $('#sleepLinkHint');
      if (badge) {
        badge.textContent = s.nights ? 'local' : 'aucune nuit';
        badge.className = 'badge' + (s.nights ? ' ok' : ' off');
      }
      if (hint) {
        hint.textContent = s.error
          ? `Lecture impossible : ${s.error}`
          : (s.nights
            ? `${s.nights} nuit(s) lues dans Sleep as Android, sur cet appareil.`
            : 'Aucune nuit lue — ouvre les Réglages pour autoriser l’accès à Sleep as Android.');
      }
      return;
    }
    const badge = $('#sleepLinkState');
    if (s.live) {
      badge.textContent = 'actif';
      badge.className = 'badge ok';
      $('#sleepLinkHint').textContent =
        `${s.events_48h} événement(s) sur 48 h · ${s.nights} nuit(s) en base`;
    } else {
      badge.textContent = s.nights ? 'archive' : 'non connecté';
      badge.className = 'badge' + (s.nights ? '' : ' off');
      $('#sleepLinkHint').textContent = s.nights
        ? `${s.nights} nuit(s) importée(s) · aucune activité récente`
        : 'Aucun événement reçu. Suis les étapes ci-dessous.';
    }
  } catch { /* silencieux */ }
}

$('#sleepTest').addEventListener('click', async () => {
  const out = $('#csvResult');
  out.hidden = false;
  out.textContent = 'Envoi du test…';
  try {
    await api('/api/sleep/webhook', {
      method: 'POST',
      body: { event: 'vital_test', value1: new Date().toISOString() },
    });
    await loadSleepStatus();
    out.textContent = 'Test reçu par le serveur — le canal est ouvert.';
    $('#statusDot').classList.remove('off');
  } catch (e) {
    out.textContent = `Échec : ${e.message}`;
  }
});

/* ─────────────── actions rapides ─────────────── */
$$('.tile[data-goto]').forEach((t) => t.addEventListener('click', () => showView(t.dataset.goto)));

$('#quickFast').addEventListener('click', async () => {
  if (state.fasting?.current) { showView('fast'); return; }
  try {
    await api('/api/fasting/start', { method: 'POST', body: {} });
    toast('Jeûne démarré');
    loadHome();
  } catch (e) { toast(e.message); }
});

$('#quickFood').addEventListener('click', () => {
  showView('food');
  setTimeout(() => $('#foodQuery')?.focus(), 250);
});

$('#quickSleep').addEventListener('click', () => {
  showView('sleep');
  setTimeout(() => $('#csvImport')?.click(), 350);
});

$('#customApply').addEventListener('click', async () => {
  const hours = Number($('#customHours').value);
  if (!hours || hours < 8 || hours > 48) { toast('Entre 8 et 48 heures'); return; }
  try {
    await api('/api/fasting/protocol', { method: 'POST', body: { protocol_hours: hours } });
    $('#customHours').value = '';
    loadFasting();
    toast(`Objectif : ${hours} h`);
  } catch (e) { toast(e.message); }
});

if ('serviceWorker' in navigator && !window.VITAL_LOCAL) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => { reg.update().catch(() => {}); })
      .catch(() => {});
  });
  // Un nouveau worker prend la main : la page tourne encore sur les anciens
  // fichiers, on la recharge une fois. Un premier chargement (page encore non
  // contrôlée) ne déclenche pas de rechargement.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !hadController) return;
    reloaded = true;
    location.reload();
  });
}

/* ─────────────── RÉGLAGES ─────────────── */
const SLEEP_PERM_LABEL = {
  granted: 'accordée', denied: 'refusée', missing: 'app absente', unknown: 'inconnue',
};

/* ─────────────── SANTÉ CONNECT ─────────────── */
/* Magasin de données local à l'appareil : rien ne quitte le téléphone. Vital y
   lit l'activité qu'une autre application y a déposée (Google Fit, Samsung
   Health, podomètre) et y écrit ce qu'il mesure lui-même. Les deux
   préférences restent sur l'appareil, hors export. */
const HC_READ_KEY = 'vital.hc.read';
const HC_WRITE_KEY = 'vital.hc.write';
const HC_ACTIVITY_KEY = 'vital.hc.activity';
/** Heures conventionnelles : Santé Connect exige un intervalle, l'app ne
    stocke pas l'heure du repas. Le contenu (kcal, macros) est le vrai. */
const MEAL_HOUR = { breakfast: ['08:00', '08:30'], lunch: ['12:30', '13:00'], dinner: ['20:00', '20:30'], snack: ['16:30', '16:45'] };

function hcNative() { return window.VitalHealth || null; }
function hcPref(k) { return localStorage.getItem(k) === '1'; }
function hcSetPref(k, v) { localStorage.setItem(k, v ? '1' : '0'); }

function hcStatus() {
  const n = hcNative();
  const empty = { available: false, sdk: 0, granted: [], canRead: false, canWrite: false };
  if (!n) return empty;
  try { return JSON.parse(n.status()); } catch (e) { return empty; }
}

/** Activité du jour, si elle a été lue aujourd'hui (sinon elle ne vaut rien). */
function hcActivityToday() {
  if (!hcPref(HC_READ_KEY)) return null;
  try {
    const a = JSON.parse(localStorage.getItem(HC_ACTIVITY_KEY) || 'null');
    if (!a || !a.ok || !a.at || String(a.at).slice(0, 10) !== localDay()) return null;
    return a.today || null;
  } catch (e) { return null; }
}

function hcActivityWeek() {
  try {
    const a = JSON.parse(localStorage.getItem(HC_ACTIVITY_KEY) || 'null');
    return a && a.ok ? a : null;
  } catch (e) { return null; }
}

function readActivity(days = 7) {
  const n = hcNative();
  if (!n || !hcPref(HC_READ_KEY)) return;
  if (!hcStatus().canRead) return;
  n.readActivity(days, 'hc-read');
}

/** Écrit la pesée si l'écriture est activée et autorisée. */
function hcWriteWeight(kg, isoTime) {
  const n = hcNative();
  if (!n || !hcPref(HC_WRITE_KEY)) return;
  if (!hcStatus().canWrite) return;
  n.writeWeight(kg, isoTime, 'hc-write');
}

/* Rapport de synchronisation : on compte les écritures en vol et on annonce le
   résultat une fois, jamais une notification par appel. */
let hcReport = null;
/** Dernier retour du système sur les autorisations, affiché dans la carte. */
let hcLastOutcome = null;
function hcOpenReport(pending) { hcReport = { pending, parts: [], errors: [] }; }
function hcDone(kind, label, data) {
  if (!hcReport) return;
  const written = (data && data.written) || 0;
  const problems = (data && data.problems) || [];
  if (written > 0) hcReport.parts.push(`${written} ${label}`);
  if (problems.length) {
    // Le système dit pourquoi, en clair : on le remonte tel quel.
    hcReport.errors.push(`${label} : ${problems.length} refusé(s) — ${problems[0]}`);
  } else if (!written && data) {
    hcReport.errors.push(`${label} : ` + String(data.error || 'refus')
      + (data.detail ? ` — ${data.detail}` : '')
      + (data.where ? ` [${data.where}]` : ''));
  }
  if (--hcReport.pending > 0) return;
  const r = hcReport;
  hcReport = null;
  const msg = r.errors.length
    ? `Santé Connect : ${r.parts.join(', ') || 'rien'} · ${r.errors[0]}`
    : `Santé Connect : ${r.parts.join(', ')} envoyés.`;
  hcLastOutcome = msg;
  toast(msg);
  const line = document.getElementById('settingsHc');
  if (line) { line.hidden = false; line.textContent = msg; }
}

window.VitalHealthCB = (tag, payload) => {
  let d = {};
  try { d = JSON.parse(payload); } catch (e) { d = { ok: false, error: 'illisible' }; }

  if (tag === 'hc-perm') {
    const granted = (d.granted || []).length;
    const asked = (d.requested || []).length;
    const ok = !!(d.canRead || d.canWrite);
    // Un refus, un écran refermé et une panne du pont ne doivent pas se
    // ressembler : on dit lequel des trois.
    const msg = d.error
      ? `Échec du système : ${d.error}${d.detail ? ' — ' + d.detail : ''}`
      : ok
        ? `Autorisé : ${granted} autorisation(s) sur ${asked}.`
        : `Le système n’a accordé aucune autorisation (${granted} sur ${asked}, retour « ${d.reason || '?'} »).`;
    hcLastOutcome = msg + ((d.granted || []).length ? ` · ${d.granted.join(', ')}` : '');
    toast(msg);
    const line = document.getElementById('settingsHc');
    if (line) { line.hidden = false; line.textContent = hcLastOutcome; }
    if (ok) {
      if (hcPref(HC_READ_KEY)) readActivity(7);
      if (!document.getElementById('view-settings').hidden) renderSettings();
    }
  } else if (tag === 'hc-read') {
    localStorage.setItem(HC_ACTIVITY_KEY, JSON.stringify(d));
    loadFood();
    if (!document.getElementById('view-settings').hidden) renderSettings();
  } else if (tag === 'hc-test') {
    const msg = d.ok
      ? `Test réussi : écriture puis effacement d’un enregistrement neutre (${d.delete === 'ok' ? 'effacé' : 'effacement : ' + d.delete}).`
      : `Test refusé — ${d.error ? d.error + ' — ' : ''}${d.insert || '?'}`;
    hcLastOutcome = msg;
    toast(d.ok ? 'Test d’écriture réussi.' : 'Test d’écriture refusé.');
    const line = document.getElementById('settingsHc');
    if (line) { line.hidden = false; line.textContent = msg; }
    if (d.ok && !document.getElementById('view-settings').hidden) renderSettings();
  } else if (tag === 'hc-write') {
    if (!d.ok) {
      hcLastOutcome = `Écriture refusée : ${d.error || 'refus'}${d.detail ? ' — ' + d.detail : ''}${d.where ? ' · ' + d.where : ''}`;
      toast(`Santé Connect : ${d.error || 'refus'}${d.detail ? ' — ' + d.detail : ''}`);
      const line = document.getElementById('settingsHc');
      if (line) { line.hidden = false; line.textContent = hcLastOutcome; }
    }
  } else if (tag === 'hc-sync-weight') {
    hcDone('weight', 'pesée', d);
  } else if (tag === 'hc-sync-sleep') {
    hcDone('sleep', 'nuits', d);
  } else if (tag === 'hc-sync-nutrition') {
    hcDone('meals', 'repas', d);
  }
};

/** Envoie la pesée la plus récente, les 7 dernières nuits et les 7 derniers jours. */
async function syncHealthConnect() {
  const n = hcNative();
  if (!n) { toast('Santé Connect indisponible sur cet appareil.'); return; }
  if (!hcStatus().canWrite) { toast('Autorise d’abord Santé Connect.'); return; }

  const iso = (ms) => new Date(ms).toISOString();
  let nights = [];
  let meals = [];

  // pesée la plus récente
  let latest = null;
  try {
    const w = await api('/api/weight?days=120');
    latest = w.latest || null;
  } catch (e) { /* silencieux */ }

  // nuits, avec leurs phases
  try {
    const list = await api('/api/sleep?limit=7');
    for (const nt of list) {
      let segs = [];
      try {
        const det = await api(`/api/sleep/night/${nt.night_date}`);
        segs = (det.segments || []).map((x) => ({ stage: x.stage, start: iso(x.from), end: iso(x.to) }));
      } catch (e) { /* nuit sans détail : durée seule */ }
      const start = nt.started_at || (segs[0] && segs[0].start);
      const end = nt.ended_at || (segs.length ? segs[segs.length - 1].end : null);
      if (start && end) {
        nights.push({
          id: nt.night_date,
          start: iso(new Date(start).getTime()),
          end: iso(new Date(end).getTime()),
          title: `Nuit du ${frDate(nt.night_date)}`,
          stages: segs,
        });
      }
    }
  } catch (e) { /* silencieux */ }

  // repas des 7 derniers jours, un enregistrement par repas et par jour
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    try {
      const log = await api(`/api/log?day=${day}`);
      for (const m of MEAL_ORDER) {
        const items = (log.entries || []).filter((e) => e.meal === m);
        if (!items.length) continue;
        const tot = items.reduce((a, e) => ({
          kcal: a.kcal + (Number(e.kcal) || 0),
          protein: a.protein + (Number(e.protein) || 0),
          carbs: a.carbs + (Number(e.carbs) || 0),
          fat: a.fat + (Number(e.fat) || 0),
        }), { kcal: 0, protein: 0, carbs: 0, fat: 0 });
        const [h0, h1] = MEAL_HOUR[m] || ['12:00', '12:30'];
        meals.push({
          id: `${day}-${m}`,
          meal: m,
          name: `${MEAL_INFO[m].label} · ${items.length} aliment(s)`,
          start: new Date(`${day}T${h0}:00`).toISOString(),
          end: new Date(`${day}T${h1}:00`).toISOString(),
          ...tot,
        });
      }
    } catch (e) { /* silencieux */ }
  }

  const calls = (latest ? 1 : 0) + (nights.length ? 1 : 0) + (meals.length ? 1 : 0);
  if (!calls) { toast('Rien à envoyer.'); return; }
  hcOpenReport(calls);
  // Instant ISO complet : le pont lit un Instant, pas une date locale.
  if (latest) n.writeWeight(latest.kg, new Date(`${latest.date}T08:00:00`).toISOString(), 'hc-sync-weight');
  if (nights.length) n.writeSleep(JSON.stringify({ nights }), 'hc-sync-sleep');
  if (meals.length) n.writeNutrition(JSON.stringify({ meals }), 'hc-sync-nutrition');
  if (hcPref(HC_READ_KEY)) setTimeout(() => readActivity(7), 2500);
}

/* ─────────────── CALCULATEUR D'OBJECTIF ─────────────── */
/* Mifflin-St Jeor pour la dépense de repos, puis un facteur d'activité.
   Les protéines et les lipides se calculent au poids corporel, les glucides
   prennent le reste : c'est l'ordre qui compte, pas des pourcentages ronds. */
const BODY_KEY = 'vital.body';

function bodyProfile() {
  try { return JSON.parse(localStorage.getItem(BODY_KEY) || 'null') || {}; } catch (e) { return {}; }
}

function saveBodyProfile(p) {
  localStorage.setItem(BODY_KEY, JSON.stringify(p));
}

function calcTargets() {
  const sex = $('#calcSex').value;
  const age = Number($('#calcAge').value);
  const h = Number($('#calcHeight').value);
  const w = Number($('#calcWeight').value);
  const act = Number($('#calcActivity').value);
  const mode = $('#calcGoal').value;
  const rate = Number($('#calcRate').value) || 0.5;

  if (!(age >= 14 && age <= 99)) return { error: 'Âge : entre 14 et 99 ans.' };
  if (!(h >= 120 && h <= 220)) return { error: 'Taille : entre 120 et 220 cm.' };
  if (!(w >= 30 && w <= 250)) return { error: 'Poids : entre 30 et 250 kg.' };

  // Mifflin-St Jeor.
  const bmr = 10 * w + 6.25 * h - 5 * age + (sex === 'h' ? 5 : -161);
  const tdee = bmr * act;

  // 7 700 kcal par kilo : un rythme hebdomadaire devient un écart quotidien.
  const direction = mode === 'cut' ? -1 : mode === 'bulk' ? 1 : 0;
  const delta = (direction * rate * 7700) / 7;
  let target = tdee + delta;
  // Un déficit de plus de 25 % de la dépense se paie en muscle : on le plafonne.
  const capped = mode === 'cut' ? Math.max(tdee * 0.75, target) : target;
  const kcal = Math.round(capped / 10) * 10;

  // Protéines 2,0 g/kg en perte, 1,8 sinon ; lipides 0,9 g/kg avec un plancher
  // à 20 % des kcal ; glucides = ce qui reste.
  const protein = Math.round((mode === 'cut' ? 2.0 : 1.8) * w);
  const fat = Math.max(Math.round(0.9 * w), Math.round((kcal * 0.2) / 9));
  const carbs = Math.round((kcal - protein * 4 - fat * 9) / 4);

  return {
    bmr: Math.round(bmr),
    tdee: Math.round(tdee),
    kcal,
    protein,
    fat,
    carbs,
    mode,
    rate,
    capped: capped !== target,
    weight: w,
  };
}

function renderCalcOut(t) {
  const out = $('#calcOut');
  if (!out) return;
  out.hidden = false;
  if (t.error) {
    out.innerHTML = `<p class="hint">${esc(t.error)}</p>`;
    return;
  }
  const fr = (v) => Number(v).toLocaleString('fr-FR');
  out.innerHTML = `
    <div class="kv"><span>Métabolisme de repos</span><b>${fr(t.bmr)} kcal</b></div>
    <div class="kv"><span>Dépense estimée</span><b>${fr(t.tdee)} kcal</b></div>
    <div class="kv"><span>Objectif calculé</span><b>${fr(t.kcal)} kcal</b></div>
    <div class="kv"><span>Protéines</span><b>${fr(t.protein)} g</b></div>
    <div class="kv"><span>Glucides</span><b>${fr(t.carbs)} g</b></div>
    <div class="kv"><span>Lipides</span><b>${fr(t.fat)} g</b></div>
    <p class="hint">${t.capped
      ? `Déficit plafonné à 25 % de la dépense : au-delà, on perd surtout du muscle.`
      : `${t.mode === 'maintain' ? 'Maintien' : `${t.rate} kg par semaine`} · protéines ${(t.protein / t.weight).toFixed(1)} g/kg, lipides ${(t.fat / t.weight).toFixed(1)} g/kg.`}</p>
    <div class="links"><button class="btn" data-act="calc-apply">Appliquer à mes objectifs</button></div>`;
  out.dataset.kcal = String(t.kcal);
  out.dataset.protein = String(t.protein);
}

async function renderSettings() {
  const body = $('#settingsBody');
  if (!body) return;
  const local = !!window.VITAL_LOCAL;
  const native = window.VitalNative || null;
  const version = native && native.appVersion ? native.appVersion() : '—';
  const sub = $('#settingsSub');
  if (sub) sub.textContent = local
    ? 'Tout reste sur cet appareil — aucun serveur.'
    : 'Version hébergée : les données sont sur lilith.';

  let c = null;
  if (local && window.LocalAPI && window.LocalAPI.counts) {
    try { c = await window.LocalAPI.counts(); } catch (e) { /* silencieux */ }
  }
  // Le protocole de jeûne se règle aussi ici : on lit l'état courant avant de
  // construire la page, sinon l'onglet Réglages afficherait une valeur périmée.
  let fasting = state.fasting;
  if (!fasting || !fasting.protocols) {
    try { fasting = await api('/api/fasting'); state.fasting = fasting; } catch (e) { fasting = null; }
  }
  const g0 = goals();
  const hc = hcStatus();
  const hcReadOn = hcPref(HC_READ_KEY);
  const hcWriteOn = hcPref(HC_WRITE_KEY);
  const hcAct = hcActivityWeek();
  const hcLabel = !hc.available ? 'indisponible'
    : (hc.canRead || hc.canWrite) ? 'connecté' : 'à autoriser';
  const hcGrantedLine = hc.available && hc.needed
    ? `${(hc.granted || []).length} / ${hc.needed.length}`
    : '—';
  const hcActLine = hcAct && hcAct.week
    ? `${Number(hcAct.week.steps || 0).toLocaleString('fr-FR')} pas · ${hcAct.week.kcal} kcal (${hcAct.days} j)`
    : '—';
  const ph = fasting ? fasting.protocol_hours : null;
  const windowText = ph === null
    ? '—'
    : (ph >= 24 ? 'Aucune fenêtre alimentaire : le jeûne couvre la journée entière.'
                : `${24 - ph} h pour manger, ${ph} h de jeûne.`);

  const perm = native && native.sleepPermission ? native.sleepPermission() : 'unknown';
  let notif = null;
  if (native && native.notificationState) {
    try { notif = JSON.parse(native.notificationState()); } catch (e) { notif = null; }
  }

  body.innerHTML = `
    <p class="group-title">Alimentation</p>
    <div class="card">
      <div class="card-head"><h2>Repas suivis</h2>
        <span class="badge" id="settingsMealsBadge">${enabledMeals().length}/${MEAL_ORDER.length}</span></div>
      <p class="hint">Ce que tu ne suis pas disparaît de l’onglet Alimentation : plus de
        pastille, plus de section vide.</p>
      <div class="toggles">
        ${MEAL_ORDER.map((m) => `
          <label class="toggle">
            <span class="t-label">${MEAL_INFO[m].icon} ${MEAL_INFO[m].label}</span>
            <input type="checkbox" data-meal-toggle="${m}" ${isMealEnabled(m) ? 'checked' : ''}/>
            <span class="t-track"><span class="t-knob"></span></span>
          </label>`).join('')}
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Objectif</h2>
        <span class="badge" id="settingsGoalBadge">${g0.kcal} kcal</span></div>
      <p class="hint">Sert de référence à l’anneau du jour et aux barres de l’accueil.
        Sans objectif de protéines, la répartition de référence est
        ${g0.proteinTarget} g de protéines, ${g0.carbTarget} g de glucides,
        ${g0.fatTarget} g de lipides.</p>
      <div class="kv"><span>Calories</span>
        <input class="input num" id="goalKcal" type="number" inputmode="numeric"
               min="500" max="9000" step="50" value="${g0.kcal}"/></div>
      <div class="kv"><span>Protéines (g)</span>
        <input class="input num" id="goalProtein" type="number" inputmode="numeric"
               min="20" max="500" step="5" placeholder="auto" value="${g0.protein || ''}"/></div>
      <div class="links"><button class="btn" data-act="save-goal">Enregistrer</button></div>
      <p class="hint" id="settingsGoalOut" hidden></p>
    </div>

    <div class="card">
      <div class="card-head"><h2>Calculateur d’objectif</h2>
        <span class="badge" id="calcBadge">Mifflin-St Jeor</span></div>
      <p class="hint">Dépense de repos par la formule de Mifflin-St Jeor, puis le niveau
        d’activité. Le résultat remplit l’objectif du dessus.</p>
      <div class="row two">
        <label class="field"><span>Sexe</span>
          <select class="input" id="calcSex">
            <option value="h">Homme</option>
            <option value="f">Femme</option>
          </select></label>
        <label class="field"><span>Âge</span>
          <input class="input" id="calcAge" type="number" inputmode="numeric" min="14" max="99" step="1" placeholder="ans"/></label>
      </div>
      <div class="row two">
        <label class="field"><span>Taille</span>
          <input class="input" id="calcHeight" type="number" inputmode="numeric" min="120" max="220" step="1" placeholder="cm"/></label>
        <label class="field"><span>Poids</span>
          <input class="input" id="calcWeight" type="number" inputmode="decimal" min="30" max="250" step="0.1" placeholder="kg"/></label>
      </div>
      <label class="field"><span>Activité</span>
        <select class="input" id="calcActivity">
          <option value="1.2">Sédentaire — peu de marche</option>
          <option value="1.375">Léger — 1 à 3 séances par semaine</option>
          <option value="1.55">Modéré — 3 à 5 séances</option>
          <option value="1.725">Soutenu — 6 à 7 séances</option>
        </select></label>
      <label class="field"><span>Objectif</span>
        <select class="input" id="calcGoal">
          <option value="cut">Perdre du poids</option>
          <option value="maintain">Maintenir</option>
          <option value="bulk">Prendre du poids</option>
        </select></label>
      <label class="field" id="calcRateField"><span>Rythme</span>
        <select class="input" id="calcRate">
          <option value="0.25">0,25 kg par semaine</option>
          <option value="0.5" selected>0,5 kg par semaine</option>
          <option value="0.75">0,75 kg par semaine</option>
        </select></label>
      <div class="links"><button class="btn ghost" data-act="calc">Calculer</button></div>
      <div id="calcOut" hidden></div>
    </div>

    <p class="group-title">Jeûne</p>
    <div class="card">
      <div class="card-head"><h2>Protocole</h2>
        <span class="badge" id="settingsProtocolBadge">${ph === null ? '—' : `${ph} h`}</span></div>
      <div class="chips" id="settingsProtocolChips"></div>
      <p class="hint">${esc(windowText)} S’applique aux prochains jeûnes ; un jeûne en cours
        garde le protocole avec lequel il a été lancé.</p>
    </div>

    ${local ? `
    <p class="group-title">Santé Connect</p>
    <div class="card">
      <div class="card-head"><h2>Activité et partage</h2>
        <span class="badge ${hc.available && (hc.canRead || hc.canWrite) ? 'ok' : 'off'}">${hcLabel}</span></div>
      <p class="hint">Le magasin de données d’Android, <b>sur le téléphone</b> : rien ne
        part sur un serveur, Vital ne fait aucun appel réseau. Il y lit l’activité
        déposée par une autre application — Google Fit, Samsung Health ou le podomètre —
        et y écrit ce qu’il mesure lui-même. Attention : Google Fit n’alimente la mesure
        que s’il est lui-même relié à ce magasin.</p>
      <div class="toggles">
        <label class="toggle">
          <span class="t-label">Lire mon activité (pas, calories)</span>
          <input type="checkbox" data-hc-toggle="read" ${hcReadOn ? 'checked' : ''}/>
          <span class="t-track"><span class="t-knob"></span></span>
        </label>
        <label class="toggle">
          <span class="t-label">Écrire mes données (poids, nuits, repas)</span>
          <input type="checkbox" data-hc-toggle="write" ${hcWriteOn ? 'checked' : ''}/>
          <span class="t-track"><span class="t-knob"></span></span>
        </label>
      </div>
      <div class="links">
        <button class="btn ghost" data-act="hc-perm">Autoriser</button>
        <button class="btn ghost" data-act="hc-sync">Synchroniser</button>
        <button class="btn ghost" data-act="hc-open">Ouvrir Santé Connect</button>
        <button class="btn ghost" data-act="hc-test">Tester l’écriture</button>
      </div>
      <div class="kv"><span>Autorisations accordées</span><b>${hcGrantedLine}</b></div>
      <div class="kv"><span>Déclarées au système</span><b>${(hc.declared || []).length}</b></div>
      <div class="kv"><span>Composant de justification</span><b>${hc.rationale ? 'présent' : 'absent'}</b></div>
      <div class="kv"><span>Activité lue</span><b>${esc(hcActLine)}</b></div>
      <p class="hint" id="settingsHc" ${hcLastOutcome ? '' : 'hidden'}>${esc(hcLastOutcome || '')}</p>
    </div>
    ` : ''}

    <p class="group-title">Application</p>
    <div class="card">
      <div class="card-head"><h2>Application</h2>
        <span class="badge ${local ? 'ok' : ''}">${local ? 'locale' : 'hébergée'}</span></div>
      <div class="kv"><span>Version</span><b>${esc(version)}</b></div>
      <div class="kv"><span>Mode</span><b>${local ? 'sans serveur' : 'serveur lilith'}</b></div>
      <div class="links">
        <button class="btn ghost" data-act="update">Vérifier les mises à jour</button>
      </div>
      <p class="hint" id="settingsUpdate" hidden></p>
    </div>
    ${local ? `
    <div class="card">
      <div class="card-head"><h2>Données</h2></div>
      <div class="kv"><span>Jeûnes</span><b>${c ? c.fasting : '—'}</b></div>
      <div class="kv"><span>Repas</span><b>${c ? c.log : '—'}</b></div>
      <div class="kv"><span>Aliments</span><b>${c ? c.foods : '—'}</b></div>
      <div class="kv"><span>Nuits</span><b>${c ? c.nights : '—'}</b></div>
      <div class="kv"><span>Pesées</span><b>${c ? c.weight : '—'}</b></div>
      <div class="links">
        <button class="btn ghost" data-act="export">Exporter</button>
        <button class="btn ghost" data-act="import">Importer</button>
        <button class="btn ghost danger" data-act="clear">Effacer</button>
      </div>
      <p class="hint">L’export est un JSON lisible, à conserver hors du téléphone.</p>
    </div>
    <div class="card">
      <div class="card-head"><h2>Sleep as Android</h2>
        <span class="badge ${perm === 'granted' ? 'ok' : 'off'}">${SLEEP_PERM_LABEL[perm] || perm}</span></div>
      <p class="hint">Lecture directe des nuits sur l’appareil. La permission
        <code>com.urbandroid.sleep.READ</code> doit être accordée à l’exécution —
        la déclarer dans le manifeste ne suffit pas.</p>
      <div class="links">
        <button class="btn ghost" data-act="sleep-perm">Autoriser l’accès</button>
        <button class="btn ghost" data-act="sleep-sync">Relire les nuits</button>
        <button class="btn ghost" data-act="sleep-diag">Diagnostic</button>
      </div>
      <p class="hint" id="settingsSleep" hidden></p>
    </div>` : ''}
  `;

  if (local) {
    const ok = notif ? (notif.permission && notif.enabled) : false;
    body.insertAdjacentHTML('beforeend', `
      <div class="card">
        <div class="card-head"><h2>Notifications</h2>
          <span class="badge ${ok ? 'ok' : 'off'}">${ok ? 'actives' : 'bloquées'}</span></div>
        <div class="kv"><span>Permission</span><b>${notif ? (notif.permission ? 'accordée' : 'refusée') : '—'}</b></div>
        <div class="kv"><span>Système</span><b>${notif ? (notif.enabled ? 'autorisées' : 'désactivées') : '—'}</b></div>
        ${notif && notif.canPostLiveUpdate !== undefined ? `
        <div class="kv"><span>Place en tête</span><b>${notif.promoted
          ? 'accordée'
          : notif.promotable === 'true' ? 'conforme, Android ne l’a pas accordée'
          : notif.promotable === 'false' ? 'non éligible — mise en page personnalisée'
          : 'indisponible sur ce système'}</b></div>` : ''}
        <div class="links">
          <button class="btn ghost" data-act="notif-test">Tester</button>
          <button class="btn ghost" data-act="notif-perm">Autoriser</button>
        </div>
        ${ok ? '' : '<p class="hint">Tant que ce badge est rouge, aucune notification ne peut apparaître — ni le minuteur de jeûne, ni l’alerte de fin.</p>'}
      </div>
      <div class="card">
        <div class="card-head"><h2>Diagnostic</h2></div>
        <p class="hint">Rassemble version, notifications, permission sommeil et colonnes lues. Le rapport est copié dans le presse-papiers.</p>
        <div class="links">
          <button class="btn ghost" data-act="diag">Copier le rapport</button>
        </div>
        <p class="hint" id="settingsDiag" hidden></p>
      </div>
    `);
  }

  // ── Alimentation : objectif calorique ──
  const saveGoal = $('#settingsBody [data-act="save-goal"]');
  if (saveGoal) saveGoal.addEventListener('click', () => {
    if (!setGoals($('#goalKcal').value, $('#goalProtein').value)) return;
    const g2 = goals();
    $('#settingsGoalBadge').textContent = `${g2.kcal} kcal`;
    const out = $('#settingsGoalOut');
    if (out) {
      out.hidden = false;
      out.textContent = `Enregistré : ${g2.kcal} kcal`
        + (g2.protein ? ` · ${g2.protein} g de protéines` : ` · protéines ${g2.proteinTarget} g (répartition de référence)`);
    }
    loadHome();
    loadFood();
    toast('Objectif enregistré.');
  });

  // ── Alimentation : repas suivis ──
  $$('#settingsBody [data-meal-toggle]').forEach((inp) => inp.addEventListener('change', () => {
    const meal = inp.dataset.mealToggle;
    if (!setMealEnabled(meal, inp.checked)) { inp.checked = !inp.checked; return; }
    const b = $('#settingsMealsBadge');
    if (b) b.textContent = `${enabledMeals().length}/${MEAL_ORDER.length}`;
    renderMealChips();
    renderMeals(state.today?.entries || []);
    toast(`${MEAL_INFO[meal].label} : ${inp.checked ? 'suivi' : 'masqué'}.`);
  }));

  // ── Calculateur : profil retenu d'une fois sur l'autre ──
  const prof = bodyProfile();
  const latestKg = state.weight && state.weight.latest ? state.weight.latest.kg : null;
  if ($('#calcSex')) $('#calcSex').value = prof.sex || 'h';
  if ($('#calcAge')) $('#calcAge').value = prof.age || '';
  if ($('#calcHeight')) $('#calcHeight').value = prof.height || '';
  if ($('#calcWeight')) $('#calcWeight').value = prof.weight || latestKg || '';
  if ($('#calcActivity')) $('#calcActivity').value = prof.activity || '1.375';
  if ($('#calcGoal')) $('#calcGoal').value = prof.goal || 'cut';
  if ($('#calcRate')) $('#calcRate').value = prof.rate || '0.5';

  // ── Santé Connect : lecture de l'activité et écriture des mesures ──
  $$('#settingsBody [data-hc-toggle]').forEach((inp) => inp.addEventListener('change', () => {
    const kind = inp.dataset.hcToggle;
    hcSetPref(kind === 'read' ? HC_READ_KEY : HC_WRITE_KEY, inp.checked);
    if (inp.checked && kind === 'read') readActivity(7);
    toast(`Santé Connect : ${kind === 'read' ? 'lecture de l’activité' : 'écriture des données'} ${inp.checked ? 'activée' : 'désactivée'}.`);
  }));

  // ── Jeûne : protocole, réglable ici comme dans l'onglet Jeûne ──
  const pc = $('#settingsProtocolChips');
  if (pc && fasting) {
    pc.innerHTML = fasting.protocols.map((h) => `
      <button class="chip ${h === fasting.protocol_hours ? 'active' : ''}" data-h="${h}">${h}:${24 - h}</button>`).join('');
    $$('#settingsProtocolChips .chip').forEach((c) => c.addEventListener('click', async () => {
      await api('/api/fasting/protocol', { method: 'POST', body: { protocol_hours: Number(c.dataset.h) } });
      loadFasting();     // l'onglet Jeûne doit suivre sans attendre
      renderSettings();
    }));
  }
}

(function bindSettings() {
  const body = $('#settingsBody');
  if (!body) return;

  body.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'update') {
        const info = await api('/api/update');
        const out = $('#settingsUpdate');
        out.hidden = false;
        out.textContent = !info.latest
          ? 'Aucune version publiée pour le moment.'
          : (info.behind ? `Version ${info.latest} disponible — voir le bandeau d’accueil.`
                         : `À jour (${info.current}).`);
      }
      if (act === 'export') {
        const payload = await window.LocalAPI.dump();
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `vital-${localDay()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        toast('Export prêt');
      }
      if (act === 'import') $('#settingsImport').click();
      if (act === 'clear') {
        if (!confirm('Effacer toutes les données locales ? Action définitive.')) return;
        await window.LocalAPI.clear();
        toast('Données effacées');
        renderSettings();
      }
      if (act === 'calc') {
        saveBodyProfile({
          sex: $('#calcSex').value,
          age: Number($('#calcAge').value) || undefined,
          height: Number($('#calcHeight').value) || undefined,
          weight: Number($('#calcWeight').value) || undefined,
          activity: $('#calcActivity').value,
          goal: $('#calcGoal').value,
          rate: $('#calcRate').value,
        });
        renderCalcOut(calcTargets());
      }
      if (act === 'calc-apply') {
        const out = $('#calcOut');
        const kcal = Number(out && out.dataset.kcal);
        const protein = Number(out && out.dataset.protein);
        if (!kcal) { toast('Calcule d’abord un objectif.'); return; }
        if (!setGoals(kcal, protein)) return;
        toast(`Objectif appliqué : ${kcal} kcal · ${protein} g de protéines.`);
        renderSettings();
        loadHome();
        loadFood();
      }
      if (act === 'hc-perm') {
        const n = hcNative();
        if (!n || !hcStatus().available) {
          toast('Santé Connect n’est pas disponible sur cet appareil.');
          return;
        }
        n.requestPermissions('hc-perm');
      }
      if (act === 'hc-sync') await syncHealthConnect();
      if (act === 'hc-test') {
        const n = hcNative();
        if (!n || !n.selfTest) { toast('Test indisponible sur cette version.'); return; }
        n.selfTest('hc-test');
      }
      if (act === 'hc-open') {
        const n = hcNative();
        if (n) n.openSettings();
      }
      if (act === 'sleep-perm') {
        if (window.VitalNative && window.VitalNative.requestSleepPermission) {
          window.VitalNative.requestSleepPermission();
        } else {
          toast('Disponible seulement dans l’application');
        }
      }
      if (act === 'sleep-sync') {
        await window.LocalAPI.resyncSleep();
        const s = await api('/api/sleep/status');
        const out = $('#settingsSleep');
        out.hidden = false;
        out.textContent = s.error ? `Échec : ${s.error}` : `${s.nights} nuit(s) lues.`;
      }
      if (act === 'sleep-diag' || act === 'diag') {
        const report = {
          version: (window.VitalNative && window.VitalNative.appVersion)
            ? window.VitalNative.appVersion() : '—',
          mode: window.VITAL_LOCAL ? 'local' : 'heberge',
          notifications: null,
          sleep: null,
        };
        try {
          if (window.VitalNative && window.VitalNative.notificationState) {
            report.notifications = JSON.parse(window.VitalNative.notificationState());
          }
        } catch (e) { report.notifications = String(e); }
        try {
          report.sleep = await window.LocalAPI.sleepDiagnostics();
        } catch (e) { report.sleep = String(e); }

        const txt = JSON.stringify(report, null, 1);
        if (navigator.clipboard) await navigator.clipboard.writeText(txt).catch(() => {});
        const out = $('#settingsDiag') || $('#settingsSleep');
        if (out) { out.hidden = false; out.textContent = txt.slice(0, 600); }
        toast('Rapport copié');
      }
      if (act === 'notif-test') {
        const n = window.VitalNative;
        if (n && n.testNotification) { n.testNotification(); toast('Notification envoyée'); }
        else toast('Disponible seulement dans l’application');
        setTimeout(renderSettings, 900);
      }
      if (act === 'notif-perm') {
        const n = window.VitalNative;
        if (n && n.requestNotificationPermission) {
          n.requestNotificationPermission();
          setTimeout(renderSettings, 1200);
        } else {
          toast('Disponible seulement dans l’application');
        }
      }
    } catch (e) { toast(e.message); }
  });

  const imp = $('#settingsImport');
  if (imp) imp.addEventListener('change', async () => {
    const f = imp.files && imp.files[0];
    if (!f) return;
    try {
      const payload = JSON.parse(await f.text());
      await window.LocalAPI.restore(payload);
      toast('Données importées');
      renderSettings();
    } catch (e) {
      toast(`Import impossible : ${e.message}`);
    }
    imp.value = '';
  });
})();

/* Le natif rappelle après la permission Sleep as Android. */
window.__vitalRefreshSleep = () => {
  if (state.view === 'sleep') loadSleep();
  if (state.view === 'settings') renderSettings();
};

/* ─────────────── mode autonome ─────────────── */
/* Sans serveur : ni push (VAPID), ni webhook, ni import côté serveur.
   Les nuits viennent du content provider, les rappels d'alarmes locales. */
if (window.VITAL_LOCAL) {
  const hide = (sel) => { const el = document.querySelector(sel); if (el) el.hidden = true; };
  hide('#pushCard');
  hide('#copyHook');
  hide('#sleepTest');
  hide('#hookUrl');
  hide('#csvImport');
  hide('label[for="csvImport"]');
  const steps = document.querySelector('#sleepConnect .steps');
  if (steps) steps.hidden = true;

  /* Les exports sont produits par le serveur : sans lui, ils n'existent pas. */
  document.querySelectorAll('a[href^="/api/"]').forEach((a) => { a.hidden = true; });

  const badge = $('#sleepLinkState');
  if (badge) { badge.textContent = 'local'; badge.className = 'badge ok'; }
  const hint = $('#sleepLinkHint');
  if (hint) hint.textContent = 'Nuits lues directement dans Sleep as Android, sur ce téléphone.';
}

/* ─────────────── démarrage ─────────────── */
showView('home');

/* Activité du jour relue à l'ouverture : sans cela, la note d'objectif
   travaillerait sur les chiffres de la veille. Le pont répond quand il a
   fini, la page n'attend pas. */
if (hcPref(HC_READ_KEY)) setTimeout(() => readActivity(7), 1200);

/* ─────────────── TIRER VERS LE BAS : RELIRE LES NUITS ─────────────── */
/* La WebView a l'overscroll coupé (le rebond déplaçait la barre du bas), donc
   aucun rafraîchissement natif n'existe : le geste est tenu à la main.
   Le contenu suit le doigt avec une résistance, l'indicateur tourne, et au-delà
   du seuil on relit Sleep as Android puis on redessine les nuits. */
(function pullToRefreshSleep() {
  const view = document.getElementById('view-sleep');
  const ptr = document.getElementById('ptr');
  const label = document.getElementById('ptrLabel');
  const ring = ptr ? ptr.querySelector('.ptr-ring') : null;
  if (!view || !ptr || !ring) return;

  const THRESHOLD = 72;      // px de tirage nécessaire
  const MAX = 104;
  let startY = 0;
  let base = 0;
  let pulling = false;
  let busy = false;

  const place = (d) => {
    const y = Math.round(d * 0.55);
    view.style.transform = y ? `translateY(${y}px)` : '';
    // La bande verte remplit l'espace ouvert : sa hauteur est celle du tirage.
    ptr.style.height = Math.min(y, MAX) + 'px';
    ptr.classList.toggle('on', y > 2);
    const armed = d >= THRESHOLD;
    ptr.classList.toggle('armed', armed);
    ring.style.transform = `rotate(${y * 4}deg)`;
    if (label && !busy) label.textContent = armed ? 'Relâcher pour actualiser' : 'Tirer pour actualiser';
  };

  const settle = () => {
    view.style.transition = 'transform .26s cubic-bezier(.22,.61,.36,1)';
    view.style.transform = '';
    ptr.classList.remove('on', 'armed', 'spin');
    ptr.style.height = '0px';
    ring.style.transform = '';
    pulling = false;
    setTimeout(() => {
      view.style.transition = '';
      ptr.style.height = '';
      if (label) label.textContent = 'Tirer pour actualiser';
    }, 320);
  };

  async function refresh() {
    if (busy) return;
    busy = true;
    ptr.classList.add('on', 'armed', 'spin');
    ptr.style.height = '64px';
    if (label) label.textContent = 'Lecture des nuits…';
    view.style.transition = 'transform .2s';
    view.style.transform = 'translateY(64px)';
    try {
      // En mode local, la source est le fournisseur de Sleep as Android :
      // il faut forcer une relecture, pas seulement recharger l'écran.
      if (window.VITAL_LOCAL && window.LocalAPI && window.LocalAPI.resyncSleep) {
        await window.LocalAPI.resyncSleep();
      }
      await loadSleep();
      toast('Nuits relues');
    } catch (e) {
      toast('Rafraîchissement impossible : ' + e.message);
    } finally {
      busy = false;
      settle();
    }
  }

  view.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1) return;
    if (state.view !== 'sleep') return;
    if (window.scrollY > 0 || document.documentElement.scrollTop > 0) return;
    startY = e.touches[0].clientY;
    base = 0;
    pulling = true;
  }, { passive: true });

  view.addEventListener('touchmove', (e) => {
    if (!pulling || busy) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0) {                      // geste vers le haut : on laisse défiler
      if (base > 0) { base = 0; place(0); }
      return;
    }
    if (window.scrollY > 0) { pulling = false; place(0); return; }
    // Le tirage nous appartient : sans ça, le navigateur reprend le geste.
    if (e.cancelable) e.preventDefault();
    base = Math.min(MAX, dy);
    place(base);
  }, { passive: false });

  const finish = () => {
    if (!pulling || busy) return;
    if (base >= THRESHOLD) refresh();
    else settle();
    base = 0;
  };

  view.addEventListener('touchend', finish);
  view.addEventListener('touchcancel', () => { if (pulling && !busy) settle(); });
})();
