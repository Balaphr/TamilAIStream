/* ================================================================
   Tamil AI Stream – Service Worker (Optimized)
   
   Caching strategy:
     • Network-first for navigation + code assets (JS/CSS).
     • Stale-while-revalidate for images/fonts (instant loads).
     • Separate image cache with LRU eviction (max 150 entries).
     • /api/* and cross-origin requests are NEVER intercepted.
   
   Update flow:
     1. Cloudflare Worker rewrites __BUILD_VERSION__ at serve-time.
     2. New deploy → browser detects update → shows banner.
     3. User clicks "Update Now" → SKIP_WAITING → reload.
   ================================================================ */

const APP_VERSION = '__BUILD_VERSION__';
const CACHE_NAME = 'tamilai-v' + APP_VERSION;
const IMAGE_CACHE = 'tamilai-img-v' + APP_VERSION;
const ICON_CACHE = 'tamilai-icons-v' + APP_VERSION;
const MAX_IMAGE_CACHE = 150;

/* Only what this page actually renders with. The old list precached ~1.1 MB of
   scripts and styles the home page never loads (script.js, yt-music.js,
   ai-glass.css …), which downloaded on install and stole bandwidth from the
   very first paint it was meant to speed up. */
const CRITICAL_ASSETS = [
  '/',
  '/index.html',
  '/assets/site.css',
  '/assets/site.js',
  '/assets/logo.svg',
  '/assets/icons.svg',
  '/manifest.webmanifest'
];

/* `?force=1` exists purely so the worker can be exercised on localhost, where
   it is otherwise inert (that guard keeps the dev server from serving stale
   assets while editing). */
const FORCE_ACTIVE = self.location.search.indexOf('force=1') !== -1;
const isDev = !FORCE_ACTIVE &&
  (self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1');

/* ---- Install ---- */
self.addEventListener('install', (event) => {
  if (isDev) { self.skipWaiting(); return; }
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        // Use individual puts instead of addAll so one 404 doesn't break install.
        return Promise.allSettled(
          CRITICAL_ASSETS.map((url) =>
            fetch(url, { cache: 'no-store' }).then((resp) => {
              if (resp.ok) return cache.put(url, resp);
            }).catch(() => {})
          )
        );
      })
      .then(() => self.skipWaiting())
  );
});

/* ---- Activate (consolidated) ---- */
self.addEventListener('activate', (event) => {
  const MAX_CACHES = 3;
  event.waitUntil(
    caches.keys().then((keys) => {
      const oldVersioned = keys
        .filter((k) => (k.startsWith('tamilai-v') || k.startsWith('tamilai-img-v') || k.startsWith('tamilai-icons-v')) && k !== CACHE_NAME && k !== IMAGE_CACHE && k !== ICON_CACHE)
        .sort()
        .slice(0, Math.max(0, keys.length - MAX_CACHES));
      return Promise.all(oldVersioned.map((k) => caches.delete(k)));
    }).then(() => self.clients.claim())
  );
});

/* ---- Message handler ---- */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ---- LRU eviction for image cache ---- */
async function pruneImageCache() {
  try {
    const cache = await caches.open(IMAGE_CACHE);
    const keys = await cache.keys();
    if (keys.length > MAX_IMAGE_CACHE) {
      const toDelete = keys.slice(0, keys.length - MAX_IMAGE_CACHE);
      await Promise.all(toDelete.map((req) => cache.delete(req)));
    }
  } catch (_) { /* ok */ }
}

/* ---- Fetch ---- */
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (isDev) return;

  /* Never intercept /api/* or cross-origin */
  if (url.pathname.startsWith('/api/')) return;
  if (url.origin !== self.location.origin) return;

  /* Navigation — network-first with cache fallback */
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((c) => c.put(request, clone));
          return response;
        })
        .catch(() => caches.open(CACHE_NAME).then((c) => c.match(request)))
    );
    return;
  }

  /* Manifest — always network-first (no cache) to pick up Builder logo changes */
  if (url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .catch(() => caches.open(CACHE_NAME).then((c) => c.match(request)))
    );
    return;
  }

  /* Icons — network-first to pick up logo updates, fallback to cached */
  if (url.pathname.startsWith('/icons/')) {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .then((response) => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(ICON_CACHE).then((c) => c.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.open(ICON_CACHE).then((c) => c.match(request)))
    );
    return;
  }

  /* Code assets (JS/CSS) — network-first */
  const isCodeAsset = /\.(js|mjs|css)(\?|$)/i.test(url.pathname) ||
    (request.destination === 'script' || request.destination === 'style');

  if (isCodeAsset) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.open(CACHE_NAME).then((c) => c.match(request)))
    );
    return;
  }

  /* Images — stale-while-revalidate with separate LRU cache */
  const isImage = request.destination === 'image' ||
    /\.(jpg|jpeg|png|gif|webp|svg|avif|ico)(\?|$)/i.test(url.pathname);

  if (isImage) {
    event.respondWith(
      caches.open(IMAGE_CACHE).then((cache) => {
        return cache.match(request).then((cached) => {
          const fetchPromise = fetch(request).then((response) => {
            if (response && response.ok) {
              cache.put(request, response.clone());
              /* Prune in background — don't block the response */
              pruneImageCache();
            }
            return response;
          }).catch(() => cached);

          return cached || fetchPromise;
        });
      })
    );
    return;
  }

  /* Everything else — stale-while-revalidate */
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.match(request).then((cached) => {
        const fetchPromise = fetch(request).then((response) => {
          if (response && response.ok) {
            cache.put(request, response.clone());
          }
          return response;
        }).catch(() => cached);

        return cached || fetchPromise;
      });
    })
  );
});
