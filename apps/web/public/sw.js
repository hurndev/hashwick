// Hashwick shell service worker.
//
// Strategy:
//  - Content-hashed `/assets/*` (JS/CSS/WASM/fonts): cache-first, immutable
//    by name, so repeat visits load the shell from disk with no network.
//  - Navigations: network-first (fresh index.html always wins after a
//    deploy), falling back to the cached shell when offline.
//  - Everything else (API, blobs, thumbnails, cross-origin, non-GET) is
//    never intercepted — data freshness stays with the app's polling and
//    catalog snapshot, not the SW.
//
// The cache is versioned by a hash of the shell HTML itself: a new deploy
// produces a new cache name and activation drops the previous shell's cache.

const CACHE_PREFIX = 'hashwick-shell-';
let cacheNamePromise = null;
let cacheName = null;

function shellHash(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function getCacheName() {
  if (!cacheNamePromise) {
    cacheNamePromise = (async () => {
      try {
        const res = await fetch('/', { cache: 'no-cache' });
        cacheName = CACHE_PREFIX + shellHash(await res.text());
      } catch {
        cacheName = CACHE_PREFIX + 'fallback';
      }
      return cacheName;
    })();
  }
  return cacheNamePromise;
}

async function precacheShell() {
  const name = await getCacheName();
  const cache = await caches.open(name);
  const res = await fetch('/', { cache: 'no-cache' });
  const html = await res.text();
  await cache.put('/', new Response(html, { headers: { 'content-type': 'text/html' } }));
  const assetUrls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  await Promise.all(
    assetUrls.map(async (url) => {
      try {
        await cache.add(url);
      } catch {
        // A missing precache asset must not fail installation; it will be
        // runtime-cached on first use.
      }
    }),
  );
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(precacheShell());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const current = await getCacheName();
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== current)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(await getCacheName());
        const hit = await cache.match(request);
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) await cache.put(request, res.clone());
        return res;
      })(),
    );
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(await getCacheName());
        try {
          const res = await fetch(request);
          if (res.ok) await cache.put('/', res.clone());
          return res;
        } catch (err) {
          const hit = await cache.match('/');
          if (hit) return hit;
          throw err;
        }
      })(),
    );
  }
});
