// ============================================================================
// Pre-renders the public pages into static HTML after `vite build`, so search
// engines and AI assistants (most of which don't run JavaScript) see the full
// page content, title, description and structured data straight away.
//
//   dist/index.html            → home page, pre-rendered
//   dist/about.html, …         → the other public pages (served at /about etc.
//                                via "cleanUrls" in firebase.prod.json)
//   dist/app.html              → the plain app shell, used for the portal and
//                                any other address (firebase.prod.json rewrite)
//
// Uses the Google Chrome (or Edge) installed on this computer. If neither is
// found the build still succeeds with the plain app shell and a warning.
// ============================================================================
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { preview } from "vite";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const ROUTES = ["/", "/about", "/services", "/contact", "/book-demo", "/join-tutor"];
const PORT = 4179;

// The app shell must exist before anything else (the hosting rewrite points to it)
fs.copyFileSync(path.join(dist, "index.html"), path.join(dist, "app.html"));

async function launch() {
  for (const channel of ["chrome", "msedge"]) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* try the next browser */
    }
  }
  return null;
}

const browser = await launch();
if (!browser) {
  console.warn("\n⚠️  prerender: Chrome/Edge not found – pages were NOT pre-rendered (the site still works, but SEO is weaker).\n");
  process.exit(0);
}

const server = await preview({ root, logLevel: "warn", preview: { port: PORT, strictPort: true, host: "127.0.0.1", open: false } });
const out = {};
let failed = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  for (const route of ROUTES) {
    await page.goto(`http://127.0.0.1:${PORT}${route}`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("#root main h1") && document.querySelector('script[type="application/ld+json"][data-seo]'), null, { timeout: 15000 });
    // Scroll through the page so scroll-triggered sections are revealed in the snapshot
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 500) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 60));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(900);
    const info = await page.evaluate(() => ({
      title: document.title,
      h1: document.querySelector("h1")?.textContent.trim() || "",
      words: document.querySelector("#root").innerText.split(/\s+/).length,
      canonical: document.querySelector('link[rel="canonical"]')?.href || "",
      noindex: /noindex/.test(document.querySelector('meta[name="robots"]')?.content || ""),
      ld: document.querySelectorAll('script[type="application/ld+json"]').length,
    }));
    if (!info.h1 || info.words < 80 || info.noindex || !info.canonical) {
      failed++;
      console.warn(`⚠️  prerender: ${route} looks wrong – skipped`, info);
      continue;
    }
    out[route] = "<!doctype html>\n" + (await page.evaluate(() => document.documentElement.outerHTML));
    console.log(`✓ ${route.padEnd(12)} ${info.words} words · ${info.ld} JSON-LD · "${info.title}"`);
  }
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}

for (const [route, html] of Object.entries(out)) {
  fs.writeFileSync(path.join(dist, route === "/" ? "index.html" : `${route.slice(1)}.html`), html);
}
console.log(`Pre-rendered ${Object.keys(out).length}/${ROUTES.length} pages${failed ? ` (${failed} skipped)` : ""}.`);
