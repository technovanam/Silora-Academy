
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route } from 'react-router-dom';

import App from './App.jsx';
import { lazyPage } from './lazyPage.js';
import Home from './pages/Home.jsx';
import Maintenance from './pages/Maintenance.jsx';
import { MAINTENANCE_MODE, MAINTENANCE_PREVIEW_SECRET } from './config.js';
// Lazy load other pages
const About = lazyPage(() => import('./pages/About.jsx'));
const Services = lazyPage(() => import('./pages/Services.jsx'));
const Contact = lazyPage(() => import('./pages/Contact.jsx'));
const BookDemo = lazyPage(() => import('./pages/BookDemo.jsx'));
const JoinTutor = lazyPage(() => import('./pages/JoinTutor.jsx'));
const PortalApp = lazyPage(() => import('./portal/PortalApp.jsx'));
const NotFound = lazyPage(() => import('./pages/NotFound.jsx'));
import Seo from './components/Seo.jsx';
import './index.css';

// ============================================================
// APP ENTRY POINT & ROUTING
// ============================================================

// Helper: check if developer preview is enabled (via ?preview=devsecret)
function isDeveloperPreview() {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return params.get('preview') === MAINTENANCE_PREVIEW_SECRET;
}

// App routes for normal site
function AppRoutes() {
  return (
    <Routes>
      {/* The App component is the layout route */}
      <Route path="/" element={<App />}>
        {/* Child routes are rendered inside App's <Outlet> */}
        <Route index element={<Home />} />
        <Route path="about" element={<About />} />
        <Route path="services" element={<Services />} />
        <Route path="contact" element={<Contact />} />
        <Route path="book-demo" element={<BookDemo />} />
        <Route path="join-tutor" element={<JoinTutor />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      {/* Learning portal (admin / teacher / student) */}
      <Route
        path="/portal/*"
        element={
          <React.Suspense fallback={<div className="min-h-svh bg-surface" />}>
            <PortalApp />
          </React.Suspense>
        }
      />
    </Routes>
  );
}

// Pages pre-rendered at build time (scripts/prerender.mjs) already show their content.
// Load that page's code first so React swaps in identical content with no loading flash.
const PRERENDERED = { '/about': About, '/services': Services, '/contact': Contact, '/book-demo': BookDemo, '/join-tutor': JoinTutor };
const rootEl = document.getElementById('root');
const path = window.location.pathname.replace(/\/+$/, '') || '/';
const ready = rootEl.hasChildNodes() && PRERENDERED[path] ? PRERENDERED[path].preload().catch(() => {}) : Promise.resolve();

ready.then(() => ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <BrowserRouter>
      <Seo />
      {MAINTENANCE_MODE ? (
        <Routes>
          <Route
            path="*"
            element={
              isDeveloperPreview() ? <AppRoutes /> : <Maintenance />
            }
          />
        </Routes>
      ) : (
        <AppRoutes />
      )}
    </BrowserRouter>
  </React.StrictMode>
));
