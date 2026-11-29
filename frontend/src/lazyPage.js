// ============================================================
// Lazy-loaded pages that survive a new deploy.
// After a deploy the old page files are gone; a browser still showing the
// old version would fail to open the next page ("Failed to fetch
// dynamically imported module"). Then we reload once to get the new version.
// ============================================================
import React from "react";

const KEY = "silora.reloadedForUpdate";

function reloadOnce() {
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0);
    if (Date.now() - last < 60000) return false; // already tried – show the real error
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    /* storage blocked – still try once */
  }
  window.location.reload();
  return true;
}

export const lazyPage = (load) => {
  let Loaded = null;
  const get = () =>
    load()
      .then((m) => {
        Loaded = m.default;
        return m;
      })
      .catch((err) => {
        if (reloadOnce()) return new Promise(() => {}); // the page is reloading
        throw err;
      });
  const Lazy = React.lazy(get);
  // Once the code is loaded (e.g. by preload()), render it directly – no Suspense fallback
  // (chosen once per mount, so a page never remounts and loses form input)
  const Page = (props) => {
    const [C] = React.useState(() => Loaded || Lazy);
    return React.createElement(C, props);
  };
  Page.preload = get;
  return Page;
};

// Vite's own preloading of page files
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (e) => {
    if (reloadOnce()) e.preventDefault();
  });
}
