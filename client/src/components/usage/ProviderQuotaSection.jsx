import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from '../icons';
import { getProviderUsage } from '../../services/apiSystem.js';
import PageSkeleton from '../ui/PageSkeleton';
import { useSocketResource } from '../../hooks/useSocketResource';
import useMounted from '../../hooks/useMounted';
import { useQuotaUpdates } from '../../hooks/useQuotaUpdates';
import useUserTimezone from '../../hooks/useUserTimezone.js';
import ProviderQuotaCard from './ProviderQuotaCard';
import { expireQuotaWindows, groupQuotaCards, nextQuotaReset } from '../../lib/quotaCards';
import { initialQuotaState, startQuotaRead, finishQuotaRead, invalidatePeers } from '../../lib/quotaSectionState';

export const FLEET_SYNC_EVENTS = ['sync:progress'];
export const FLEET_BILLING_EVENTS = ['usage:fleet-billing-updated'];
export const isUsageSync = (payload) => payload?.phase === 'applied' && payload.category === 'usage';

// Desktop layout: one entry per grid cell, in display order, listing the
// families that cell holds. Claude and Antigravity each meter several windows
// and earn a cell to themselves; Codex and Grok report far less (typically a
// lone weekly window), so they share one cell stacked vertically instead of
// each padding out a half-empty full-height card.
//
// This is a fixed visual preference, deliberately NOT derived from how many
// meters a card happens to be carrying: a card's height changes between its
// pending, error, and loaded states, so a height-derived pairing would
// re-shuffle the whole grid every time a scrape landed.
const CELL_GROUPS = [['claude'], ['agy'], ['codex', 'grok']];
const GROUPED_FAMILIES = new Set(CELL_GROUPS.flat());

// Arrange the server's provider cards into grid cells: `{ key, cards[] }`, where
// a cell holding more than one card stacks them. A family absent from
// CELL_GROUPS (Image Gen, or one added later) still gets its own cell in server
// order — this is a display preference, never a filter.
export function arrangeQuotaCells(quotas) {
  const byFamily = new Map(quotas.map((q) => [q.family, q]));
  const toCell = (cards) => ({ key: cards.map((q) => q.groupKey || q.family).join('+'), cards });

  const grouped = CELL_GROUPS
    .map((families) => families.map((f) => byFamily.get(f)).filter(Boolean))
    .filter((cards) => cards.length > 0)
    .map(toCell);
  const rest = quotas.filter((q) => !GROUPED_FAMILIES.has(q.family)).map((q) => toCell([q]));

  return [...grouped, ...rest];
}

