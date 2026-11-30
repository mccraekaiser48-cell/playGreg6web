/*! coi-serviceworker — cross-origin isolation for static hosts (e.g. GitHub Pages).
 *
 * Browsers only expose SharedArrayBuffer when a document is "cross-origin isolated",
 * which normally requires the host to send:
 *     Cross-Origin-Opener-Policy: same-origin
 *     Cross-Origin-Embedder-Policy: require-corp
 * Static hosting (GitHub Pages) cannot send custom headers, so this service worker
 * re-emits every same-origin response with those headers. The page reloads once so
 * the request stream goes through the worker, after which
 * `window.crossOriginIsolated === true` and SharedArrayBuffer is available.
 *
 * It also serves user-picked local build artifacts out of OPFS (Origin Private File
 * System) at the same `./dist/<name>` URLs the loader already requests, so a visitor
 * can load their own build without a rebuild or a custom server.
 *
 * Window side: registers the worker (once) and reloads only once per session.
 * Worker side: header injection + OPFS overrides.
 */

'use strict';

const LOCAL_ASSET_DIR = '.playgta6-local';
const COOP_HEADER = 'same-origin';
const COEP_HEADER = 'require-corp';
const RELOAD_FLAG = 'playgta6-coi-reloaded';
const IS_WINDOW_CONTEXT = typeof window !== 'undefined';

/* ------------------------------------------------------------------ worker --- */

if (!IS_WINDOW_CONTEXT) {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  function contentTypeFor(pathname) {
    const lower = String(pathname).toLowerCase();
    if (lower.endsWith('.wasm')) return 'application/wasm';
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
    if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
    if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
    if (lower.endsWith('.html')) return 'text/html; charset=utf-8';
    return 'application/octet-stream';
  }

  function withIsolationHeaders(response) {
    // Opaque/error responses (status 0) cannot be re-wrapped.
    if (!response || response.status === 0) return response;
    try {
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', COOP_HEADER);
      headers.set('Cross-Origin-Embedder-Policy', COEP_HEADER);
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      return response;
    }
  }

  async function readLocalAsset(pathname) {
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return null;
    }
    const fileName = String(pathname).split('/').pop();
    if (!fileName) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(LOCAL_ASSET_DIR, { create: false });
      const handle = await dir.getFileHandle(fileName, { create: false });
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async function handleRequest(request) {
    const url = new URL(request.url);
    const sameOrigin = url.origin === self.location.origin;

    // Serve a user-picked local build artifact in place of a missing ./dist/ file.
    if (sameOrigin && /\/dist\/[^/]+$/.test(url.pathname) && request.method === 'GET') {
      const local = await readLocalAsset(url.pathname);
      if (local) {
        return new Response(local, {
          status: 200,
          headers: {
            'Content-Type': contentTypeFor(url.pathname),
            'Content-Length': String(local.size),
            'Cache-Control': 'no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
          },
        });
      }
    }

    const response = await fetch(request);
    if (!sameOrigin) return response;
    return withIsolationHeaders(response);
  }

  self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    // `only-if-cached` only works with same-origin mode; mirror the standard guard.
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
    event.respondWith(
      handleRequest(request).catch(async () => {
        try {
          return await fetch(request);
        } catch {
          return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        }
      }),
    );
  });
}

/* ------------------------------------------------------------------ window --- */

if (IS_WINDOW_CONTEXT) {
  (() => {
    // Already isolated (real server headers, or a previous registration): nothing to do.
    if (window.crossOriginIsolated === true) return;

    if (!window.isSecureContext) {
      console.warn('[coi] Cross-origin isolation needs a secure context (https or localhost).');
      return;
    }
    if (!('serviceWorker' in navigator)) {
      console.warn('[coi] Service workers are unavailable, so SharedArrayBuffer cannot be enabled here.');
      return;
    }

    const reloadOnce = () => {
      try {
        if (sessionStorage.getItem(RELOAD_FLAG) === '1') return;
        sessionStorage.setItem(RELOAD_FLAG, '1');
      } catch {
        return;
      }
      window.location.reload();
    };

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (window.crossOriginIsolated !== true) reloadOnce();
    });

    navigator.serviceWorker
      .register('./coi-serviceworker.js', { scope: './' })
      .then((registration) => {
        const worker = registration.installing || registration.waiting || registration.active;
        // Active from a previous visit but this document was loaded without it.
        if (registration.active && !navigator.serviceWorker.controller) {
          reloadOnce();
          return;
        }
        if (worker && worker.state !== 'activated') {
          worker.addEventListener('statechange', () => {
            if (worker.state === 'activated' && window.crossOriginIsolated !== true) reloadOnce();
          });
        }
      })
      .catch((error) => {
        console.warn('[coi] Service worker registration failed:', error);
      });
  })();
}
