/**
 * Shared daily POST completion & render-offer dismissal store.
 *
 * Keeps `RenderPracticeOffer` mounts consistent across surfaces and tabs without
 * redundant per-mount stats requests, invalidates cached `false` on POST
 * completions and tab focus/visibility return, and guards against stale responses.
 */

import { subscribeVisibility } from '../hooks/useVisibilityEvent.js';
import {
  safeReadJsonStorage,
  safeReadStorage,
  safeRemoveStorage,
  safeWriteJsonStorage,
  safeWriteStorage,
} from './safeStorage.js';

const HIDDEN_DAY_KEY = 'portos.post.renderOfferHidden';
export const STATUS_CACHE_KEY = 'portos.post.renderOfferStatus';

const today = () => new Date().toDateString();

let version = 0;
let memoryFallback = null;
let inFlight = null;
let generation = 0;
const subscribers = new Set();
const activeRefreshers = new Set();
const offerSlots = new Set();
let unsubscribeVisibility = null;

const getOfferSlotOwner = () => offerSlots.values().next().value ?? null;

const commitVersion = () => {
  version += 1;
  subscribers.forEach((listener) => listener());
};

export const readCachedPostStatus = (currentDay = today()) => {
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

export const isRenderOfferHidden = (currentDay = today()) =>
  safeReadStorage(HIDDEN_DAY_KEY) === currentDay;

export const hideRenderOfferForToday = () => {
  safeWriteStorage(HIDDEN_DAY_KEY, today());
  commitVersion();
};

export const markPostCompletedToday = () => {
  const currentDay = today();
  generation += 1;
  inFlight = null;
  writeCachedStatus(currentDay, true);
};

export const markPostCompletedTodayIfCompleted = ({ requestedStatus, resultStatus, hasEvidence = true } = {}) => {
  if (requestedStatus === 'lapsed' || resultStatus === 'lapsed' || hasEvidence === false) {
    return false;
  }
  markPostCompletedToday();
  return true;
};

export const ensurePostStatus = (fetchStats, { force = false } = {}) => {
  const currentDay = today();
  const cached = readCachedPostStatus(currentDay);
  if (cached === true) {
    return;
  }
  if (!force && cached !== null) {
    return;
  }
  if (inFlight && inFlight.day === currentDay && (!force || inFlight.force)) {
    return;
  }
  const requested = force ? ++generation : generation;
  const request = Promise.resolve()
    .then(() => fetchStats())
    .then((stats) => {
      if (inFlight?.promise === request) inFlight = null;
      if (requested !== generation) return;
      if (typeof stats?.completedToday === 'boolean') {
        if (readCachedPostStatus(currentDay) === true && !stats.completedToday) return;
        writeCachedStatus(currentDay, stats.completedToday);
      }
    })
    .catch(() => {
      if (inFlight?.promise === request) inFlight = null;
    });
  inFlight = { day: currentDay, promise: request, force };
};

const revalidateActiveOffers = () => {
  const currentDay = today();
  if (readCachedPostStatus(currentDay) === true) return;
  const first = activeRefreshers.values().next().value;
  if (first?.fetchStats) {
    ensurePostStatus(first.fetchStats, { force: true });
  }
};

const onVisibility = (state) => {
  if (state === 'visible') revalidateActiveOffers();
};

const onFocus = () => {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  revalidateActiveOffers();
};

const onStorage = (event) => {
  if (!event || event.key === null || event.key === HIDDEN_DAY_KEY || event.key === STATUS_CACHE_KEY) {
    if (!event || event.key === null || event.key === STATUS_CACHE_KEY) {
      memoryFallback = null;
      if (readCachedPostStatus(today()) === true) {
        generation += 1;
        inFlight = null;
      }
    }
    commitVersion();
  }
};

export const subscribePostOffer = (listener) => {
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

export const subscribeActiveOfferRevalidation = (fetchStats) => {
  const entry = { fetchStats };
  if (activeRefreshers.size === 0) {
    unsubscribeVisibility = subscribeVisibility(onVisibility);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
  }
  activeRefreshers.add(entry);
  return () => {
    activeRefreshers.delete(entry);
    if (activeRefreshers.size === 0) {
      unsubscribeVisibility?.();
      unsubscribeVisibility = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
    }
  };
};

export const isRenderOfferSlotOwner = (slotId) => slotId != null && getOfferSlotOwner() === slotId;

export const registerRenderOfferSlot = (slotId) => {
  if (slotId == null) return () => {};
  const ownerBefore = getOfferSlotOwner();
  offerSlots.add(slotId);
  if (getOfferSlotOwner() !== ownerBefore) {
    commitVersion();
  }
  return () => {
    const prevOwner = getOfferSlotOwner();
    offerSlots.delete(slotId);
    if (getOfferSlotOwner() !== prevOwner) {
      commitVersion();
    }
  };
};

export const getPostOfferSnapshot = () => version;

// Test-only: reset cached daily POST completion status between tests.
export const __resetRenderPracticeOfferCache = () => {
  memoryFallback = null;
  safeRemoveStorage(STATUS_CACHE_KEY);
  inFlight = null;
  generation += 1;
  offerSlots.clear();
};
