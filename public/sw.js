// Lets the app open without a connection. Pages and scripts are fetched fresh when online and the last copy is used
// when offline. Report data is never stored here: shim.js keeps its own copy and the changes waiting to be sent.
const CACHE = 'dr-shell-v2';
const SHELL = ['/login.html', '/summary.html', '/admin.html', '/shim.js', '/schedule.js', '/xlsx.full.min.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(new Request(u, { credentials: 'same-origin' })).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p.startsWith('/api/') || p.startsWith('/uploads/') || p.startsWith('/_blob/')) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    try {
      const r = await fetch(req);
      if (r.status === 200 && !r.redirected) c.put(p, r.clone()).catch(() => {});
      return r;
    } catch (err) {
      const m = await c.match(p);
      if (m) return m;
      if (req.mode === 'navigate') { const home = await c.match('/'); if (home) return home; }
      return Response.error();
    }
  })());
});
