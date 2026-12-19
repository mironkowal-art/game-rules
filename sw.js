// Lets the app install on phones and open without a connection.
// App files: network first (so updates arrive), cached copy when offline.
// Firebase SDK files from gstatic: cached after the first load.
const CACHE = "game-rules-v51";
const SHELL = ["./", "index.html", "app.js", "darts-engine.js", "darts-rules.js", "game-format.js", "links.js", "ai-bench.js", "fb.js", "ai.js", "config.js", "styles.css", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png"];

// Keep in step with the version in fb.js and ai.js.
const SDK = ["firebase-app.js", "firebase-auth.js", "firebase-firestore.js", "firebase-ai.js", "firebase-app-check.js"]
  .map((f) => `https://www.gstatic.com/firebasejs/13.5.1/${f}`);

self.addEventListener("install", (e) => {
  // Save the app and the Firebase libraries right away, so the installed app can start with no connection
  // even if it was only opened once.
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).then(() =>
    Promise.all(SDK.map((u) => c.add(new Request(u, { mode: "cors" })).catch(() => {})))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== "game-sounds").map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.origin === self.location.origin) {
    // always ask GitHub for the newest version (the browser cache can otherwise keep an old app for up to 10 minutes)
    e.respondWith(fetch(e.request, { cache: "no-cache" }).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
  } else if (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/")) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    })));
  }
});
