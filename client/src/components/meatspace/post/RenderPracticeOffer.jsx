// Quiet "One-minute drill" pill beside an active render or agent wait state.
// Caches daily POST completion across mounts and syncs daily dismissal across surfaces.
import { useEffect, useSyncExternalStore } from 'react';
import { ExternalLink, X } from '../../icons';
import { Link, useInRouterContext, useLocation } from '../../../lib/router/index.js';
import { getPostStats } from '../../../services/apiMeatspace.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import { safeReadJsonStorage, safeReadStorage, safeRemoveStorage, safeWriteJsonStorage, safeWriteStorage } from '../../../lib/safeStorage.js';
import PostPromptShown from './PostPromptShown';

const HIDDEN_DAY_KEY = 'portos.post.renderOfferHidden';
const STATUS_CACHE_KEY = 'portos.post.renderOfferStatus';
const today = () => new Date().toDateString();

// Shared module-level store backed by localStorage (with in-memory fallback if
// storage is unavailable) so repeated mounts render from cache without a
// per-mount getPostStats round-trip and "Hide for today" dismisses every
// mounted offer immediately across surfaces and tabs.
let version = 0;
let memoryFallback = null;
let inFlight = null;
let generation = 0;
const subscribers = new Set();

const commitVersion = () => {
  version += 1;
  subscribers.forEach((listener) => listener());
};

const readCachedStatus = (currentDay) => {
  if (memoryFallback && memoryFallback.day === currentDay) {
    return memoryFallback.completedToday;
  }
  const cached = safeReadJsonStorage(STATUS_CACHE_KEY);
  if (cached && cached.day === currentDay && typeof cached.completedToday === 'boolean') {
    return cached.completedToday;
  }
  return null;
};

const writeCachedStatus = (currentDay, completedToday) => {
  const persisted = safeWriteJsonStorage(STATUS_CACHE_KEY, { day: currentDay, completedToday });
  memoryFallback = persisted ? null : { day: currentDay, completedToday };
  commitVersion();
};

const onStorage = (event) => {
  if (!event || event.key === null || event.key === HIDDEN_DAY_KEY || event.key === STATUS_CACHE_KEY) {
    commitVersion();
  }
};

const subscribe = (listener) => {
  if (subscribers.size === 0 && typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
    }
  };
};

const getSnapshot = () => version;

const ensurePostStatus = () => {
  const currentDay = today();
  if (readCachedStatus(currentDay) !== null) {
    return;
  }
  if (inFlight && inFlight.day === currentDay) {
    return;
  }
  const requested = generation;
  const request = Promise.resolve()
    .then(() => getPostStats(undefined, { silent: true }))
    .then((stats) => {
      if (inFlight?.promise === request) inFlight = null;
      if (requested !== generation) return;
      if (typeof stats?.completedToday === 'boolean') {
        writeCachedStatus(currentDay, stats.completedToday);
      }
    })
    .catch(() => {
      if (inFlight?.promise === request) inFlight = null;
    });
  inFlight = { day: currentDay, promise: request };
};

const hideForToday = () => {
  safeWriteStorage(HIDDEN_DAY_KEY, today());
  commitVersion();
};

// Test-only: reset cached daily POST completion status between tests.
export const __resetRenderPracticeOfferCache = () => {
  memoryFallback = null;
  safeRemoveStorage(STATUS_CACHE_KEY);
  inFlight = null;
  generation += 1;
};

export default function RenderPracticeOffer() {
  const { features } = useInstanceFeatures();
  useSyncExternalStore(subscribe, getSnapshot);
  const currentDay = today();
  const hidden = safeReadStorage(HIDDEN_DAY_KEY) === currentDay;
  if (hidden || features?.find((feature) => feature.id === 'post')?.enabled !== true) return null;
  const completedToday = readCachedStatus(currentDay);
  return <Offer completedToday={completedToday} onHide={hideForToday} />;
}

function Offer({ completedToday, onHide }) {
  const inRouter = useInRouterContext();
  useEffect(() => {
    if (completedToday === null) ensurePostStatus();
  }, [completedToday]);
  if (completedToday !== false) return null;
  return inRouter
    ? <RoutedOfferPill onHide={onHide} />
    : <OfferPill returnTo={typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : '/'} inRouter={false} onHide={onHide} />;
}

function RoutedOfferPill({ onHide }) {
  const { pathname, search } = useLocation();
  return <OfferPill returnTo={`${pathname}${search}`} inRouter onHide={onHide} />;
}

function OfferPill({ returnTo, inRouter, onHide }) {
  const href = `/post/launcher?${new URLSearchParams({ start: 'one', from: 'render', returnTo })}`;
  const linkClass = 'inline-flex min-h-[28px] items-center gap-1 py-0.5 text-port-text hover:text-port-accent pointer-coarse:min-h-11';
  const linkContent = (
    <>
      <span>One-minute drill</span>
      <ExternalLink size={11} aria-hidden="true" className="shrink-0 opacity-75" />
    </>
  );
  return (
    <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-full border border-port-accent/30 bg-port-accent/10 pl-2.5 pr-1 text-xs font-medium text-port-text transition-colors hover:border-port-accent/50">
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
