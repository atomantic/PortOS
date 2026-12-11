// Shows an animated Braille loading indicator with optional text and className.

import { useSyncExternalStore } from 'react';
import usePrefersReducedMotion from '../hooks/usePrefersReducedMotion.js';
import { subscribeVisibility } from '../hooks/useVisibilityEvent.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const INTERVAL_MS = 80;

// Single shared clock across every mounted BrailleSpinner: one 80ms interval
// and one visibility subscription (via `subscribeVisibility`), pausing while
// the tab is hidden and stopping completely when no active spinner is mounted.
const clockSubscribers = new Set();
let currentFrame = 0;
let timerId = null;
let unsubscribeVisibility = null;

const isDocumentHidden = () => (
  typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden')
);

const stopTimer = () => {
  if (timerId == null) return;
  clearInterval(timerId);
  timerId = null;
};

const startTimer = () => {
  if (timerId != null || typeof window === 'undefined' || clockSubscribers.size === 0 || isDocumentHidden()) return;
  // biome-ignore lint/plugin/lint-no-view-interval: Advances the shared spinner glyph clock; no I/O.
  timerId = setInterval(() => {
    currentFrame = (currentFrame + 1) % FRAMES.length;
    for (const listener of clockSubscribers) listener();
  }, INTERVAL_MS);
};

const handleVisibility = (state) => {
  if (state === 'hidden' || isDocumentHidden()) stopTimer();
  else startTimer();
};

const subscribeClock = (listener) => {
  clockSubscribers.add(listener);
  if (!unsubscribeVisibility) {
    unsubscribeVisibility = subscribeVisibility(handleVisibility);
  }
  startTimer();
  return () => {
    clockSubscribers.delete(listener);
    if (clockSubscribers.size === 0) {
      stopTimer();
      currentFrame = 0;
      if (unsubscribeVisibility) {
        unsubscribeVisibility();
        unsubscribeVisibility = null;
      }
    }
  };
};

const noopSubscribe = () => () => {};
const getFrameSnapshot = () => currentFrame;
const getStaticFrame = () => 0;

export default function BrailleSpinner({ text, className = '' }) {
  const reducedMotion = usePrefersReducedMotion();
  const frame = useSyncExternalStore(
    reducedMotion ? noopSubscribe : subscribeClock,
    reducedMotion ? getStaticFrame : getFrameSnapshot,
    getStaticFrame,
  );
  const accessibleLabel = text || 'Loading...';

  return (
    <span
      className={`text-port-accent ${className}`}
      role="status"
      aria-live="polite"
      aria-label={accessibleLabel}
    >
      <span aria-hidden="true">{FRAMES[frame]}</span>
      {text ? ` ${text}` : <span className="sr-only">Loading...</span>}
    </span>
  );
}
