/* 离线缓存：首次联网打开后，断网也能用
 * 改了文件记得把 VERSION 加一，否则手机会一直用旧缓存
 */
const VERSION = 'v3';
const CACHE = 'facemusic-' + VERSION;

const ASSETS = [
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './people.json',
  './vendor/human.js',
  './models/blazeface.json',
  './models/blazeface.bin',
  './models/faceres.json',
  './models/faceres.bin',
  './icon-192.png',
  './icon-512.png',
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
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 页面和代码：先联网取最新，断网再退回缓存
  // （开发期改了 app.js，手机上刷新就能拿到新版本，不用清缓存）
  const isCode = req.mode === 'navigate' || /\.(html|js|css|json|webmanifest)$/.test(url.pathname);
  if (isCode) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((hit) => {
      if (hit) {
        // 有缓存先用缓存，后台顺手更新
        fetch(req)
          .then((res) => { if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())); })
          .catch(() => {});
        return hit;
      }
      return fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => new Response('', { status: 504 }));
    })
  );
});
