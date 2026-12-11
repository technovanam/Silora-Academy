// ============================================================================
// Keep every open portal on the latest version
// ----------------------------------------------------------------------------
// A portal tab (or the installed app on a phone) can stay open for days and keep running
// the code it first loaded – so fixes (like class sound) wouldn't reach that student.
// Each build writes /version.json with its id; when it differs from the id this code was
// built with, the page reloads at a safe moment:
//   • on the next page change (nothing typed is lost – the old page is being left anyway)
//   • when opening a class, before joining it
// Never during a class.
// ============================================================================
import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

const MINE = import.meta.env.VITE_BUILD_ID;
const CHECK_EVERY_MS = 5 * 60 * 1000;
let stale = false;
let latest = "";
let lastCheck = 0;

async function newerDeployed() {
  if (!MINE || import.meta.env.DEV) return false;
  try {
    const r = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return false;
    const j = await r.json();
    lastCheck = Date.now();
    if (j?.id && j.id !== MINE) {
      stale = true;
      latest = j.id;
    }
  } catch {
    /* offline or no version file: try again later */
  }
  return stale;
}

// At most one reload per new version: if the page still isn't the latest afterwards (a cache
// somewhere), carry on rather than reloading again and again
function reloadToLatest() {
  const key = "portal-reloaded-for";
  try {
    if (sessionStorage.getItem(key) === latest) return false;
    sessionStorage.setItem(key, latest);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

const inClass = (path) => /^\/portal\/(class|demo)\//.test(path);

export function AutoUpdate() {
  const { pathname } = useLocation();
  const first = useRef(true);

  // Page changes: reload into the new version if one is known (or found now on a class page)
  useEffect(() => {
    const isFirst = first.current;
    first.current = false;
    let gone = false;
    (async () => {
      if (inClass(pathname)) {
        // Opening a class: check right now, before the student joins
        if ((stale || (await newerDeployed())) && !gone) reloadToLatest();
        return;
      }
      if (stale && !isFirst) return reloadToLatest();
      // A page change is a safe moment: check (at most once a minute) and update straight away
      if (Date.now() - lastCheck > 60000 && (await newerDeployed()) && !isFirst && !gone) reloadToLatest();
    })();
    return () => {
      gone = true;
    };
  }, [pathname]);

  // In the background: every few minutes and when the tab comes back into view (only notes it)
  useEffect(() => {
    const t = setInterval(newerDeployed, CHECK_EVERY_MS);
    const onShow = () => document.visibilityState === "visible" && Date.now() - lastCheck > 60000 && newerDeployed();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, []);
  return null;
}
