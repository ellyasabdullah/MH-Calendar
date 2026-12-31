// Service Worker for MH Cal Sync (GitHub Pages compatible)
// Handles:
//   1. Offline app-shell caching (HTML, manifest, icons, SheetJS, Tailwind, Inter)
//   2. Android Web Share Target (POST ./share-target -> GET ./get-shared-roster)

const APP_CACHE_NAME = "mh-cal-sync-shell-v1";
const SHARE_CACHE_NAME = "mh-cal-sync-share-v1";

// Core same-origin files cached on install (missing PNGs won't break installation)
const CORE_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.svg"
];

const OPTIONAL_ICON_ASSETS = [
  "./icon-192.png",
  "./icon-512.png",
  "./icon-512-maskable.png",
  "./apple-touch-icon.png"
];

let pendingSharedFile = null;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE_NAME);
    // Cache required app-shell assets safely
    await Promise.allSettled(
      CORE_SHELL_ASSETS.map((url) =>
        cache.add(new Request(url, { cache: "reload" }))
      )
    );
    // Best-effort cache for PNG icons once generated and uploaded
    await Promise.allSettled(
      OPTIONAL_ICON_ASSETS.map((url) => cache.add(url))
    );
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // Clean old app caches while preserving SHARE_CACHE_NAME for in-flight shares
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith("mh-cal-sync-shell-") && k !== APP_CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 1. Endpoint for index.html to pull the file shared via Android Share Sheet
  if (req.method === "GET" && url.pathname.endsWith("/get-shared-roster")) {
    event.respondWith((async () => {
      try {
        if (pendingSharedFile) {
          const { buffer, type, safeName } = pendingSharedFile;
          pendingSharedFile = null;
          return new Response(buffer, {
            status: 200,
            headers: {
              "Content-Type": type,
              "X-File-Name": safeName,
              "X-Shared-Roster": "1",
              "Cache-Control": "no-store"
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
          headers.set("Cache-Control", "no-store");
          await cache.delete(cacheKey);
          return new Response(buf, { status: 200, headers });
        }

        return new Response("", { status: 204 });
      } catch (err) {
        return new Response("", { status: 204 });
      }
    })());
    return;
  }

  // 2. Receive shared Excel / CSV files from Android Web Share Target
  if (req.method === "POST" && url.pathname.includes("/share-target")) {
    event.respondWith((async () => {
      let redirectParams = "shared=1&t=" + Date.now();
      try {
        const formData = await req.formData();
        let file = formData.get("roster_file");

        // Fallback: pick first file-like value if Android uses a different field name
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

          // Store in both SW memory and CacheStorage for maximum Android reliability
          pendingSharedFile = { buffer: buffer.slice(0), type, safeName };
          const cache = await caches.open(SHARE_CACHE_NAME);
          const cacheKey = new URL("shared-roster-file", self.registration.scope).href;
          await cache.put(
            cacheKey,
            new Response(buffer, {
              status: 200,
              headers: {
                "Content-Type": type,
                "X-File-Name": safeName
              }
            })
          );
        } else {
          redirectParams = "shared=empty";
        }
      } catch (err) {
        redirectParams = "shared=error&msg=" + encodeURIComponent(err && err.message ? err.message : "parse");
      }

      const redirectUrl = new URL("./?" + redirectParams, self.registration.scope).href;
      return Response.redirect(redirectUrl, 303);
    })());
    return;
  }

  // Ignore non-GET requests (analytics, form posts, etc.)
  if (req.method !== "GET") return;

  // 3. Navigation requests (HTML): Network-first, falling back to cached shell offline
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const netRes = await fetch(req);
        if (netRes && netRes.status === 200 && url.origin === self.location.origin) {
          const cache = await caches.open(APP_CACHE_NAME);
          cache.put("./index.html", netRes.clone());
        }
        return netRes;
      } catch (err) {
        // ignoreSearch ensures ./?shared=1 still loads cached index.html when offline
        const cache = await caches.open(APP_CACHE_NAME);
        return (
          (await cache.match("./index.html", { ignoreSearch: true })) ||
          (await cache.match("./", { ignoreSearch: true })) ||
          new Response("Offline — please reopen once connected to cache the app.", {
            status: 503,
            headers: { "Content-Type": "text/plain;charset=utf-8" }
          })
        );
      }
    })());
    return;
  }

  // 4. Static same-origin & CDN assets (Tailwind, Google Fonts, SheetJS): Cache-first with background update
  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn =
    url.hostname === "cdn.tailwindcss.com" ||
    url.hostname === "cdn.sheetjs.com" ||
    url.hostname === "fonts.googleapis.com" ||
    url.hostname === "fonts.gstatic.com";

  if (isSameOrigin || isAllowedCdn) {
    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE_NAME);
      const cached = await cache.match(req);

      const networkFetch = fetch(req)
        .then((res) => {
          if (res && (res.status === 200 || res.type === "opaque")) {
            cache.put(req, res.clone());
          }
          return res;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }

      const netRes = await networkFetch;
      if (netRes) return netRes;
      return new Response("", { status: 504 });
    })());
  }
});