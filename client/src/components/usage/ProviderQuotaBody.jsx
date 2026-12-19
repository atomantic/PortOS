import { useState, useMemo } from 'react';
import { AlertTriangle } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import UsageMeter from './UsageMeter';
import { formatCompactCount } from '../../lib/formatters';

/**
 * The state ladder a subscription-quota reading renders through:
 * unsupported → still reading → errored → nothing to meter → meters.
 *
 * Extracted from the Usage page's `ProviderQuotaCard` (#7403) when the
 * Subscriptions page needed the same reading beside each plan. It had already
 * started to drift in its first copy — an inverted branch order, different
 * empty-state copy, and a dropped `metrics[]` branch, which is exactly the
 * branch that exists for a backend whose quota cannot be queried at all. One
 * ladder means a new provider shape is handled everywhere at once.
 *
 * Body only: the header, plan pill and per-card Refresh belong to each host,
 * because the Usage card and a Subscriptions row frame the same reading very
 * differently.
 */

// Small labelled stat, used for both the per-period activity counts and the
// `metrics[]` a backend returns when its quota can't be queried at all.
export function StatTile({ label, value, detail }) {
  return (
    <div className="bg-port-bg border border-port-border rounded-lg p-1.5 sm:p-2.5">
      <div className="text-[10px] sm:text-xs text-gray-400 mb-0.5">{label}</div>
      <div className="text-xs sm:text-sm text-white">{value}</div>
      {detail && <div className="text-[9px] sm:text-xs text-gray-500 mt-0.5">{detail}</div>}
    </div>
  );
}

export default function ProviderQuotaBody({ quota, resetTimeZone, showActivity = true, showNote = true, showSource = true }) {
  const [selectedPeriod, setSelectedPeriod] = useState(null);

  const hasPeriods = Boolean(
    quota?.metrics?.some((m) => m.periods && Object.keys(m.periods).length > 0)
  );

  const availablePeriods = useMemo(() => {
    if (!hasPeriods || !quota?.metrics) return [];
    const keys = new Set();
    for (const m of quota.metrics) {
      if (m.periods) {
        for (const k of Object.keys(m.periods)) keys.add(k);
      }
    }
    const order = ['24h', '7d', '30d', 'reset'];
    const labels = {
      '24h': '24h',
      '7d': 'Week',
      '30d': 'Month',
      reset: 'Reset',
    };
    return order.filter((k) => keys.has(k)).map((k) => ({ key: k, label: labels[k] || k }));
  }, [hasPeriods, quota?.metrics]);
  const effectivePeriod = [selectedPeriod, quota?.period, availablePeriods[0]?.key]
    .find((period) => availablePeriods.some((available) => available.key === period));

  if (!quota) return null;

  // Whether this card has anything to put on screen — the pending branch and the
  // empty state ask the same question from opposite sides, so they ask it once.
  const hasQuotaReading = Boolean(quota.limits?.length || quota.metrics?.length);
  const hasReadings = hasQuotaReading || Boolean(showActivity && quota.activity?.length);
  if (!quota.supported) {
    return (
      <p className="text-xs sm:text-sm text-gray-500">
        {quota.note || 'Usage reporting is not available for this provider.'}
      </p>
    );
  }

  // The reading is still being taken AND there is nothing to show meanwhile. It
  // comes BEFORE the error and empty branches because a pending card has no
  // limits — rendering it through those says "No rate-limit data reported",
  // which is a verdict about the provider rather than a statement about a scrape
  // still in flight.
  //
  // A pending card CAN carry meters: on a federated install a peer's reading
  // fills it while this machine's scrape runs. Those are worth showing, so this
  // branch yields to the meters below and the spinner moves down beside them.
  if (quota.pending && !hasReadings) {
    return (
      <div className="flex items-center gap-1.5 sm:gap-2 text-xs sm:text-sm text-gray-400 py-1">
        <BrailleSpinner />
        <span>{quota.note || 'Reading quota…'}</span>
      </div>
    );
  }

  // `error` is also how a card that read fine says it has nothing to meter, so
  // the note rides along — otherwise the one state where the reading's age
  // matters most is the one state that hides it.
  if (quota.error) {
    return (
      <div role="status" className="flex items-start gap-1.5 sm:gap-2 text-xs sm:text-sm text-gray-400 py-1">
        <AlertTriangle size={15} className="text-port-warning mt-0.5 shrink-0" />
        <span>
          {quota.error}
          {quota.note && <span className="block text-xs text-gray-500 mt-1">{quota.note}</span>}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-1 sm:space-y-2">
      {/* Meters from the fleet, with this machine's own reading still in
          flight — say so, or the peer's numbers look like the final answer. */}
      {quota.pending && (
        <div className="flex items-center gap-1.5 sm:gap-2 text-[10px] sm:text-xs text-gray-400">
          <BrailleSpinner />
          <span>{showSource ? "Reading this machine's usage…" : 'Reading quota…'}</span>
        </div>
      )}

      {quota.limits?.length > 0 && (
        <div>
          {quota.limits.map((limit) => (
            <UsageMeter key={limit.key} limit={limit} resetTimeZone={resetTimeZone} showSource={showSource} />
          ))}
        </div>
      )}

      {!hasQuotaReading && (
        <div className="text-xs sm:text-sm text-gray-500">No rate-limit data reported</div>
      )}

      {/* Backends with no queryable quota report observed counts instead of
          a meter — a percentage we cannot measure must not be invented. */}
      {quota.metrics?.length > 0 && (
        <div className="space-y-1.5 sm:space-y-2">
          {availablePeriods.length > 1 && (
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Usage period">
              {availablePeriods.map((p) => {
                const active = effectivePeriod === p.key;
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => setSelectedPeriod(p.key)}
                    aria-pressed={active}
                    className={`px-1.5 sm:px-2 py-0.5 rounded text-[10px] pointer-coarse:min-h-11 sm:text-xs font-medium transition-colors ${
                      active
                        ? 'bg-port-accent text-port-on-accent shadow-xs'
                        : 'text-gray-400 hover:text-white bg-port-bg border border-port-border'
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {quota.metrics.map((m) => {
              const periodData = m.periods?.[effectivePeriod];
              const value = periodData?.value ?? m.value;
              const detail = periodData?.detail ?? m.detail;
              return (
                <StatTile key={m.key} label={m.label} value={value} detail={detail} />
              );
            })}
          </div>
        </div>
      )}

      {showActivity && quota.activity?.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
          {quota.activity.map((a) => (
            <StatTile
              key={a.period}
              label={a.period}
              value={(
                <>
                  {formatCompactCount(a.requests)} requests
                  <span className="mx-2 text-gray-600">•</span>
                  {formatCompactCount(a.sessions)} sessions
                </>
              )}
            />
          ))}
        </div>
      )}

      {showNote && quota.note && (
        <p className="hidden sm:block text-xs text-gray-500">{quota.note}</p>
      )}
    </div>
  );
}
