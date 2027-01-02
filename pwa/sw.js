const CACHE = 'brewdial-pwa-v4';
const ASSETS = [
  './',
  './index.html',
  './setup.html',
  './manifest.json',
  './style.css',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './js/app.js',
  './js/flasher.js',
  './js/mqtt.js',
  './js/qr.js',
  './js/setup.js',
  './js/store.js',
  './js/transport.js',
  './js/wire_v1.js',
  './vendor/esptool-js/bundle.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  // Never cache firmware manifests or multi-MB ESP32 .bin binaries in SW storage.
  if (url.pathname.includes('/firmware/')) return;

  const isNav = event.request.mode === 'navigate';
  const cacheKey = isNav ? new URL(url.pathname, url.origin).href : event.request;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(cacheKey, copy)));
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(cacheKey, { ignoreSearch: true });
        if (hit) return hit;
        if (isNav) return caches.match('./index.html');
        return Response.error();
      })
  );
});
