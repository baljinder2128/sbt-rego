// Simple offline cache for the app shell. Vehicle data always comes live from Firebase.
const C = "sbt-rego-v5";
const SHELL = ["./", "index.html", "config.js", "manifest.webmanifest", "icons/logo.png", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png", "service.js?v=5", "service.css?v=5"];
self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then(r => { const copy = r.clone(); caches.open(C).then(c => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});
