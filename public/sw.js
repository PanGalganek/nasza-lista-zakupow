const CACHE_NAME = "e-lab-v44";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=44",
  "./app.js?v=44",
  "./utils.js?v=44",
  "./modules/auth.js?v=44",
  "./modules/calendar.js?v=44",
  "./modules/chemicals.js?v=44",
  "./modules/constants.js?v=44",
  "./modules/equipment.js?v=44",
  "./modules/schedule.js?v=44",
  "./modules/water-plan.js?v=44",
  "./modules/water-store.js?v=44",
  "./modules/water-monitoring.js?v=44",
  "./modules/ui.js?v=44",
  "./modules/icons.js?v=44",
  "./modules/navigation.js?v=44",
  "./modules/shell.js?v=44",
  "./modules/inventory-quantity.js?v=44",
  "./modules/inventory-items.js?v=44",
  "./modules/inventory-store.js?v=44",
  "./modules/inventory-ui.js?v=44",
  "./modules/inventory-history.js?v=44",
  "./modules/inventory-statistics.js?v=44",
  "./modules/inventory-statistics-data.js?v=44",
  "./modules/inventory-alerts.js?v=44",
  "./modules/inventory-recipes.js?v=44",
  "./modules/inventory-theory.js?v=44",
  "./modules/inventory-orders.js?v=44",
  "./modules/inventory-docx.js?v=44",
  "./modules/equipment-v38.js?v=44",
  "./equipment/copy-model.js?v=44",
  "./equipment/execution-model.js?v=44",
  "./equipment/execution.js?v=44",
  "./equipment/firestore-store.js?v=44",
  "./equipment/activity-codec.js?v=44",
  "./equipment/model.js?v=44",
  "./equipment/plan-copy.js?v=44",
  "./equipment/plan-model.js?v=44",
  "./equipment/planner.js?v=44",
  "./equipment/registry-model.js?v=44",
  "./equipment/registry-ui.js?v=44",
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
