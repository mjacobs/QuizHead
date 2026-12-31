// Offline support: answer from the saved copy at once, and refresh it in the background.
// A new version of the game therefore shows up the second time the app is opened.
const CACHE = 'forehead-quiz-v3';
const FILES = ['./', 'account.js', 'card-maker.js', 'manifest.webmanifest', 'fonts/lilita-one.woff2', 'fonts/nunito.woff2', 'icons/icon-192.png', 'icons/apple-touch-icon.png'];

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
  // Sign-in and saving always go to the server, and other pages (privacy.html, terms.html) aren't the game.
  const path = '/' + request.url.slice(self.registration.scope.length).replace(/[?#].*/, '');
  if (path.startsWith('/api/') || (request.mode === 'navigate' && path !== '/' && path !== '/index.html')) return;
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
