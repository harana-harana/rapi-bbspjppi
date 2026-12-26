/* RAPI · cache agar aplikasi cepat dibuka dan tetap tampil saat sinyal lemah */
const V = 'rapi-v102';
const PRIV = /(?:^|\/)(?:data\/[\w-]+|[\w-]+_seed)\.json/;
const SHELL = ['./', 'index.html', 'rapi.js', 'config.js', 'manifest.webmanifest', 'icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || /script\.google|googleusercontent|docs\.google/.test(u.host)) return;
  if (/fonts\.(googleapis|gstatic)\.com|cdnjs\.cloudflare\.com/.test(u.host)) {
    e.respondWith(caches.match(r).then((hit) => hit || fetch(r).then((res) => { const cp = res.clone(); caches.open(V).then((c) => c.put(r, cp)); return res; })));
    return;
  }
  if (u.origin !== location.origin || PRIV.test(u.pathname)) return;
  /* jaringan dulu (agar pembaruan langsung terpakai), cache bila luring */
  e.respondWith(fetch(r, {cache: 'no-cache'}).then((res) => { if (res.ok) { const cp = res.clone(); caches.open(V).then((c) => c.put(r, cp)); } return res; }).catch(() => caches.match(r).then((hit) => hit || caches.match('index.html'))));
});
