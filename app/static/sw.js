/* ── notifications push ── */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch { data = { title: 'Vital', body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Vital', {
    body: data.body || '',
    tag: data.tag || 'vital',
    icon: '/icon.svg',
    badge: '/icon.svg',
    data: { url: '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) if (c.url.startsWith(self.location.origin)) return c.focus();
      return self.clients.openWindow('/');
    }),
  );
});
const CACHE = 'vital-v60';
const ASSET_V = '60';
const SHELL = ['/', '/index.html', `/style.css?v=${ASSET_V}`, `/app.js?v=${ASSET_V}`,
               '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (e) => {
  // `cache.addAll` respecte le cache HTTP : la nouvelle version du cache se
  // remplissait avec les anciens fichiers et le déploiement restait invisible.
  // `cache: 'reload'` force un aller-retour réseau pour chaque asset.
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(SHELL.map((u) =>
        fetch(new Request(u, { cache: 'reload' })).then((res) => {
          if (!res.ok) throw new Error(`precache ${u} → ${res.status}`);
          return c.put(u, res);
        })
      ))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // Jamais de cache pour l'API : les données doivent être fraîches.
  if (url.pathname.startsWith('/api/')) return;

  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok && url.origin === location.origin) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match('/index.html')))
  );
});
