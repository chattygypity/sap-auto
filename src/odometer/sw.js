const shell = '/odometer/';
const cacheName = 'sap-auto-web-odometer-' + __SHELL_VERSION__;
const files = __SHELL_FILES__;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files.map(path =>
    new Request(path, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key =>
    key.startsWith('sap-auto-web-odometer-') && key !== cacheName).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  const navigation = request.mode === 'navigate';
  if (navigation && !['/odometer', shell, shell + 'index.html'].includes(url.pathname)) return;
  if (!navigation && !files.includes(url.pathname)) return;
  const key = navigation ? shell : url.pathname;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(key)) || fetch(request)));
});
