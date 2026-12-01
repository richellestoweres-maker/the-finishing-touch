// The Finishing Touch: the app's background helper.
//
// Lets the three portals install as phone apps and still open on a weak
// signal. Pages and files always come fresh from the website when there is a
// connection, so updates show up right away; the saved copy is only used when
// the phone is offline. Sign in, Firebase and Ivy are never touched here.

const CACHE = "tft-app-v1";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const OFFLINE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline</title><body style="margin:0;font-family:-apple-system,Segoe UI,sans-serif;background:#f8f2e8;color:#2b1a10;display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px">
<div><div style="font-family:Georgia,serif;font-size:26px;margin-bottom:10px">The Finishing Touch</div>
<p>You're offline right now. Check your signal and try again.</p>
<button onclick="location.reload()" style="font:inherit;padding:10px 20px;border-radius:999px;border:0;background:#3a2214;color:#fff">Try again</button></div></body>`;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok && fresh.type === "basic") {
        const copy = fresh.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return fresh;
    } catch (err) {
      const saved = await caches.match(req, { ignoreSearch: req.mode === "navigate" });
      if (saved) return saved;
      if (req.mode === "navigate") return new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      throw err;
    }
  })());
});
