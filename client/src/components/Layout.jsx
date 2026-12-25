// Renders the main navigation and route shell with an optional documentTitle override.

import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigationType } from '../lib/router/index.js';
import { Menu, Mic, Search } from './icons';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import { useErrorNotifications } from './useErrorNotifications';
import { useAgentCompletionToast } from './useAgentCompletionToast';
import { useOnDemandTaskToast } from './useOnDemandTaskToast';
import { useSharingNotifications } from './useSharingNotifications';
import { useAIStatusNotifications } from './useAIStatusNotifications';
import { awaitsKeyboardControl } from '../lib/keyboardControl.js';
import { lazyWithReload } from '../lib/lazyWithReload';
import { openCmdKSearch } from '../hooks/useCmdKSearch.js';
import { useFocusTrapPortalRef } from '../hooks/useFocusTrap.js';
import ActionActivityBar from './ui/ActionActivityBar';
import CmdKSearchGate from './CmdKSearchGate';
import DatabaseStatusBanner from './DatabaseStatusBanner.jsx';
import DocumentTitleContext from './DocumentTitleContext.js';
import GlobalAdvisoryBar, { GlobalAdvisoryProvider } from './GlobalAdvisoryBar.jsx';
import KeyboardHelpGate from './KeyboardHelpGate';
import Logo from './Logo';
import MaintenanceBanner from './MaintenanceBanner.jsx';
import { NotificationBell, NotificationBellProvider } from './NotificationBell.jsx';
import PasswordRiskWarning from './PasswordRiskWarning.jsx';
import SetupBanner from './SetupBanner';
import SidebarContext from './SidebarContext.jsx';
import SidebarNav from './SidebarNav.jsx';
import SocketReconnectingPill from './SocketReconnectingPill.jsx';
import ThemeModeToggle from './ThemeModeToggle.jsx';
import ThemeSwitcherGate from './ThemeSwitcherGate';
import UpdateBanners from './UpdateBanners';
import VoiceWidgetGate from './voice/VoiceWidgetGate';

const VersionSetupGuide = lazyWithReload(() => import('./onboarding/VersionSetupGuide.jsx'));

const SIDEBAR_KEY = 'portos-sidebar-collapsed';

