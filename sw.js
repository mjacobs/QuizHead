// Offline support: answer from the saved copy at once, and refresh it in the background.
// A new version of the game therefore shows up the second time the app is opened.
const CACHE = 'forehead-quiz-v1';
const FILES = ['./', 'manifest.webmanifest', 'fonts/lilita-one.woff2', 'fonts/nunito.woff2', 'icons/icon-192.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  // GitHub Pages sites of one account share an origin, so remove only this game's old caches.
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('forehead-quiz-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const { request } = e;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  const key = request.mode === 'navigate' ? './' : request;
  const saved = caches.open(CACHE);
  const fresh = saved.then(async c => {
    const res = await fetch(request.mode === 'navigate' ? './' : request, { cache: 'no-cache' });
    if (res.ok) await c.put(key, res.clone());
    return res;
  });
  e.waitUntil(fresh.catch(() => {}));
  e.respondWith(saved.then(c => c.match(key)).then(hit => hit || fresh));
});
