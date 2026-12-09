import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../excalidraw-app/sentry";

import ExcalidrawApp from "./App";

window.__EXCALIDRAW_SHA__ = import.meta.env.VITE_APP_GIT_SHA;
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
// The Workbox auto-update registration reloads every open page when an
// updated service worker takes control. Browsers check for worker updates
// periodically, which can interrupt long tutoring sessions and lose work.
// This app requires an online connection, so retire the old PWA workers.
if ("serviceWorker" in navigator) {
  void navigator.serviceWorker
    .getRegistrations()
    .then((registrations) =>
      Promise.all(
        registrations.map((registration) => registration.unregister()),
      ),
    )
    .catch((error) =>
      console.error("Could not unregister service workers", error),
    );
}
root.render(
  <StrictMode>
    <ExcalidrawApp />
  </StrictMode>,
);
