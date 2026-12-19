import './lib/consoleFilters';
import { isPublicGuestRoute } from './lib/publicGuestRoutes';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { createPortal } from 'react-dom';
import { createBrowserRouter, RouterProvider } from './lib/router/index.js';
import { Toaster } from './components/ui/Toast';
import ErrorBoundary from './components/ErrorBoundary';
import RouteErrorFallback from './components/RouteErrorFallback';
import { ThemeProvider } from './components/ThemeContext';
import { preloadSavedTheme } from './components/useTheme';
import { isStaleChunkError, reloadOnceForStaleChunk } from './lib/staleChunkReload';
import { reportClientError } from './lib/clientErrorReporter';
import { registerServiceWorker } from './lib/registerServiceWorker';
import { suppressIosFocusZoom } from './lib/iosFocusZoom';
import { installActionFeedback } from './services/actionFeedback';
import DownloadManager from './components/DownloadManager';
import { getShellBootstrap } from './services/apiAppShell.js';
import { startShellBootstrap } from './services/shellBootstrap.js';
import App from './App';
import './index.css';

// Offline app-shell + low-bandwidth asset caching (production, secure-context
// only — no-op in dev and over plain-HTTP Tailnet). See lib/registerServiceWorker.
registerServiceWorker();

// Focusing a sub-16px field must not zoom the iPhone layout off-screen.
suppressIosFocusZoom();

// Tapped buttons show a busy state while the request they started is in flight.
installActionFeedback();

// Start checking for a newer build as soon as a chunk preload fails. Vite also
// emits this for module evaluation errors, so the recovery helper reloads only
// after the live shell confirms this tab is stale.
window.addEventListener('vite:preloadError', (event) => {
  if (isStaleChunkError(event.payload, { duringImport: true })) {
    void reloadOnceForStaleChunk();
  }
});

// Handle unhandled promise rejections — also a chance to catch stale chunks
// that surface as a rejected dynamic-import promise outside React's tree.
window.addEventListener('unhandledrejection', (event) => {
  if (isStaleChunkError(event.reason, { duringImport: true })) {
    event.preventDefault();
    void reloadOnceForStaleChunk().then((reloaded) => {
      if (reloaded) return;
      reportClientError({ type: 'unhandledrejection', reason: event.reason });
      console.error('❌ Unhandled Promise Rejection:', event.reason);
    });
    return;
  }
  // Report first so a hostile `event.reason` (throwing toString / circular)
  // can't take down the handler before `reportClientError` runs. Pass the
  // reason as a separate console argument — no implicit String() coercion.
  reportClientError({ type: 'unhandledrejection', reason: event.reason });
  console.error('❌ Unhandled Promise Rejection:', event.reason);
  event.preventDefault();
});

// Handle global errors
window.addEventListener('error', (event) => {
  console.error(`💥 Global Error: ${event.message}`);
  reportClientError({
    type: 'error',
    message: event.message,
    error: event.error,
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno,
  });
});

// One splat route holds the whole <Routes> tree in App.jsx, so new pages keep
// adding a <Route> there. Its errorElement is the last line of defence for a
// render error outside Layout's own page boundary. Every navigation goes
// through the router, which is what lets `useBlocker` stop a sidebar link, a
// ⌘K jump, a voice `ui_navigate`, or the browser Back button from dropping an
// unsaved draft (#3958, see hooks/useUnsavedChangesGuard).
const router = createBrowserRouter([
  {
    path: '*',
    errorElement: <RouteErrorFallback />,
    element: (
      <>
        <App />
        <DownloadManager />
        {/* Theme effects (scanlines, grid floor, aurora, sweep, grain) paint on
            this element's pseudo-elements and children — see the "Theme effects
            layer" in index.css. Each child is unstyled, and so inert, until its
            effect is listed by the active theme. */}
        <div className="port-fx-layer" aria-hidden="true">
          <span className="port-fx-aurora" />
          <span className="port-fx-sweep" />
          <span className="port-fx-grain" />
        </div>
        {createPortal(<Toaster
          position="bottom-right"
          toastOptions={{
            style: {
              background: 'rgb(var(--port-card) / var(--port-card-alpha, 1))',
              color: 'rgb(var(--port-text))',
              border: '1px solid rgb(var(--port-border) / var(--port-border-alpha, 1))',
              borderRadius: 'var(--port-radius-lg)',
              backdropFilter: 'var(--port-backdrop-filter)',
              boxShadow: 'var(--port-shadow-elevated)'
            }
          }}
        />, document.body)}
      </>
    ),
  },
]);

// The QR audience route is intentionally a no-bootstrap guest surface. Avoid
// the theme settings request on a password-gated install: its 401 redirect
// would otherwise replace the URL and discard the fragment credentials.
const { pathname } = window.location;
const isHostedAudienceRoute = isPublicGuestRoute(pathname);
const isChromeless = /^\/(login|ambient|eidoverse\/solo)\/?$/i.test(pathname);
if (!isHostedAudienceRoute) preloadSavedTheme();
if (!isHostedAudienceRoute && !isChromeless) startShellBootstrap(() => getShellBootstrap({ silent: true }));
const app = isHostedAudienceRoute
  ? <RouterProvider router={router} />
  : (
    <ThemeProvider>
      <RouterProvider router={router} />
    </ThemeProvider>
  );

ReactDOM.createRoot(document.getElementById('root'), {
  onCaughtError(error, errorInfo) {
    const boundaryProps = errorInfo.errorBoundary?.props;
    if (boundaryProps?.fallback !== null && !boundaryProps?.onError
      && !isStaleChunkError(error, { duringRender: true })) {
      void reportClientError({ type: 'error', message: error?.message, error });
    }
    // Providing onCaughtError replaces React's default console diagnostic.
    console.error('💥 React caught an error:', error, errorInfo.componentStack);
  },
}).render(
  <React.StrictMode>
    <ErrorBoundary>
      {app}
    </ErrorBoundary>
  </React.StrictMode>
);
