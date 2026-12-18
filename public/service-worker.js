// Retirement worker for legacy board browsers. Do not take control of
// existing tabs: activate only after those clients have closed.
self.addEventListener("activate", (event) => {
  event.waitUntil(self.registration.unregister());
});
