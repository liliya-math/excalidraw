import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../excalidraw-app/sentry";

import ExcalidrawApp from "./App";

window.__EXCALIDRAW_SHA__ = import.meta.env.VITE_APP_GIT_SHA;
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
// A fresh board never registers a worker. If an already-updated tab can
// see the legacy registration, retire only this board's known workers.
if (
  import.meta.env.PROD &&
  import.meta.env.VITE_APP_WS_SERVER_URL === "https://room.lilimath.ru" &&
  import.meta.env.BASE_URL === "/excalidraw/" &&
  "serviceWorker" in navigator
) {
  const scope = new URL(import.meta.env.BASE_URL, window.location.origin);
  const oldScripts = new Set(
    ["sw.js", "service-worker.js"].map((file) => new URL(file, scope).href),
  );
  void navigator.serviceWorker
    .getRegistration(scope.href)
    .then((registration) => {
      if (!registration || registration.scope !== scope.href) {
        return;
      }
      const workers = [
        registration.active,
        registration.waiting,
        registration.installing,
      ].filter((worker) => worker !== null);
      if (
        workers.length &&
        workers.every((worker) => oldScripts.has(worker.scriptURL))
      ) {
        return registration.unregister();
      }
    })
    .catch((error) =>
      console.error("Could not retire the board service worker", error),
    );
}
root.render(
  <StrictMode>
    <ExcalidrawApp />
  </StrictMode>,
);
