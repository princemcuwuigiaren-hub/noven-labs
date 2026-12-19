// Noven Labs service worker, adapted from Canon's.
//
//  - The app SHELL (noven-labs.html, manifest.webmanifest) is served network-first.
//    The network is always tried first, with cache:'no-cache' so the browser's own
//    HTTP cache can never hand back an old build. If the network is slow (6 s) or
//    offline, the saved copy opens instead. Every deploy is therefore picked up on
//    the next launch with a connection, with no version bump and no cache clearing.
//  - A saved shell must be the real app (it must contain SHELL_MARKER). A captive
//    portal or error page is never saved and never preferred over a good saved copy.
//  - If a newer build finishes downloading after the saved copy was already shown, or
//    the open app asks for a check (it does so each time it comes back to the front),
//    every open window is told so it can offer a Reload.
//  - Icons are served from the saved copy and refreshed in the background.
//  - Everything cross-origin (the Gemini calls) is left alone, straight to the network.
//
// Bump CACHE only when PRECACHE changes. Ordinary noven-labs.html changes need no bump.
const CACHE = 'noven-labs-v4';
const SHELL_MARKER = 'NOVEN_BUILD_TAG';
const NET_TIMEOUT_MS = 6000;
const PRECACHE = ['./noven-labs.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png', './favicon-32.png'];
const DECODER = new TextDecoder('utf-8');
const shellUrl = () => new URL('./noven-labs.html', self.registration.scope).href;

async function looksLikeShell(resp) {
  try {
    if (!/text\/html/i.test(resp.headers.get('content-type') || '')) return false;
    return DECODER.decode(await resp.clone().arrayBuffer()).indexOf(SHELL_MARKER) !== -1;
  } catch (e) { return false; }
}
// A fingerprint of the body itself: headers and lengths are not reliable across builds and CDNs.
async function signature(resp) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await resp.clone().arrayBuffer());
    return 'x:' + Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}
async function notifyUpdateReady() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  windows.forEach((c) => c.postMessage({ type: 'noven-update-ready' }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => Promise.all(PRECACHE.map((url) =>
    // cache:'reload' skips the browser's HTTP cache, so install never stores the previous build.
    (url === './noven-labs.html'
      ? fetch(new Request(url, { cache: 'reload' })).then(async (r) => {
          if (!r.ok || !(await looksLikeShell(r))) throw new Error('not the Noven Labs shell');
          return cache.put(new Request(shellUrl()), r);
        })
      : cache.add(new Request(url, { cache: 'reload' }))
    ).catch((e) => console.warn('Noven SW: precache skipped for', url, e && e.message))
  ))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Only retire OLD Noven Labs caches; anything else on this origin is left alone.
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((n) => n.startsWith('noven-labs-') && n !== CACHE).map((n) => caches.delete(n))
  )));
  self.clients.claim();
});

// The open app asks for a check when it returns to the front: fetch the shell, and if the
// bytes differ from the saved copy, save it and announce that a newer build is ready.
self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'noven-check') return;
  const manual = !!event.data.manual;
  const tell = async (type) => (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).forEach((c) => c.postMessage({ type, manual }));
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      const fresh = await fetch(shellUrl(), { cache: 'no-cache' });
      if (!fresh.ok || !(await looksLikeShell(fresh))) return tell('noven-check-failed');
      const old = await cache.match(shellUrl());
      let changed = false;
      if (old) { const [a, b] = await Promise.all([signature(old), signature(fresh)]); changed = !!a && !!b && a !== b; }
      await cache.put(shellUrl(), fresh.clone());
      return tell(changed ? 'noven-update-ready' : 'noven-current');
    } catch (e) { return tell('noven-check-failed'); }
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Gemini and anything else: straight to the network
  if (req.mode === 'navigate' || /\/(noven-labs\.html|manifest\.webmanifest)$/.test(url.pathname)) {
    event.respondWith(networkFirst(req, event));
  } else if (/\.png$/.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req, event));
  } // sw.js and anything else: untouched
});

async function networkFirst(request, event) {
  const cache = await caches.open(CACHE);
  const isNav = request.mode === 'navigate';
  const mustBeShell = isNav || new URL(request.url).pathname.endsWith('/noven-labs.html');
  // The app is ONE page, so whatever address a launch used it is saved to and served from one entry.
  const fromCache = async () => {
    if (isNav) { const shell = await cache.match(shellUrl()); if (shell) return shell; }
    return cache.match(request, { ignoreSearch: true });
  };
  // True once the page was handed the SAVED copy: only then does a newer build arriving later
  // mean this window is out of date.
  let servedSavedCopy = false;
  const networkPromise = fetch(request, { cache: 'no-cache' }).then(async (fresh) => {
    let valid = true;
    if (fresh && fresh.ok) valid = !mustBeShell || await looksLikeShell(fresh);
    if (fresh && fresh.ok && valid) {
      let changed = false;
      if (isNav) {
        try {
          const old = await cache.match(shellUrl());
          if (old) { const [a, b] = await Promise.all([signature(old), signature(fresh)]); changed = !!a && !!b && a !== b; }
        } catch (e) { /* cannot compare: do not announce */ }
      }
      const saved = cache.put(isNav ? shellUrl() : request, fresh.clone())
        .then(() => { if (changed && servedSavedCopy) return notifyUpdateReady(); })
        .catch((e) => console.warn('Noven SW: could not save', request.url, e && e.message));
      if (event && event.waitUntil) event.waitUntil(saved);
    }
    return { fresh, valid };
  });
  networkPromise.catch(() => {});
  if (event && event.waitUntil) event.waitUntil(networkPromise.catch(() => {}));

  const cached = await fromCache();
  if (!cached) return (await networkPromise).fresh; // first ever load: nothing saved, so wait
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NET_TIMEOUT_MS));
  try {
    const winner = await Promise.race([networkPromise, timeout]);
    if (winner && winner.fresh && winner.fresh.ok && winner.valid) return winner.fresh;
  } catch (e) { /* offline: use the saved copy */ }
  servedSavedCopy = true;
  return cached;
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const refresh = fetch(request, { cache: 'no-cache' }).then((fresh) => {
    if (fresh && fresh.ok) return cache.put(request, fresh.clone()).then(() => fresh).catch(() => fresh);
    return fresh;
  }).catch(() => null);
  if (event && event.waitUntil) event.waitUntil(refresh);
  return cached || (await refresh) || Response.error();
}