export default function Layout({ documentTitle: documentTitleOverride }) {
  const routeTitle = useContext(DocumentTitleContext);
  const documentTitle = documentTitleOverride === undefined ? routeTitle : documentTitleOverride;
  const location = useLocation();
  const navigationType = useNavigationType();
  const previousLocation = useRef(location);
  const lastAnnouncement = useRef({ key: location.key, title: documentTitle, active: false });
  const announcedTextRef = useRef('');
  const [routeAnnouncement, setRouteAnnouncement] = useState('');
  const [collapsed, setCollapsed] = useState(() => safeReadStorage(SIDEBAR_KEY) === 'true');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [showVersionGuide, setShowVersionGuide] = useState(false);
  const [desktopNav, setDesktopNav] = useState(() => window.matchMedia('(min-width: 1024px)').matches);
  const menuButtonRef = useRef(null);
  const contentRef = useRef(null);
  const focusedMain = useRef(null);
  const sidebarRef = useRef(null);
  const mobileScrimRef = useFocusTrapPortalRef(sidebarRef);
  const mobileNavActive = mobileOpen && !desktopNav;
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const syncViewport = () => {
      setDesktopNav(media.matches);
      if (media.matches) setMobileOpen(false);
    };
    syncViewport();
    media.addEventListener('change', syncViewport);
    return () => media.removeEventListener('change', syncViewport);
  }, []);
  const closeMobileNav = useCallback(() => setMobileOpen(false), []);
  useEffect(closeMobileNav, [location.pathname, closeMobileNav]);
  useEffect(() => setShowVersionGuide(false), [location.key]);
  useEffect(() => {
    // Wait until main is no longer inert and the sidebar trap has restored focus.
    if (mobileNavActive) return;
    const previous = previousLocation.current;
    previousLocation.current = location;
    if (location.pathname === previous.pathname) return;
    const fromMobileNav = navigationType !== 'POP' && location.state?.mobileNavSourceKey === previous.key;
    // Nothing focused: the pressed control left with its page, and the new page took no focus in its own effects.
    if (fromMobileNav || (document.activeElement === document.body && !awaitsKeyboardControl())) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, [location, mobileNavActive, navigationType]);
  useEffect(() => {
    // A section's placeholder gives way to its own <main> once the code has loaded; focus on the first moves to the second.
    const observer = new MutationObserver((records) => {
      const placeholder = records.flatMap(({ removedNodes }) => [...removedNodes]).find(({ id }) => id === 'main-content');
      if (placeholder && placeholder === focusedMain.current && document.activeElement === document.body) {
        document.getElementById('main-content')?.focus({ preventScroll: true });
      }
    });
    observer.observe(contentRef.current, { childList: true });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const previous = lastAnnouncement.current;
    if (previous.key === location.key) {
      if (!previous.active || previous.title === documentTitle) {
        lastAnnouncement.current = { ...previous, title: documentTitle };
        return undefined;
      }
      lastAnnouncement.current = { key: location.key, title: documentTitle, active: true };
      announcedTextRef.current = documentTitle;
      setRouteAnnouncement(documentTitle);
      return undefined;
    }

    if (navigationType === 'REPLACE') {
      lastAnnouncement.current = { key: location.key, title: documentTitle, active: false };
      return undefined;
    }

    lastAnnouncement.current = { key: location.key, title: documentTitle, active: true };
    if (documentTitle && announcedTextRef.current === documentTitle) {
      announcedTextRef.current = '';
      setRouteAnnouncement('');
      const frame = requestAnimationFrame(() => {
        announcedTextRef.current = documentTitle;
        setRouteAnnouncement(documentTitle);
      });
      return () => cancelAnimationFrame(frame);
    }

    announcedTextRef.current = documentTitle;
    setRouteAnnouncement(documentTitle);
    return undefined;
  }, [documentTitle, location.key, navigationType]);
  useEffect(() => { safeWriteStorage(SIDEBAR_KEY, String(collapsed)); }, [collapsed]);
  const sidebarCollapsed = collapsed && !mobileOpen;
  const sidebarContext = useMemo(
    () => ({ collapsed: sidebarCollapsed, desktop: desktopNav, setCollapsed }),
    [sidebarCollapsed, desktopNav],
  );

  // Subscribe to server error notifications
  useErrorNotifications();
  // Toast when an auto-merge bucket overwrites a local record
  useSharingNotifications();

  // Subscribe to agent completion toasts
  useAgentCompletionToast();

  // Toast when a user-triggered on-demand task run found no actionable work
  useOnDemandTaskToast();

  // Live AI operation status (model loads, "calling LM Studio…", etc.)
  useAIStatusNotifications();

  return (
    <SidebarContext value={sidebarContext}>
      <div className="h-dvh-screen print:h-auto print:min-h-screen w-full max-w-full overflow-x-hidden bg-port-bg flex">
        {/* Owns the voice config for the toggle buttons below and appends the
            push-to-talk widget after its children, loading that chunk only once
            voice is enabled. */}
        <VoiceWidgetGate>
          <NotificationBellProvider>
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{routeAnnouncement}</div>
            {/* Skip to main content link for keyboard users */}
            <a
              href="#main-content"
              onClick={(event) => {
                event.preventDefault();
                document.getElementById('main-content')?.focus();
              }}
              className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-[100] focus:px-4 focus:py-2 focus:bg-port-accent focus:text-port-on-accent focus:rounded-lg"
            >
              Skip to main content
            </a>
            {/* Pointer-only scrim: the drawer's own button and Esc are the accessible dismissals. */}
            {mobileNavActive && (
              <div
                ref={mobileScrimRef}
                aria-hidden="true"
                data-testid="mobile-nav-scrim"
                className="fixed inset-0 bg-black/50 z-40 lg:hidden"
                onClick={closeMobileNav}
              />
            )}

            <SidebarNav
              sidebarRef={sidebarRef}
              collapsed={collapsed}
              setCollapsed={setCollapsed}
              mobileOpen={mobileOpen}
              closeMobileNav={closeMobileNav}
              desktopNav={desktopNav}
              onOpenVersionGuide={() => setShowVersionGuide(true)}
            />

            {/* Main area — print drops the sidebar offset so printed pages aren't shifted right */}
            <div
              ref={contentRef}
              onFocus={(event) => { focusedMain.current = event.target.id === 'main-content' ? event.target : null; }}
              className={`flex-1 flex flex-col min-w-0 max-w-full transition-all duration-300 print:ml-0 ${collapsed ? 'lg:ml-16' : 'lg:ml-64'}`}
            >
              {/* Mobile header */}
              <header className="port-app-topbar lg:hidden flex items-center justify-between gap-1 min-w-0 px-2 py-1.5 border-b border-port-border bg-port-card print:hidden">
                <button
                  ref={menuButtonRef}
                  onClick={() => {
                    menuButtonRef.current?.focus();
                    setMobileOpen(true);
                  }}
                  className="inline-flex shrink-0 items-center justify-center min-w-[44px] min-h-[44px] -ml-1 rounded-lg text-port-text-muted hover:text-port-text"
                  aria-label="Open navigation menu"
                  aria-expanded={mobileNavActive}
                  aria-controls="app-sidebar"
                >
                  <Menu size={20} aria-hidden="true" />
                </button>
                <div className="flex items-center gap-1.5 min-w-0">
                  <Logo size={22} className="shrink-0" />
                  <span className="sr-only min-[390px]:not-sr-only font-bold text-sm text-port-accent truncate">PortOS</span>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={openCmdKSearch}
                    className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-lg transition-colors text-port-text-muted hover:text-port-text"
                    title="Search"
                    aria-label="Open command palette"
                  >
                    <Search size={18} />
                  </button>
                  <ThemeModeToggle />
                  <ThemeSwitcherGate position="below" />
                  <Link
                    to="/voice/call"
                    aria-label="Open Voice Call"
                    title="Voice Call"
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-port-text-muted hover:text-port-accent"
                  >
                    <Mic size={18} aria-hidden="true" />
                  </Link>
                  <NotificationBell position="below" />
                </div>
              </header>

              {/* Update, out-of-sync, database, maintenance, and essential-setup advisories —
                  coordinated into one priority-capped inline banner in document flow above <Outlet />
                  so they push the page instead of covering a bottom-anchored composer (#3786). */}
              <GlobalAdvisoryProvider>
                <UpdateBanners />
                <SetupBanner />
                <DatabaseStatusBanner />
                <PasswordRiskWarning>
                  <MaintenanceBanner />
                  <GlobalAdvisoryBar />

                  {/* Main content — the matched route's shell (components/PageShell.jsx)
                      renders <main>, so the shell is declared where the route is. */}
                  <Outlet />
                  {/* Lazy global palette, inside the blocking password warning's context. */}
                  <CmdKSearchGate />
                </PasswordRiskWarning>
              </GlobalAdvisoryProvider>
            </div>
            {showVersionGuide && <Suspense fallback={<span className="sr-only" role="status">Opening release guide…</span>}>
              <VersionSetupGuide onClose={() => setShowVersionGuide(false)} />
            </Suspense>}
            <ActionActivityBar />
            {/* Keyboard shortcuts help — thin hotkey gate loads KeyboardHelp on first `?` */}
            <KeyboardHelpGate />
            {/* The one shared "your live views are frozen" signal — see #12027 */}
            <SocketReconnectingPill />
          </NotificationBellProvider>
        </VoiceWidgetGate>
      </div>
    </SidebarContext>
  );
}
