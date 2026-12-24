/* «Омни» на экране «Домой»: программа открывается и без интернета, а когда сеть есть — берётся свежая версия.
   Запросы к нейросетям и внешним библиотекам сюда не попадают: они всегда идут только в сеть. */
var CACHE = 'omni-shell';
var SHELL = ['./index.html', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(SHELL.map(function (u) {                       // каждый файл отдельно: одного отсутствующего не хватилось бы на всю установку
      return fetch(u).then(function (r) { if (r.ok) return c.put(u, r); }).catch(function () { /* нет так нет */ });
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('omni-') === 0 && k !== CACHE; }).map(caches.delete));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') {                                     // открытие программы: сначала сеть (свежая версия), без сети — из запаса
    e.respondWith(fetch(req).then(function (r) {
      var copy = r.clone();
      caches.open(CACHE).then(function (c) { return c.put('./index.html', copy); });
      return r;
    }).catch(function () { return caches.match('./index.html'); }));
    return;
  }
  e.respondWith(caches.match(req).then(function (hit) { return hit || fetch(req); }));   // значки и манифест — из запаса
});
