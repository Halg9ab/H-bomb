/* =============================================================================
 * sw.js — Service Worker
 * Caches the app shell so the app opens instantly and works offline-ish.
 * Firebase/Firestore/Auth and the Cloudflare Worker are ALWAYS fetched live
 * (never cached) so your data and AI stay fresh.
 *
 * Bump CACHE_VERSION whenever you change the static files and want devices to
 * pick up the new version.
 * ========================================================================== */

const CACHE_VERSION = "life-log-v4";

// Static app shell files (same-origin only). Paths are relative to the SW scope.
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./config.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
];

// Install: pre-cache the shell.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(SHELL))
  );
  self.skipWaiting();
});

// Activate: drop old caches.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Only ever touch same-origin GET requests. Everything else (Firebase,
  // Google auth, the Cloudflare Worker, Firestore streams) goes straight to
  // the network untouched.
  if (req.method !== "GET" || url.origin !== self.location.origin) {
    return; // default browser behaviour = live network
  }

  // Navigations (opening the app): network-first, fall back to cached shell.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => caches.match("./index.html"))
    );
    return;
  }

  // Static assets: stale-while-revalidate. Serve the cached copy instantly,
  // but always refresh it in the background. This means after you edit a file
  // (e.g. config.js) the new version is picked up on the NEXT reload — no need
  // to bump CACHE_VERSION for content changes.
  event.respondWith(
    caches.open(CACHE_VERSION).then(async (cache) => {
      const cached = await cache.match(req);
      const network = fetch(req)
        .then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => cached);
      return cached || network;
    })
  );
});
