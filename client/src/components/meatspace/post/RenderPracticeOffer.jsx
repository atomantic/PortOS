// Quiet "One-minute drill" pill beside an active render or agent wait state.
// Caches daily POST completion across mounts, reconciles on completion or tab return,
// and syncs daily dismissal across surfaces.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ExternalLink, X } from '../../icons';
import { Link, useInRouterContext, useLocation } from '../../../lib/router/index.js';
import { getPostStats } from '../../../services/apiMeatspace.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import { useSurfaceVisible } from '../../../hooks/useSurfaceVisibility.js';
import {
  __resetRenderPracticeOfferCache,
  ensurePostStatus,
  getPostOfferSnapshot,
  hideRenderOfferForToday,
  isRenderOfferHidden,
  isRenderOfferSlotOwner,
  readCachedPostStatus,
  registerRenderOfferSlot,
  subscribeActiveOfferRevalidation,
  subscribePostOffer,
} from '../../../lib/postCompletionCache.js';
import PostPromptShown from './PostPromptShown';

const fetchPostStats = () => getPostStats(undefined, { silent: true });
let nextOfferSlotId = 1;

// Check DOM/CSS visibility of the host surface (not viewport intersection) so
// hidden preserved panels (e.g. inactive DockWorkspace tabs) release the slot
// while active below-the-fold surfaces remain eligible and never starve.
function isElementTreeVisible(element) {
  if (!element || !element.isConnected) return false;
  if (typeof element.closest === 'function' && element.closest('[hidden]')) {
    return false;
  }
  const win = element.ownerDocument?.defaultView;
  for (let el = element; el && el.nodeType === 1; el = el.parentElement) {
    if (el.hidden) return false;
    if (typeof win?.getComputedStyle === 'function') {
      const style = win.getComputedStyle(el);
      if (
        style.display === 'none'
        || style.visibility === 'hidden'
        || style.visibility === 'collapse'
        || style.contentVisibility === 'hidden'
      ) {
        return false;
      }
    }
  }
  return true;
}

export { __resetRenderPracticeOfferCache };

export default function RenderPracticeOffer() {
  const { features } = useInstanceFeatures();
  useSyncExternalStore(subscribePostOffer, getPostOfferSnapshot);
  const currentDay = new Date().toDateString();
  const hidden = isRenderOfferHidden(currentDay);
  if (hidden || features?.find((feature) => feature.id === 'post')?.enabled !== true) return null;
  const completedToday = readCachedPostStatus(currentDay);
  return <Offer completedToday={completedToday} onHide={hideRenderOfferForToday} />;
}

function Offer({ completedToday, onHide }) {
  const [slotId] = useState(() => nextOfferSlotId++);
  const inRouter = useInRouterContext();
  const contextVisible = useSurfaceVisible();
  const probeRef = useRef(null);
  useEffect(() => subscribeActiveOfferRevalidation(fetchPostStats), []);
  useEffect(() => {
    if (completedToday === null) ensurePostStatus(fetchPostStats);
  }, [completedToday]);

  const eligible = completedToday === false && contextVisible;

  useLayoutEffect(() => {
    if (!eligible) return undefined;
    const host = probeRef.current?.parentElement;
    if (!host) return undefined;

    let unregister = null;
    const sync = () => {
      const visible = isElementTreeVisible(host);
      if (visible && !unregister) {
        unregister = registerRenderOfferSlot(slotId);
      } else if (!visible && unregister) {
        const cleanup = unregister;
        unregister = null;
        cleanup();
      }
    };
    sync();

    const observer = typeof MutationObserver === 'function' ? new MutationObserver(sync) : null;
    if (observer) {
      for (let el = host; el && el.nodeType === 1; el = el.parentElement) {
        observer.observe(el, { attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
      }
    }
    return () => {
      observer?.disconnect();
      if (unregister) {
        const cleanup = unregister;
        unregister = null;
        cleanup();
      }
    };
  }, [eligible, slotId]);

  if (!eligible) return null;
  if (!isRenderOfferSlotOwner(slotId)) {
    return <span ref={probeRef} aria-hidden="true" className="hidden" />;
  }
  return inRouter
    ? <RoutedOfferPill ref={probeRef} onHide={onHide} />
    : <OfferPill ref={probeRef} returnTo={typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : '/'} inRouter={false} onHide={onHide} />;
}

function RoutedOfferPill({ onHide, ref }) {
  const { pathname, search } = useLocation();
  return <OfferPill ref={ref} returnTo={`${pathname}${search}`} inRouter onHide={onHide} />;
}

function OfferPill({ returnTo, inRouter, onHide, ref }) {
  const href = `/post/launcher?${new URLSearchParams({ start: 'one', from: 'render', returnTo })}`;
  const linkClass = 'inline-flex min-h-[28px] items-center gap-1 py-0.5 text-port-text hover:text-port-accent pointer-coarse:min-h-11';
  const linkContent = (
    <>
      <span>One-minute drill</span>
      <ExternalLink size={11} aria-hidden="true" className="shrink-0 opacity-75" />
    </>
  );
  return (
    <span ref={ref} className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-full border border-port-accent/30 bg-port-accent/10 pl-2.5 pr-1 text-xs font-medium text-port-text transition-colors hover:border-port-accent/50">
      <PostPromptShown surface="render" />
      {inRouter ? (
        <Link to={href} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {linkContent}
        </Link>
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {linkContent}
        </a>
      )}
      <button
        type="button"
        onClick={onHide}
        aria-label="Hide the one-minute drill for today"
        title="Hide for today"
        className="inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded-full text-port-text-muted transition-colors hover:bg-port-border/40 hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11"
      >
        <X size={12} aria-hidden="true" />
      </button>
    </span>
  );
}