// Subscription usage for every enabled provider family (claude, codex, agy,
// grok). Self-contained fetch/loading/error state so it always renders above
// the PortOS-internal metrics.
export function ProviderQuotaSection({ billingRevision }) {
  const resetTimeZone = useUserTimezone();
  const mountedRef = useMounted();
  const [state, setState] = useState(initialQuotaState);
  // Events and promise completions can share a render batch. Advance the
  // snapshot synchronously so each transition sees the previous one.
  const current = useRef(state);
  const publish = useCallback((next) => {
    current.current = next;
    setState(next);
  }, []);
  const read = useCallback(async (options) => {
    const { state: pending, request } = startQuotaRead(current.current, options);
    publish(pending);
    const result = await getProviderUsage(options).catch(() => null);
    if (!mountedRef.current) return;
    const { state: settled, reload } = finishQuotaRead(current.current, request, result, Date.now());
    publish(settled);
    if (reload) void read({ refresh: false, scope: 'instances' });
  }, [mountedRef, publish]);

  const load = useCallback((refresh = false) => read({ refresh, scope: 'instances' }), [read]);
  const refreshFamily = (family) => read({ refresh: true, family, scope: 'instances', silent: false });
  const reloadBillingPeers = useCallback(() => read({ scope: 'peers', silent: true }), [read]);
  const { quotas, loading, localLoaded, cacheOnly, error, refreshAllError, coverage, imageQuotaComplete,
    imageReadError, refreshErrors, passiveErrors, refreshingFamilies, peerBillingError, peerBillingLoading } = state;

  useEffect(() => { void load(); }, [load]);

  // One deadline-based timer updates the UI at the earliest known reset. A
  // longer delay is re-armed at the browser timeout limit, without polling.
  useEffect(() => {
    const reset = nextQuotaReset(quotas);
    if (reset === null) return undefined;
    const maxDelay = 2_147_483_647;
    let timer;
    const schedule = () => {
      const remaining = reset - Date.now();
      timer = setTimeout(() => {
        if (!mountedRef.current) return;
        if (reset > Date.now()) schedule();
        else if (current.current.quotas === quotas) publish({ ...current.current, quotas: expireQuotaWindows(quotas) });
      }, Math.min(Math.max(remaining, 0), maxDelay));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [quotas, mountedRef, publish]);

  useEffect(() => { if (billingRevision) void reloadBillingPeers(); }, [billingRevision, reloadBillingPeers]);
  useSocketResource(() => reloadBillingPeers(), { events: FLEET_BILLING_EVENTS, immediate: false,
    matchesEvent: () => { publish(invalidatePeers(current.current)); return true; } });

  // Cards still being scraped come back `pending`; completion events reload them. See hooks/useQuotaUpdates.js.
  useQuotaUpdates(load);
  useSocketResource(() => load(), { namespace: 'instances', events: FLEET_SYNC_EVENTS, matchesEvent: isUsageSync, immediate: false });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-xl sm:text-2xl font-bold text-white">Subscription quotas</h2>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={loading}
          className="flex items-center justify-center gap-1.5 min-w-11 min-h-11 -my-2 px-2 sm:px-3 text-xs sm:text-sm text-gray-400 hover:text-white disabled:opacity-50"
          title="Refresh every provider's usage"
        >
          {/* `will-change-transform` promotes the icon to its own compositor
              layer before `animate-spin` starts — without it this button's
              continuous rotate restarts each poll and can leave a stale
              rasterized frame behind the live one on some GPUs. */}
          <RefreshCw size={15} className={`will-change-transform ${loading ? 'animate-spin' : ''}`} /> Refresh all
        </button>
      </div>

      <p className="text-xs text-gray-500">Readings from the same provider are assumed to share an account. The latest available reading for each quota window is shown; allowances are not added.</p>
      {coverage?.federationUnavailable && <p className="text-xs text-port-warning" role="status">Some peer quota readings are unavailable; displayed quotas may be incomplete.</p>}
      {peerBillingLoading && <p className="text-xs text-gray-500" role="status">Updating peer quota readings…</p>}
      {peerBillingError && <p className="text-xs text-port-warning" role="status">Couldn&rsquo;t update peer quota readings; displayed quotas may be incomplete.</p>}
      {imageQuotaComplete === false && <p className="text-xs text-port-warning">Image quota status is unavailable.</p>}
      {error && localLoaded && <p className="text-xs text-port-warning">Couldn&rsquo;t refresh quota readings; retained readings may be stale.</p>}
      {refreshAllError && !error && <p className="text-xs text-port-warning">Couldn&rsquo;t refresh all provider quotas; retained readings may be stale.</p>}

      {loading && !localLoaded && (
        // Reserve the quota-card grid below rather than a centered spinner
        // (#4147) — the cards are the whole section, so the reading arriving
        // shouldn't jump the page down by their height.
        <PageSkeleton
          header="none"
          label="Reading provider usage"
          layout="grid"
          gridColsClass="grid-cols-2 sm:grid-cols-1 lg:grid-cols-2"
          cards={4}
        />
      )}

      {!loading && error && !localLoaded && (
        <div className="flex items-start gap-2 text-sm text-gray-400 py-2">
          <AlertTriangle size={16} className="text-port-warning mt-0.5 shrink-0" />
          <span>Couldn&rsquo;t read provider usage.</span>
        </div>
      )}

      {quotas && (localLoaded || !loading) && (
        // `contents` makes the grouped desktop cells transparent to the mobile
        // grid, so each provider gets its own compact cell without duplicating
        // the card tree (which would confuse screen readers and text queries).
        <div className="grid grid-cols-2 sm:grid-cols-1 lg:grid-cols-2 gap-2 sm:gap-3 lg:gap-4 items-start" aria-label="Subscription provider usage">
          {arrangeQuotaCells(groupQuotaCards(quotas)).map((cell) => (
            <div key={cell.key} className="contents sm:block sm:space-y-4">
              {cell.cards.map((quota) => (
                <ProviderQuotaCard
                  key={quota.groupKey}
                  quota={quota}
                  resetTimeZone={resetTimeZone}
                  onRefresh={refreshFamily}
                  refreshing={refreshingFamilies.has(quota.family)}
                  disabled={loading}
                  refreshError={refreshErrors[quota.family]}
                  passiveError={passiveErrors[quota.family]}
                  imageReadError={quota.family === 'imagegen' ? imageReadError : null}
                />
              ))}
            </div>
          ))}
          {quotas.length === 0 && localLoaded && (
            <div className="col-span-2 sm:col-span-1 text-gray-500 text-sm">
              {cacheOnly ? 'No saved provider quota readings.' : 'No enabled providers report subscription usage.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ProviderQuotaSection;
