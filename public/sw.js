// [CARBON-CHECK: P5-sw-guard] Safe PWA Service Worker v1.2 (legacy: pocket-agy-v1.1)
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Pocket AGY Service Worker v1.1 (PWA Standalone + Mobile Battery/Speed Optimized)
 * - TUYỆT ĐỐI KHÔNG can thiệp /api/* và /uploads/* để bảo toàn 100% luồng SSE chat & upload.
 * - Stale-While-Revalidate (0ms cache hit) cho thư viện bất biến & icon (/marked.min.js, /icon-*.png).
 * - Network-First kèm timeout 3.5s cho App Shell (/, /app.css, /features.css, /app.js, /ui-customizer.js)
 *   giúp sửa nóng UI thấy ngay bản mới nhưng không bị treo khi mạng chập chờn hoặc Server đang Restart.
 */
const CACHE_NAME = 'pocket-agy-shell-v1.2';
const SHELL_TIMEOUT_MS = 3500;

const PRECACHE_ASSETS = [
  '/',
  '/manifest.json',
  '/app.css',
  '/features.css',
  '/marked.min.js',
  '/app.js',
  '/app-tabs.js',
  '/app-thinking.js',
  '/app-models-subagents.js',
  '/app-stream.js',
  '/app-btw.js',
  '/app-pwa.js',
  '/app-markdown.js',
  '/i18n.js',
  '/ui-customizer.js',
  '/icon-192.png',
];

const SWR_PATHS = new Set([
  '/marked.min.js',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/favicon.ico',
]);

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : Promise.resolve()))
        )
      )
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SW network timeout')), timeoutMs);
    fetch(req)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('fetch', (event) => {
  let u; try { u = new URL(event.request.url); } catch { return; }
  const acc = (event.request.headers && event.request.headers.get('accept')) || '';
  if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/events') || u.pathname === '/health' || acc.includes('text/event-stream')) return;
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;

  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/uploads/') ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  const hasQuery = Boolean(url.search);

  // Stale-While-Revalidate cho thư viện tĩnh & bộ icon PWA (phản hồi tức thì từ bộ nhớ đệm)
  if (!hasQuery && SWR_PATHS.has(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req)
          .then((netRes) => {
            if (netRes && netRes.status === 200 && netRes.type === 'basic') {
              cache.put(req, netRes.clone()).catch(() => {});
            }
            return netRes;
          })
          .catch(() => null);

        if (cached) return cached;
        const fresh = await networkPromise;
        if (fresh) return fresh;
        throw new Error('Offline');
      })
    );
    return;
  }

  // Network-First có giới hạn thời gian cho App Shell
  event.respondWith(
    fetchWithTimeout(req, SHELL_TIMEOUT_MS)
      .then((networkRes) => {
        if (networkRes && networkRes.status === 200 && networkRes.type === 'basic' && !hasQuery) {
          const cloned = networkRes.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(req, cloned))
            .catch(() => {});
        }
        return networkRes;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const rootCached = await caches.match('/');
          if (rootCached) return rootCached;
        }
        throw new Error('Offline');
      })
  );
});
