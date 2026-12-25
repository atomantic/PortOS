// Coordinates global shell advisories into a single severity-ranked banner bar
// in document flow above <Outlet />, with an expandable inline tray for queued items.

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronUp } from './icons';

const SEVERITY_RANK = {
  error: 0,
  warning: 1,
  info: 2,
};

const TONES = {
  error: {
    wrapper: 'border-port-error/30 bg-port-error/10 text-port-error',
    iconColor: 'text-port-error',
    toggle: 'border-port-error/40 bg-port-error/15 text-port-error hover:bg-port-error/25',
    word: 'Error',
  },
  warning: {
    wrapper: 'border-port-warning/30 bg-port-warning/10 text-port-warning',
    iconColor: 'text-port-warning',
    toggle: 'border-port-warning/40 bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    word: 'Warning',
  },
  info: {
    wrapper: 'border-port-accent/30 bg-port-accent/10 text-port-accent',
    iconColor: 'text-port-accent',
    toggle: 'border-port-accent/40 bg-port-accent/15 text-port-accent hover:bg-port-accent/25',
    word: 'Note',
  },
};

function createAdvisoryStore() {
  const items = new Map();
  const listeners = new Set();
  let snapshot = [];

  const emit = () => {
    snapshot = [...items.values()].sort((a, b) => (
      (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99)
      || (a.order ?? 99) - (b.order ?? 99)
      || a.id.localeCompare(b.id)
    ));
    for (const listener of listeners) listener();
  };

  return {
    set(id, entry) {
      items.set(id, { ...entry, id });
      emit();
    },
    remove(id) {
      if (!items.has(id)) return;
      items.delete(id);
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
  };
}

const GlobalAdvisoryContext = createContext(null);

export function GlobalAdvisoryProvider({ children }) {
  const storeRef = useRef(null);
  if (!storeRef.current) storeRef.current = createAdvisoryStore();
  return (
    <GlobalAdvisoryContext value={storeRef.current}>
      {children}
    </GlobalAdvisoryContext>
  );
}

/**
 * Registers an active advisory with the nearest GlobalAdvisoryProvider.
 * Returns true when a coordinator is mounted so callers can omit standalone rendering.
 */
export function useRegisterGlobalAdvisory(id, entry) {
  const store = useContext(GlobalAdvisoryContext);

  useLayoutEffect(() => {
    if (!store) return undefined;
    if (entry) {
      store.set(id, entry);
    } else {
      store.remove(id);
    }
    return undefined;
  });

  useLayoutEffect(() => {
    if (!store) return undefined;
    return () => store.remove(id);
  }, [store, id]);

  return Boolean(store);
}

export function AdvisoryBanner({
  tone = 'warning',
  icon: Icon,
  role,
  testId,
  actions,
  extraToggle,
  dismissAction,
  children,
}) {
  const t = TONES[tone] || TONES.warning;
  const liveRole = role || (tone === 'error' ? 'alert' : 'status');
  const hasFooterControls = Boolean(actions || extraToggle || dismissAction);

  return (
    <div
      role={liveRole}
      data-testid={testId}
      className={`px-2.5 py-1.5 sm:px-3 text-xs border rounded ${t.wrapper} flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2`}
    >
      <div className="flex items-start gap-2 flex-1 min-w-0">
        {Icon ? (
          <Icon size={14} className={`shrink-0 mt-0.5 ${t.iconColor}`} aria-hidden="true" />
        ) : null}
        <div className="flex-1 min-w-0 [overflow-wrap:anywhere] leading-snug">
          <span className="sr-only">{t.word}: </span>
          {children}
        </div>
      </div>
      {hasFooterControls ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-5 sm:pl-0 sm:shrink-0 sm:gap-2">
          {actions}
          {(extraToggle || dismissAction) ? (
            <div className="ml-auto flex items-center gap-1.5 sm:ml-0">
              {extraToggle}
              {dismissAction}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const EMPTY_SNAPSHOT = [];
const NOOP_SUBSCRIBE = () => () => {};

export default function GlobalAdvisoryBar() {
  const store = useContext(GlobalAdvisoryContext);
  const advisories = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : () => EMPTY_SNAPSHOT,
    store ? store.getSnapshot : () => EMPTY_SNAPSHOT,
  );
  const [expanded, setExpanded] = useState(false);

  const primary = advisories[0] || null;
  const queued = advisories.slice(1);
  const showExpanded = expanded && queued.length > 0;

  useEffect(() => {
    if (queued.length === 0 && expanded) setExpanded(false);
  }, [queued.length, expanded]);

  if (!primary) return null;

  const primaryTone = TONES[primary.tone] || TONES.warning;
  const toggleButton = queued.length > 0 ? (
    <button
      type="button"
      onClick={() => setExpanded((prev) => !prev)}
      aria-expanded={showExpanded}
      aria-controls="global-advisory-queue"
      className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-tight font-medium transition-colors port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-3 pointer-coarse:text-xs ${primaryTone.toggle}`}
    >
      <span>+{queued.length} more</span>
      {showExpanded
        ? <ChevronUp size={12} aria-hidden="true" />
        : <ChevronDown size={12} aria-hidden="true" />}
    </button>
  ) : null;

  return (
    <div className="shrink-0 px-3 pt-1.5 print:hidden" data-testid="global-advisory-bar">
      <AdvisoryBanner
        tone={primary.tone}
        icon={primary.icon}
        role={primary.role}
        testId={primary.testId}
        actions={primary.actions}
        extraToggle={toggleButton}
        dismissAction={primary.dismissAction}
      >
        {primary.content}
      </AdvisoryBanner>

      {showExpanded ? (
        <div
          id="global-advisory-queue"
          data-testid="global-advisory-queue"
          className="mt-1.5 flex flex-col gap-1.5"
        >
          {queued.map((item) => (
            <AdvisoryBanner
              key={item.id}
              tone={item.tone}
              icon={item.icon}
              role={item.role}
              testId={item.testId}
              actions={item.actions}
              dismissAction={item.dismissAction}
            >
              {item.content}
            </AdvisoryBanner>
          ))}
        </div>
      ) : null}
    </div>
  );
}
