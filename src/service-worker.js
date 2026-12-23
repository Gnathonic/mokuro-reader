/// <reference types="@sveltejs/kit" />
import { version } from '$app/env';
import { assets, immutable } from '$app/manifest';
import { resolve } from '$app/paths';

// Create a unique cache name for this deployment
const CACHE = `cache-${version}`;

/**
 * Same-origin paths the service worker never touches: the Drive auth API
 * (`/api/`, every answer `no-store`), the OAuth callback (`/oauth/`, whose
 * URL carries an authorization code) and WebAssembly (the in-browser OCR's
 * runtime is ~29 MB: streamed through `respondWith` it would meet Firefox's
 * idle-worker abort, #177/#261, and it is over the cache's 10 MB cap anyway;
 * its hashed name keeps it in the browser's HTTP cache). Not precached, not
 * answered from the cache, never written to it: the browser fetches them as
 * if no worker ran.
 */
function bypassesWorker(pathname) {
  return (
    pathname.startsWith('/api/') || pathname.startsWith('/oauth/') || pathname.endsWith('.wasm')
  );
}

// `$app/manifest` paths are relative to the base path: resolve them to the
// absolute pathnames the `fetch` handler compares `url.pathname` against.
const ASSETS = [
  ...immutable.map((file) => resolve(file.path)), // the app itself
  ...assets.map((file) => resolve(file.path)) // everything in `static`
].filter((path) => !bypassesWorker(path));

/**
 * A same-origin request whose answer must not be stored here, asked for that way
 * by whoever makes it. The reader can be served from the origin of the library
 * itself; every page, cover and `.mokuro` would then be kept in `CACHE`, outside
 * any budget and across a sign-out. Such a request is not handled at all.
 *
 * Not so a navigation or a file of the app: a reload asks for them with
 * `no-cache`, and offline they must still come from the cache.
 */
function mustNotBeStored(request, pathname) {
  if (request.headers.has('authorization')) return true;
  if (request.mode === 'navigate' || ASSETS.includes(pathname)) return false;
  return request.cache === 'no-store' || request.cache === 'no-cache';
}

self.addEventListener('install', (event) => {
  // Create a new cache and add all files to it
  async function addFilesToCache() {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS);
  }

  event.waitUntil(addFilesToCache());

  // Don't call skipWaiting() here - we want to show an "Update Available" banner
  // and let the user choose when to update. skipWaiting will be triggered via
  // a message from the client when the user clicks "Update".
});

// Listen for messages from the client
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  // Remove previous deployments' caches from disk. Only this worker's own
  // `cache-<version>` keys: any other Cache Storage key belongs to someone
  // else on this origin and survives a deploy.
  async function deleteOldCaches() {
    for (const key of await caches.keys()) {
      if (key.startsWith('cache-') && key !== CACHE) await caches.delete(key);
    }
  }

  event.waitUntil(deleteOldCaches());

  // Take control of all clients immediately (don't wait for reload)
  self.clients.claim();
});

// Cross-origin hosts the service worker may still handle: small, fast
// requests whose responses are worth keeping in the offline cache (the
// Noto Sans JP webfont registered by src/lib/util/web-fonts.ts).
const CROSS_ORIGIN_CACHE_ALLOWLIST = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('fetch', (event) => {
  // ignore POST requests etc
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Never proxy cross-origin requests (external catalogs, Google Drive,
  // WebDAV, OneDrive, MEGA, ...) through the service worker. Firefox tears
  // down an idle service worker ~30s after respondWith() settles, which
  // aborts any large response body still streaming through it and surfaces
  // as "Error in input stream" / "A ServiceWorker intercepted the request and
  // encountered an unexpected error" (#177, #261). Not calling respondWith()
  // lets the browser perform the fetch natively with the SW out of the path.
  if (url.origin !== self.location.origin && !CROSS_ORIGIN_CACHE_ALLOWLIST.includes(url.origin)) {
    return;
  }

  // The auth API and the OAuth callback: not through the worker at all.
  if (url.origin === self.location.origin && bypassesWorker(url.pathname)) return;
  if (url.origin === self.location.origin && mustNotBeStored(event.request, url.pathname)) return;

  async function respond() {
    const cache = await caches.open(CACHE);

    // `immutable`/`assets` can always be served from the cache
    if (ASSETS.includes(url.pathname)) {
      const cachedResponse = await cache.match(url.pathname);
      if (cachedResponse) {
        return cachedResponse;
      }
      // If not in cache, fall through to network
    }

    // for everything else, try the network first, but
    // fall back to the cache if we're offline
    try {
      const response = await fetch(event.request);

      // Only cache successful (status 200) responses smaller than 10MB, and
      // never one its server said must not be stored.
      const noStore = /(^|,)\s*no-store\s*(,|$)/i.test(response.headers.get('cache-control') ?? '');
      if (response.status === 200 && !noStore) {
        // Check response size before caching
        const contentLength = response.headers.get('content-length');
        const sizeInMB = contentLength ? parseInt(contentLength) / (1024 * 1024) : 0;

        // Only cache if smaller than 10MB
        if (sizeInMB < 10) {
          cache.put(event.request, response.clone());
        }
      }

      return response;
    } catch {
      const cachedResponse = await cache.match(event.request);
      // Return cached response or a basic offline response
      return (
        cachedResponse ||
        new Response('Offline', { status: 503, statusText: 'Service Unavailable' })
      );
    }
  }

  event.respondWith(respond());
});
