import { RefreshCw } from '../icons';
import Pill from '../ui/Pill';
import { timeAgo } from '../../lib/formatters';
import ProviderQuotaBody from './ProviderQuotaBody';
import { GreebleRings } from '../greebles';

// One subscription-quota card per enabled provider family. Providers with no
// queryable usage surface (supported: false) render a muted note, never an
// error; a supported adapter that failed transiently shows a soft warning.
export default function ProviderQuotaCard({ quota, resetTimeZone, onRefresh, refreshing, disabled, refreshError, passiveError, imageReadError }) {
  const issueText = (issue) => {
    if (!issue?.error || issue.quotaStatus === 'expired') return null;
    if (issue.quotaStatus === 'limit_reached') {
      const at = Date.parse(issue.fetchedAt);
      const window = issue.quotaScope && quota.limits?.find((limit) => limit.key === issue.quotaScope);
      const readAt = Date.parse(window?.readAt);
      if (Number.isFinite(at) && Number.isFinite(readAt) && at <= readAt) return null;
      return issue.error;
    }
    return issue.error;
  };
  let diagnostics = [...new Set([quota.providerIssue, refreshError, passiveError, imageReadError].map(issueText).filter(Boolean))];
  const bodyQuota = { ...quota, note: null };
  if (!quota.imageRefusals && !quota.limits?.length && diagnostics.length) {
    if (bodyQuota.error) diagnostics = diagnostics.filter((diagnostic) => diagnostic !== bodyQuota.error);
    else {
      bodyQuota.error = diagnostics[0];
      diagnostics = diagnostics.slice(1);
    }
  }
  const measuredLimits = (quota.limits || []).filter((limit) => Number.isFinite(limit?.percentUsed));
  const quotaRings = measuredLimits.slice(0, 4).map((limit) => ({
    value: limit.percentUsed,
    warn: 70,
    critical: 90,
    tone: 'success',
  }));
  const worstQuotaPct = measuredLimits.reduce((hi, limit) => Math.max(hi, limit.percentUsed), 0);
  const quotaRingTone = worstQuotaPct >= 90 ? 'error' : worstQuotaPct >= 70 ? 'warning' : 'success';

  return (
    <div className="min-w-0 bg-port-card border border-port-border rounded-lg p-2 sm:rounded-xl sm:p-4">
      <div className="flex items-center justify-between gap-1 sm:gap-2 mb-1 sm:mb-2">
        {/* min-w-0 so the provider name shrinks with the card instead of being
            crushed to nothing by the fixed-width controls beside it. */}
        <div className="flex min-w-0 items-center gap-2">
          {quotaRings.length > 0 && (
            <div className="hidden sm:block shrink-0">
              <GreebleRings
                rings={quotaRings}
                tone={quotaRingTone}
                width={32}
                height={32}
                className="rounded"
                title={measuredLimits.slice(0, 4).map((l) => `${l.label}: ${l.percentUsed}% used`).join(' · ')}
                decorative
              />
            </div>
          )}
          <h3 className="min-w-0 text-sm sm:text-base font-semibold text-white truncate">{quota.label}</h3>
        </div>
        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          {quota.plan && quota.plan !== 'unknown' && (
            <Pill tone="context" size="xs" className="hidden sm:inline-flex">{quota.plan}</Pill>
          )}
          {/* Per-card refresh: every family's reading is its own multi-second
              CLI/TUI scrape, so re-reading one provider must not respawn all
              of them. The button is a 44px touch target around the small
              icon; its negative margins let it overhang the header's line box
              and the card padding, so the compact phone card doesn't grow. */}
          {quota.canRefresh && <button
            type="button"
            onClick={() => onRefresh(quota.family)}
            disabled={refreshing || disabled}
            className="inline-flex items-center justify-center min-w-11 min-h-11 -my-2.5 -mr-2 text-gray-400 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
            title={`Refresh ${quota.label} usage`}
            aria-label={`Refresh ${quota.label} usage`}
          >
            {/* `will-change-transform` — see the section-level Refresh button's
                comment on the compositor-layer artifact this avoids. */}
            <RefreshCw size={14} className={`w-3 h-3 sm:w-3.5 sm:h-3.5 will-change-transform ${refreshing ? 'animate-spin' : ''}`} />
          </button>}
        </div>
      </div>

      {quota.imageRefusals ? (
        <div className="space-y-3">
          <p className="text-xs text-gray-500">Image providers do not report a quota meter.</p>
          {quota.imageRefusals.map(([key, refusal]) => <p key={key} className="text-xs text-port-warning break-words">{refusal.label || key}: refusal observed · {refusal.fetchedAt ? `reported ${timeAgo(refusal.fetchedAt, 'time unavailable')}` : 'report time unavailable'}; current availability may have changed.</p>)}
          {quota.imageObservations?.length > 0 && <p className="text-xs text-gray-500">Render counts are observations from each instance, not account-wide totals.</p>}
          {quota.imageObservations?.map((observation) => (
            <section key={observation.origin?.instanceId || 'self'} aria-label={`Image activity reported by ${observation.origin?.name || 'This instance'}`}>
              <p className="text-xs text-gray-400 mb-1 break-words">{observation.origin?.name || 'This instance'}{observation.fetchedAt ? ` · reported ${timeAgo(observation.fetchedAt, 'time unavailable')}` : ' · report time unavailable'}</p>
              <ProviderQuotaBody quota={{ ...observation, limits: [], error: undefined }} showActivity={false} showNote={false} showSource={false} />
            </section>
          ))}
        </div>
      ) : (
        <>
          <ProviderQuotaBody quota={bodyQuota} resetTimeZone={resetTimeZone} showActivity={false} showNote={false} showSource={false} />
          {quota.routingOverridden && <p className="mt-2 text-xs text-gray-500">Model routing may bypass this quota.</p>}
        </>
      )}
      {diagnostics.map((diagnostic) => <p key={diagnostic} className="mt-2 text-xs text-port-warning break-words">{diagnostic}</p>)}
    </div>
  );
}
