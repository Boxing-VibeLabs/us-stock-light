// 最简 service worker：网络优先，断网时用缓存（让"添加到主屏幕"像 App 一样打开）
const CACHE = "light-v1";
self.addEventListener("install", (e) => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request.url.split("?")[0], copy));
        return res;
      })
      .catch(() => caches.match(e.request.url.split("?")[0]))
  );
});
