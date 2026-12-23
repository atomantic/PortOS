/**
 * System Resources > Overview "Audit priority" section: each feature area's effective P0-P3 tier, where it came from, recent activity, and a pin control.
 *
 * A toggle on `INSTANCE_FEATURES_CHANGED` also reloads, since the feature-off tier follows the toggle. Own pin changes apply from the PUT response; a cleared pin needs the server to re-resolve the tier, so it (and a clear announced by another tab on `feature-priorities:updated`) does one targeted reload. No timer.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { INSTANCE_FEATURES_CHANGED } from '../../constants/events.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import BrailleSpinner from '../BrailleSpinner';
import { getFeaturePriorities, setFeaturePriorityPin } from '../../services/apiAppShell.js';
import useMounted from '../../hooks/useMounted.js';
import { formatDateNumeric } from '../../lib/formatters.js';

const TIER_CHOICES = ['P0', 'P1', 'P2', 'P3'];

const SOURCE_BADGES = {
  pinned: { label: 'Pinned', className: 'bg-port-accent/20 text-port-accent' },
  learned: { label: 'Learned', className: 'bg-port-success/20 text-port-success' },
  'feature-off': { label: 'Feature off', className: 'bg-gray-500/20 text-gray-300' },
  default: { label: 'Default', className: 'bg-port-border text-gray-300' },
};

const TIER_LEGEND = [
  ['P0', 'heavy daily use, audited first'],
  ['P1', 'normal'],
  ['P2', 'low use, real defects only'],
  ['P3', 'dormant, skipped'],
];

const FILTER_FIELD = 'min-h-[44px] max-w-full rounded-lg border border-port-border bg-port-bg px-3 text-sm text-white focus:border-port-accent';

const comparePriorities = (left, right) => TIER_CHOICES.indexOf(left.tier) - TIER_CHOICES.indexOf(right.tier)
  || Number(right.source === 'pinned') - Number(left.source === 'pinned')
  || (right.activeDays30 ?? 0) - (left.activeDays30 ?? 0)
  || left.label.localeCompare(right.label);

const pinRow = (row, tier) => ({ ...row, tier, source: 'pinned' });

const activityText = (row, learning) => {
  if (learning) return 'Still learning';
  const days = row.activeDays30 ?? 0;
  const last = row.lastActiveDay ? `, last ${formatDateNumeric(row.lastActiveDay, row.lastActiveDay)}` : '';
  return `Active ${days} of the last 30 days${last}`;
};

function SegmentButton({ active, disabled, onClick, children, label }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`min-h-[36px] min-w-[36px] px-3 py-1.5 text-xs rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${active
        ? 'bg-port-accent text-port-on-accent'
        : 'text-gray-400 hover:text-white hover:bg-port-border/70'}`}
    >
      {children}
    </button>
  );
}

export function FeaturePrioritiesSection() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [savingIds, setSavingIds] = useState(() => new Set());
  const [areaSearch, setAreaSearch] = useState('');
  const [tierFilter, setTierFilter] = useState('');
  const dataRef = useRef(null);
  const loadGeneration = useRef(0);
  const pendingLoads = useRef(0);
  // Per-area count of socket announcements, so a slow PUT response never overwrites a newer announcement for the same area.
  const announced = useRef({});
  const mounted = useMounted();

  const commit = useCallback((updater) => {
    const next = updater(dataRef.current);
    dataRef.current = next;
    setData(next);
  }, []);

  // Last request wins: a reload started by a newer event supersedes an older response still in flight.
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    pendingLoads.current += 1;
    const result = await getFeaturePriorities({ silent: true }).catch((err) => err instanceof Error ? err : new Error(String(err)));
    pendingLoads.current -= 1;
    if (!mounted.current || generation !== loadGeneration.current) return;
    if (result instanceof Error) {
      setLoadError(result);
      return;
    }
    setLoadError(null);
    commit(() => result);
  }, [commit]);

  const applyPin = useCallback(({ areaId, tier }) => {
    const row = dataRef.current?.areas?.find((entry) => entry.areaId === areaId);
    if (!row) {
      // A pin announced while the first read is in flight would be missing from that older snapshot.
      if (pendingLoads.current > 0) void load();
      return;
    }
    if (tier === null) {
      // A row that still shows a pin needs the server to re-resolve it, and so does any read in flight, which may have captured the pin about to be cleared; otherwise the echo of our own clear is absorbed.
      if (row.source === 'pinned' || pendingLoads.current > 0) void load();
      return;
    }
    commit((prev) => ({ ...prev, areas: prev.areas.map((entry) => (entry.areaId === areaId ? pinRow(entry, tier) : entry)) }));
    // A read already in flight may predate this pin and would overwrite it; supersede it with a fresh read rather than dropping it, since it may also carry another area's cleared pin.
    if (pendingLoads.current > 0) void load();
  }, [commit, load]);

  useEffect(() => {
    void load();
  }, [load]);

  useSocketEvent('feature-priorities:updated', update => {
    announced.current[update.areaId] = (announced.current[update.areaId] || 0) + 1;
    applyPin(update);
  }, { reconcile: load });

  // Toggling an optional feature changes its feature-off tier without any pin event.
  useEffect(() => {
    const reload = () => { void load(); };
    window.addEventListener(INSTANCE_FEATURES_CHANGED, reload);
    return () => window.removeEventListener(INSTANCE_FEATURES_CHANGED, reload);
  }, [load]);

  const choose = async (row, tier) => {
    if (savingIds.has(row.areaId)) return;
    if (tier === null ? row.source !== 'pinned' : (row.source === 'pinned' && row.tier === tier)) return;
    setSavingIds((prev) => new Set(prev).add(row.areaId));
    const announcedBefore = announced.current[row.areaId] || 0;
    // The wrapper's default error handling toasts a failed save; the row keeps its previous value.
    const saved = await setFeaturePriorityPin(row.areaId, tier).catch(() => null);
    if (mounted.current) {
      setSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(row.areaId);
        return next;
      });
    }
    // An announcement for this area that landed during the save (our own echo or another tab) already applied the newer state.
    if (saved && mounted.current && (announced.current[row.areaId] || 0) === announcedBefore) applyPin(saved);
  };

  const learning = data ? data.evidenceDays < data.minEvidenceDays : false;

  const query = areaSearch.trim().toLowerCase();
  const visibleAreas = data?.areas.filter((row) => (
    (!tierFilter || row.tier === tierFilter)
    && (row.label.toLowerCase().includes(query) || row.areaId.includes(query))
  )).sort(comparePriorities);

  return (
    <details className="space-y-3 rounded-xl border border-port-border bg-port-card p-4">
      <summary className="min-h-[44px] cursor-pointer py-2 text-white">
        <h2 className="inline text-lg font-semibold">Audit priority</h2>
      </summary>
      <div>
        <p className="text-sm text-gray-400 mt-1">
          Scheduled code-quality audits favor the areas you use. Pin a tier to override what PortOS learned, or choose Auto to let it decide.
        </p>
        <p className="text-xs text-gray-500 mt-1">
          {TIER_LEGEND.map(([tier, meaning]) => `${tier} ${meaning}`).join(' · ')}. Security, privacy and data-safety audits always cover everything.
        </p>
        {learning && (
          <p className="text-sm text-port-warning mt-2">
            Still learning: enabled areas without a pin default to P1 until this install has {data.minEvidenceDays} days of activity ({data.evidenceDays} so far).
          </p>
        )}
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 bg-port-card border border-port-border rounded-lg p-4 text-sm">
          <span className="text-port-error">{loadError.message || 'Failed to load audit priorities'}</span>
          <button
            type="button"
            onClick={() => load()}
            className="inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 text-white rounded transition-colors"
          >
            Retry
          </button>
        </div>
      )}

      {!data && !loadError && <BrailleSpinner text="Loading audit priorities" />}

      {data && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-48">
            <label htmlFor="audit-priority-search" className="mb-1 block text-xs text-gray-400">Search feature areas</label>
            <input
              id="audit-priority-search"
              type="search"
              value={areaSearch}
              onChange={(event) => setAreaSearch(event.target.value)}
              className={`${FILTER_FIELD} w-full`}
            />
          </div>
          <div>
            <label htmlFor="audit-priority-tier" className="mb-1 block text-xs text-gray-400">Audit tier</label>
            <select
              id="audit-priority-tier"
              value={tierFilter}
              onChange={(event) => setTierFilter(event.target.value)}
              className={FILTER_FIELD}
            >
              <option value="">All tiers</option>
              {TIER_CHOICES.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
            </select>
          </div>
        </div>
      )}

      {visibleAreas?.length === 0 && (
        <p role="status" className="text-sm text-gray-400">
          {data.areas.length ? 'No feature areas match these filters.' : 'No feature areas are registered.'}
        </p>
      )}

      {visibleAreas?.length > 0 && (
        <ul className="space-y-2">
          {visibleAreas.map((row) => {
            const badge = SOURCE_BADGES[row.source] || SOURCE_BADGES.default;
            const saving = savingIds.has(row.areaId);
            return (
              <li
                key={row.areaId}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-port-card border border-port-border rounded-lg p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-white break-words">{row.label}</h3>
                    <span className="text-xs font-mono text-white" data-testid={`tier-${row.areaId}`}>{row.tier}</span>
                    <span className={`text-xs px-1.5 py-0.5 rounded ${badge.className}`}>{badge.label}</span>
                  </div>
                  <p className="text-xs text-gray-500 mt-1">{activityText(row, learning)}</p>
                </div>
                <div role="group" aria-label={`${row.label} audit priority`} className="inline-flex flex-wrap gap-1 rounded-lg border border-port-border p-1 shrink-0 self-start sm:self-center">
                  <SegmentButton active={row.source !== 'pinned'} disabled={saving} onClick={() => choose(row, null)} label={`${row.label}: Auto`}>Auto</SegmentButton>
                  {TIER_CHOICES.map((tier) => (
                    <SegmentButton
                      key={tier}
                      active={row.source === 'pinned' && row.tier === tier}
                      disabled={saving}
                      onClick={() => choose(row, tier)}
                      label={`${row.label}: ${tier}`}
                    >
                      {tier}
                    </SegmentButton>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

export default FeaturePrioritiesSection;
