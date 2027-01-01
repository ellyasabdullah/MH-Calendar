// Service Worker for MH Calendar (GitHub Pages compatible)
// Handles:
//   1. Offline app-shell caching (HTML, manifest, icons, SheetJS, Tailwind, Inter)
//   2. Android Web Share Target (POST ./share-target -> GET ./get-shared-roster)
//   3. Passes Google Sign-In / Calendar API calls straight to the network (never cached)

const APP_CACHE_NAME = "mh-calendar-shell-v8";
const SHARE_CACHE_NAME = "mh-calendar-share-v1";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-512-maskable.png",
  "./apple-touch-icon.png"
];

let pendingSharedFile = null;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE_NAME);
    // Cache individually so one missing optional file does not abort install
    await Promise.allSettled(
      SHELL_ASSETS.map((url) =>
        cache.add(new Request(url, { cache: "reload" }))
      )
    );
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(
          (k) =>
            (k.startsWith("mh-cal-sync-shell-") || k.startsWith("mh-calendar-shell-")) &&
            k !== APP_CACHE_NAME
        )
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

function isBypassedOrigin(url) {
  const host = url.hostname.toLowerCase();
  return (
    host === "accounts.google.com" ||
    host.endsWith(".googleapis.com") ||
    host === "googleapis.com"
  );
}

function isCacheableCdn(url) {
  const host = url.hostname.toLowerCase();
  return (
    host === "cdn.tailwindcss.com" ||
    host === "cdn.sheetjs.com" ||
    host === "fonts.googleapis.com" ||
    host === "fonts.gstatic.com"
  );
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // 1. Endpoint for index.html to retrieve the shared roster file from sw.js
  if (event.request.method === "GET" && url.pathname.endsWith("/get-shared-roster")) {
    event.respondWith((async () => {
      if (pendingSharedFile) {
        const { buffer, type, safeName } = pendingSharedFile;
        pendingSharedFile = null;
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": type,
            "X-File-Name": safeName,
            "X-Shared-Roster": "1"
          }
        });
      }
      const cache = await caches.open(SHARE_CACHE_NAME);
      const cacheKey = new URL("shared-roster-file", self.registration.scope).href;
      const hit = await cache.match(cacheKey);
      if (hit) {
        const buf = await hit.arrayBuffer();
        const headers = new Headers(hit.headers);
        headers.set("X-Shared-Roster", "1");
        await cache.delete(cacheKey);
        return new Response(buf, { status: 200, headers });
      }
      return new Response("", { status: 204 });
    })());
    return;
  }

  // 2. Receive shared Excel / CSV files from Android Web Share Target
  if (event.request.method === "POST" && url.pathname.includes("/share-target")) {
    event.respondWith((async () => {
      let redirectParams = "shared=1&t=" + Date.now();
      try {
        const formData = await event.request.formData();
        let file = formData.get("roster_file");
        if (!file || typeof file !== "object" || typeof file.arrayBuffer !== "function") {
          file = null;
          for (const val of formData.values()) {
            if (val && typeof val === "object" && typeof val.arrayBuffer === "function") {
              file = val;
              break;
            }
          }
        }

        if (file) {
          const buffer = await file.arrayBuffer();
          const type = file.type || "application/octet-stream";
          const safeName = encodeURIComponent(file.name || "shared-roster.xlsx");

          // Keep in memory and CacheStorage for maximum Android reliability
          pendingSharedFile = { buffer: buffer.slice(0), type, safeName };
          const cache = await caches.open(SHARE_CACHE_NAME);
          const cacheKey = new URL("shared-roster-file", self.registration.scope).href;
          await cache.put(
            cacheKey,
            new Response(buffer, {
              status: 200,
              headers: { "Content-Type": type, "X-File-Name": safeName }
            })
          );
        } else {
          redirectParams = "shared=empty";
        }
      } catch (err) {
        redirectParams =
          "shared=error&msg=" + encodeURIComponent(err && err.message ? err.message : "parse");
      }

      const redirectUrl = new URL("./?" + redirectParams, self.registration.scope).href;
      return Response.redirect(redirectUrl, 303);
    })());
    return;
  }

  // 3. Only cache HTTP(S) GET requests; never cache sw.js or Google OAuth / Calendar API calls
  if (event.request.method !== "GET") return;
  if (!url.protocol.startsWith("http")) return;
  if (isBypassedOrigin(url)) return;
  if (url.origin === self.location.origin && url.pathname.endsWith("/sw.js")) return;

  // 4. Network-first for HTML navigations so GitHub Pages updates arrive quickly while staying offline-safe
  if (event.request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const networkResp = await fetch(event.request);
        if (networkResp && networkResp.ok) {
          const cache = await caches.open(APP_CACHE_NAME);
          await cache.put("./index.html", networkResp.clone());
        }
        return networkResp;
      } catch (err) {
        const cache = await caches.open(APP_CACHE_NAME);
        return (await cache.match("./index.html")) || (await cache.match("./")) || Response.error();
      }
    })());
    return;
  }

  // 5. Same-origin app assets & trusted CDNs: cache-first with background refresh
  if (url.origin === self.location.origin || isCacheableCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE_NAME);
      const cached = await cache.match(event.request);
      const networkPromise = fetch(event.request)
        .then((resp) => {
          if (resp && (resp.ok || resp.type === "opaque")) {
            cache.put(event.request, resp.clone());
          }
          return resp;
        })
        .catch(() => null);

      return cached || (await networkPromise) || Response.error();
    })());
  }
});
