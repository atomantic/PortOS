import { memo } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Wrench, ArrowRight } from '../../icons';
import { GreeblePressureBank, GreebleScope } from '../../greebles';
import { SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import WidgetUnavailable from '../WidgetUnavailable.jsx';
import { getAutoFixMetrics } from '../../../services/apiAgents.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatDurationMs } from '../../../lib/formatters';

const RESOURCE_EVENTS = ['cos:tasks:changed'];

// Auto-fix telemetry (issue #2328). Self-fetches the aggregated
// GET /api/autofix/metrics (derived server-side from persisted
// metadata.diagnostics) — this data is NOT part of dashboardState, so unlike
// the dashboardState-slice widgets this one owns its own subscription. Renders the
// overall auto-fix success rate, a daily success-rate trend sparkline, the
// fallback-tier breakdown, and median time-to-recovery.

const TIER_COLORS = {
  1: 'rgb(var(--port-success))', // config/env (cheapest fix)
  2: 'rgb(var(--port-accent))', // schema/type
  3: 'rgb(var(--port-warning))', // constrained-agent-retry
  4: 'rgb(var(--port-error))', // escalate
};

// Render a rate in [0,1] as a percent string, or an em dash for the null
// sentinel ("no data yet" must not read as 0%).
const pct = (rate) => (rate == null ? '—' : `${Math.round(rate * 100)}%`);

// Stable serialization of every slice the widget renders — the resource comparison key.
// Deliberately omits the server's `generatedAt` wall clock (changes every read)
// so identical data doesn't force a re-render, while any change to the rendered
// tiers / trend / recovery summary does.
const renderKey = (d) =>
  JSON.stringify({
    total: d?.total ?? null,
    overall: d?.overall ?? null,
    byTier: d?.byTier ?? null,
    timeToRecovery: d?.timeToRecovery ?? null,
    trend: d?.trend ?? null,
  });

const TIER_TONES = {
  1: 'success',
  2: 'accent',
  3: 'warning',
  4: 'error',
};

// Oscilloscope trace of the daily success-rate trend on a 0-100% scale.
// Days with a null rate (no denominator) are skipped so a gap doesn't read as 0%.
function TrendSparkline({ trend }) {
  const points = (trend || []).filter((d) => d.successRate != null);
  if (points.length < 2) return null;
  const last = points[points.length - 1];
  const values = points.map((d) => Math.round(d.successRate * 100));

  return (
    <GreebleScope
      values={values}
      min={0}
      max={100}
      tone={last.successRate >= 0.75 ? 'success' : last.successRate >= 0.45 ? 'warning' : 'error'}
      label="RATE"
      unit="%"
      width={136}
      height={44}
      className="rounded-lg"
      ariaLabel={`Success-rate trend, latest ${pct(last.successRate)}`}
    />
  );
}

function AutoFixMetricsWidget() {
  const { data, loading, error, refetch } = useSocketResource(
    () => getAutoFixMetrics({ silent: true }),
    {
      namespace: 'cos', events: RESOURCE_EVENTS,
      // Skip the re-render only when EVERY rendered slice is byte-identical.
      // `generatedAt` is the server's wall clock and changes every read, so it
      // must be excluded — but the comparison otherwise serializes the full
      // rendered payload (overall, per-tier rows, the trend series, the
      // time-to-recovery summary) so a tier redistribution or a same-length
      // trend whose values shifted still re-renders. The payload is tiny (a
      // few tiers + ≤30 trend days), so stringifying each snapshot is negligible.
      compare: (prev, next) => renderKey(prev) === renderKey(next),
    },
  );

  const header = (
    <div className="flex items-center gap-2 mb-3">
      <Wrench size={16} className="text-gray-500" />
      <h2 className="text-sm font-semibold text-white">Auto-Fix Telemetry</h2>
      <Link to="/cos" className="ml-auto flex items-center gap-1 text-xs text-port-accent hover:underline">
        Open <ArrowRight size={12} />
      </Link>
    </div>
  );

  const shell = (children) => (
    <div className="bg-port-card border border-port-border rounded-xl p-4 h-full">
      {header}
      {error && data && (
        <div className="mb-3">
          <WidgetUnavailable message="Auto-fix telemetry is stale" onRetry={refetch} />
        </div>
      )}
      {children}
    </div>
  );

  if (loading && !data) {
    return shell(
      <SkeletonRegion label="Loading auto-fix metrics" className="py-2">
        <SkeletonLines tone="border" widths={['w-2/3', 'w-full', 'w-1/2']} heightClass="h-3.5" />
      </SkeletonRegion>
    );
  }

  if (error && !data) {
    return shell(<WidgetUnavailable message="Auto-fix telemetry unavailable" onRetry={refetch} />);
  }

  // Empty state — no diagnostics-bearing tasks yet. Distinct from a 0% rate.
  if (!data || data.total === 0) {
    return shell(
      <div className="text-xs text-gray-500">
        No auto-fix activity yet. Provider/agent failures that trigger an
        investigation task will show up here, broken out by fallback tier and
        recovery rate.
      </div>,
    );
  }

  const { total, overall, byTier, timeToRecovery, trend } = data;

  return shell(
    <>
      <div className="flex items-end gap-3 mb-3">
        <div>
          <div className="text-2xl font-bold text-white leading-none">{pct(overall.successRate)}</div>
          <div className="text-xs text-gray-500 mt-1">
            {overall.resolved}/{total} recovered
          </div>
        </div>
        <div className="ml-auto">
          <TrendSparkline trend={trend} />
        </div>
      </div>

      {byTier?.length > 0 && (
        <div className="mb-3 overflow-hidden rounded-lg">
          <GreeblePressureBank
            channels={byTier.map((t) => ({
              label: `T${t.tier}`,
              ratio: t.successRate ?? 0,
              tone: TIER_TONES[t.tier] || 'accent',
            }))}
            height={Math.min(72, 12 + byTier.length * 14)}
            tooltip="Recovery success rate by fallback tier"
            decorative
          />
        </div>
      )}

      <div className="space-y-1.5 mb-3">
        {(byTier || []).map((t) => (
          <div key={t.tier} className="flex items-center gap-2 text-xs">
            <span
              className="inline-block w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: TIER_COLORS[t.tier] || 'rgb(var(--port-text-muted))' }}
              aria-hidden="true"
            />
            <span className="text-gray-300 flex-1 truncate" title={t.label}>
              T{t.tier} · {t.strategy}
            </span>
            <span className="text-gray-500 tabular-nums">
              {t.resolved}/{t.total}
            </span>
            <span className="text-gray-400 tabular-nums w-9 text-right">{pct(t.successRate)}</span>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between text-xs border-t border-port-border pt-2">
        <span className="text-gray-500">Median recovery</span>
        <span className="text-gray-300 tabular-nums">
          {timeToRecovery ? formatDurationMs(timeToRecovery.medianMs) : '—'}
        </span>
      </div>
    </>,
  );
}

export default memo(AutoFixMetricsWidget);
