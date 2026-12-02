const CACHE_NAME = "e-lab-v50";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=50",
  "./app.js?v=50",
  "./utils.js?v=50",
  "./modules/auth.js?v=50",
  "./modules/calendar.js?v=50",
  "./modules/chemicals.js?v=50",
  "./modules/constants.js?v=50",
  "./modules/equipment.js?v=50",
  "./modules/schedule.js?v=50",
  "./modules/water-plan.js?v=50",
  "./modules/water-store.js?v=50",
  "./modules/water-monitoring.js?v=50",
  "./modules/ui.js?v=50",
  "./modules/icons.js?v=50",
  "./modules/navigation.js?v=50",
  "./modules/shell.js?v=50",
  "./modules/inventory-quantity.js?v=50",
  "./modules/inventory-items.js?v=50",
  "./modules/inventory-store.js?v=50",
  "./modules/inventory-ui.js?v=50",
  "./modules/inventory-history.js?v=50",
  "./modules/inventory-statistics.js?v=50",
  "./modules/inventory-statistics-data.js?v=50",
  "./modules/inventory-alerts.js?v=50",
  "./modules/inventory-recipes.js?v=50",
  "./modules/inventory-theory.js?v=50",
  "./modules/inventory-orders.js?v=50",
  "./modules/inventory-docx.js?v=50",
  "./modules/equipment-v38.js?v=50",
  "./equipment/copy-model.js?v=50",
  "./equipment/execution-model.js?v=50",
  "./equipment/execution.js?v=50",
  "./equipment/firestore-store.js?v=50",
  "./equipment/activity-codec.js?v=50",
  "./equipment/model.js?v=50",
  "./equipment/plan-copy.js?v=50",
  "./equipment/plan-model.js?v=50",
  "./equipment/planner.js?v=50",
  "./equipment/registry-model.js?v=50",
  "./equipment/registry-ui.js?v=50",
  "./manifest.json",
  "./favicon-v18.png",
  "./apple-touch-icon-v18.png",
  "./icon-192-v18.png",
  "./icon-512-v18.png",
  "./icon-maskable-512-v18.png",
];
const SHELL_URLS = new Set(APP_SHELL.map((asset) => new URL(asset, self.registration.scope).href));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL.map((asset) => new Request(new URL(asset, self.registration.scope), { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => /^e-lab-v\d+(?:-r\d+)?$/.test(key) && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || !request.url.startsWith(self.registration.scope)) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match("./index.html")) || Response.error();
    }));
  } else if (SHELL_URLS.has(request.url)) {
    event.respondWith(caches.open(CACHE_NAME).then(async (cache) => (await cache.match(request)) || fetch(request)));
  }
});
