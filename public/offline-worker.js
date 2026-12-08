/* Cache app assets only. Authenticated APIs and table snapshots never enter this cache. */
const CACHE = "draw-steel-app-v3";
const cacheable = url =>
  url.origin === self.location.origin &&
  !url.pathname.startsWith("/api/") &&
  /\.(?:js|css|woff2|json|png|svg|webp|avif)$/.test(url.pathname);
const isHashedAsset = url =>
  /\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(url.pathname);
self.addEventListener("install", event => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(cache => cache.add(new Request("./index.html", { cache: "reload" })))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("message", event => {
  if (event.data?.type !== "CACHE_ASSETS" || !Array.isArray(event.data.urls)) return;
  event.waitUntil(
    caches.open(CACHE).then(cache =>
      Promise.allSettled(
        event.data.urls
          .slice(0, 500)
          .filter(value => {
            try {
              return cacheable(new URL(value, self.location.href));
            } catch {
              return false;
            }
          })
          .map(async url => {
            if (await cache.match(url)) return;
            await cache.add(url);
          }),
      ),
    ),
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE).then(cache => cache.put("./index.html", copy)));
          }
          return response;
        })
        .catch(() => caches.match("./index.html").then(response => response || Response.error())),
    );
  } else if (cacheable(url)) {
    if (isHashedAsset(url)) {
      // Cache-First for immutable content-hashed build assets (/assets/*-[hash].*).
      event.respondWith(
        caches.open(CACHE).then(async cache => {
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok) {
            event.waitUntil(cache.put(request, response.clone()));
          }
          return response;
        }),
      );
    } else {
      // Stale-While-Revalidate for unhashed .json, images, and other static assets.
      event.respondWith(
        caches.open(CACHE).then(async cache => {
          const cached = await cache.match(request);
          const networkPromise = fetch(request).then(response => {
            if (response.ok) {
              void cache.put(request, response.clone());
            }
            return response;
          });
          if (cached) {
            event.waitUntil(networkPromise.catch(() => undefined));
            return cached;
          }
          return networkPromise;
        }),
      );
    }
  }
});
