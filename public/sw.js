// Orbit service worker: lets the app install on phones and opens instantly.
// Pages and code: network first (so updates always show), falling back to the saved copy offline.
// Live data (/api, /ws) is never cached.
const CACHE = 'orbit-v2';
const SHELL = ['/', '/style.css', '/map.js', '/common.js', '/viewer.js', '/media.js', '/auth.js', '/manifest.webmanifest', '/icons/icon-192.png', '/vendor/maplibre-gl.js', '/vendor/maplibre-gl.css', '/vendor/hls.min.js', '/vendor/satellite.min.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, res.clone()));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('/'))),
  );
});
