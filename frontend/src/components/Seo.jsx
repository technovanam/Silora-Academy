import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { PAGES, NOT_FOUND, PORTAL, SITE_URL, OG_IMAGE } from "../seo";

// ============================================================
// Keeps <head> in step with the current page: title, description,
// canonical URL, robots, Open Graph / Twitter tags and JSON-LD.
// Tags it owns carry data-seo so they are replaced, never duplicated
// (also when the page was pre-rendered at build time).
// ============================================================

function setMeta(attr, key, content) {
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function setCanonical(href) {
  let el = document.head.querySelector('link[rel="canonical"]');
  if (!href) return el?.remove();
  if (!el) {
    el = document.createElement("link");
    el.rel = "canonical";
    document.head.appendChild(el);
  }
  el.href = href;
}

export default function Seo() {
  const { pathname } = useLocation();

  useEffect(() => {
    const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : "/";
    const portal = path === "/portal" || path.startsWith("/portal/") || path.startsWith("/demo/");
    const page = portal ? PORTAL : PAGES[path] || NOT_FOUND;
    const url = page.noindex ? null : `${SITE_URL}${path === "/" ? "/" : path}`;

    document.title = page.title;
    setMeta("name", "description", page.description);
    setMeta("name", "robots", page.noindex ? "noindex, nofollow" : "index, follow, max-image-preview:large, max-snippet:-1");
    setCanonical(url);
    setMeta("property", "og:title", page.title);
    setMeta("property", "og:description", page.description);
    setMeta("property", "og:url", url || SITE_URL + "/");
    setMeta("property", "og:image", OG_IMAGE);
    setMeta("name", "twitter:title", page.title);
    setMeta("name", "twitter:description", page.description);
    setMeta("name", "twitter:image", OG_IMAGE);

    document.head.querySelectorAll("script[data-seo]").forEach((s) => s.remove());
    for (const ld of page.ld || []) {
      const s = document.createElement("script");
      s.type = "application/ld+json";
      s.dataset.seo = "";
      s.textContent = JSON.stringify(ld);
      document.head.appendChild(s);
    }
  }, [pathname]);

  return null;
}
