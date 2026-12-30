import { useId, useState } from 'react';
import { ExternalLink, Flame, TrendingUp } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import { formatCount, formatDate } from '../../lib/formatters';
import XAgeGrowthPanel from './XAgeGrowthPanel';
import { XDraftTagBadges } from './XDraftTagsFields';

const secondaryButton = 'port-btn port-btn-secondary text-xs';
const tintButton = 'port-btn port-btn-tint text-xs';

const formatSignedDelta = (value) => {
  if (value == null) return '—';
  if (value === 0) return '0';
  return `${value > 0 ? '+' : ''}${formatCount(value)}`;
};

function TagBreakdownTable({ title, rows }) {
  const headingId = useId();
  if (!rows?.length) return null;
  return (
    <div className="min-w-0 rounded border border-port-border p-3">
      <h4 id={headingId} className="text-xs font-semibold uppercase tracking-wide text-port-text-muted">{title}</h4>
      <div className="mt-2 overflow-x-auto">
        <table aria-labelledby={headingId} className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-port-border text-port-text-muted">
              <th scope="col" className="py-1 pr-2 font-medium">Tag</th>
              <th scope="col" className="py-1 px-2 font-medium text-right">Posts</th>
              <th scope="col" className="py-1 px-2 font-medium text-right">Median</th>
              <th scope="col" className="py-1 pl-2 font-medium text-right">Best</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.tag} className="border-b border-port-border/50 last:border-0">
                <td className="py-1.5 pr-2 text-port-text">{row.tag}</td>
                <td className="py-1.5 px-2 text-right text-port-text-muted">{formatCount(row.count)}</td>
                <td className="py-1.5 px-2 text-right font-medium text-port-text">{formatCount(row.medianImpressions != null ? Math.round(row.medianImpressions) : null)}</td>
                <td className="py-1.5 pl-2 text-right text-port-text-muted">{formatCount(row.maxImpressions)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function XGrowthPanel({ growth, status, error, onRetry, onDraftFollowUp }) {
  const [showAllSnapshots, setShowAllSnapshots] = useState(false);
  const [selectedBatchNumber, setSelectedBatchNumber] = useState(null);

  if (status === 'error') {
    return (
      <section className="rounded border border-port-border bg-port-card p-4">
        <h2 className="font-semibold text-port-text">Growth feedback loop</h2>
        <div role="alert" className="mt-3 rounded border border-port-error p-3 text-sm text-port-error">
          {error}{' '}
          <button type="button" className={secondaryButton} onClick={onRetry}>Retry growth</button>
        </div>
      </section>
    );
  }

  if (status === 'loading' || !growth) {
    return (
      <section className="rounded border border-port-border bg-port-card p-4">
        <h2 className="font-semibold text-port-text">Growth feedback loop</h2>
        <div className="mt-3 text-sm text-port-text-muted"><BrailleSpinner text="Loading growth metrics…" /></div>
      </section>
    );
  }

  const breakouts = growth.breakouts || [];
  const snapshots = growth.followerSnapshots || [];
  const visibleSnapshots = showAllSnapshots ? snapshots : snapshots.slice(0, 14);
  const batchReview = growth.batchReview || { batchSize: 30, totalOriginals: 0, completedBatches: 0, nextBatchProgress: { count: 0, target: 30 }, batches: [] };
  const batches = batchReview.batches || [];
  const activeBatch = batches.find((batch) => batch.batchNumber === selectedBatchNumber) || batches[0] || null;
  const medianRounded = growth.medianImpressions != null ? Math.round(growth.medianImpressions) : null;
  const breakoutThreshold = growth.medianImpressions != null && growth.medianImpressions > 0 ? Math.round(growth.medianImpressions * 5) : null;

  return (
    <div className="space-y-4">
      <XAgeGrowthPanel key={growth.accountId} accountId={growth.accountId} ageGrowth={growth.ageGrowth} onSaved={() => onRetry(true)} />
      <section aria-labelledby="x-breakouts-heading" className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="x-breakouts-heading" className="flex items-center gap-1.5 font-semibold text-port-text">
              <Flame size={16} className="text-port-warning" /> Breakout posts (48h)
            </h2>
            <p className="mt-1 text-sm text-port-text-muted">
              Latest captured impressions on posts younger than 48 hours, compared with the mixed-age original-post median (not an age-matched measure).
            </p>
          </div>
          {medianRounded != null && (
            <span className="rounded border border-port-border bg-port-bg px-2.5 py-1 text-xs text-port-text-muted">
              Median: <strong className="text-port-text">{formatCount(medianRounded)}</strong>
              {breakoutThreshold != null ? ` · 5× threshold: ${formatCount(breakoutThreshold)}` : ''}
            </span>
          )}
        </div>

        {breakouts.length > 0 ? (
          <div className="mt-3 space-y-2">
            {breakouts.map((item) => (
              <article key={item.remoteId} className="rounded border border-port-warning/40 bg-port-warning/5 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 rounded border border-port-warning/50 bg-port-warning/15 px-2 py-0.5 font-semibold text-port-warning">
                      {item.multiplier}× median
                    </span>
                    <span className="text-port-text-muted"><strong className="text-port-text">{formatCount(item.impressions)}</strong> impressions</span>
                    <span className="text-port-text-muted">{item.ageHours}h ago</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {item.sourceUrl && (
                      <a className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline" href={item.sourceUrl} target="_blank" rel="noreferrer">
                        <ExternalLink size={12} /> Open on X
                      </a>
                    )}
                    <button type="button" className={tintButton} onClick={() => onDraftFollowUp(item)}>
                      Draft follow-up
                    </button>
                  </div>
                </div>
                <p className="mt-2 whitespace-pre-wrap wrap-anywhere text-sm text-port-text">{item.body || '(no text captured)'}</p>
                {item.draft && <XDraftTagBadges pillar={item.draft.pillar} format={item.draft.format} hookType={item.draft.hookType} className="mt-2" />}
              </article>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-sm text-port-text-muted">
            {breakoutThreshold != null
              ? `No latest-metric breakouts among posts younger than 48 hours (threshold: ${formatCount(breakoutThreshold)} impressions across ${formatCount(growth.originalsCount)} originals).`
              : 'Capture at least 3 original posts with impressions to detect 5× breakouts.'}
          </p>
        )}
      </section>

      <section aria-labelledby="x-followers-heading" className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="x-followers-heading" className="flex items-center gap-1.5 font-semibold text-port-text">
              <TrendingUp size={16} className="text-port-accent" /> Daily follower snapshots
            </h2>
            <p className="mt-1 text-sm text-port-text-muted">Appends at most one snapshot per day on each successful diagnostic sync.</p>
          </div>
          {growth.followerDelta && (
            <span className="rounded border border-port-border bg-port-bg px-2.5 py-1 text-xs text-port-text-muted">
              {formatSignedDelta(growth.followerDelta.followers)} followers since {growth.followerDelta.sinceDate}
            </span>
          )}
        </div>

        {snapshots.length === 0 ? (
          <p className="mt-3 text-sm text-port-text-muted">Run a diagnostic to start recording daily follower snapshots.</p>
        ) : (
          <div className="mt-3">
            <div className="overflow-x-auto">
              <table aria-labelledby="x-followers-heading" className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-port-border text-port-text-muted">
                    <th scope="col" className="py-1.5 pr-3 font-medium">Date</th>
                    <th scope="col" className="py-1.5 px-3 font-medium text-right">Followers</th>
                    <th scope="col" className="py-1.5 px-3 font-medium text-right">Change</th>
                    <th scope="col" className="py-1.5 px-3 font-medium text-right">Following</th>
                    <th scope="col" className="py-1.5 pl-3 font-medium text-right">Posts</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleSnapshots.map((snap, index) => {
                    const older = snapshots[index + 1];
                    const delta = older && Number.isInteger(snap.followers) && Number.isInteger(older.followers)
                      ? snap.followers - older.followers
                      : null;
                    return (
                      <tr key={snap.date} className="border-b border-port-border/50 last:border-0">
                        <td className="py-1.5 pr-3 text-port-text-muted">{snap.date}</td>
                        <td className="py-1.5 px-3 text-right font-medium text-port-text">{formatCount(snap.followers)}</td>
                        <td className={`py-1.5 px-3 text-right ${delta > 0 ? 'text-port-success' : delta < 0 ? 'text-port-error' : 'text-port-text-muted'}`}>
                          {formatSignedDelta(delta)}
                        </td>
                        <td className="py-1.5 px-3 text-right text-port-text-muted">{formatCount(snap.following)}</td>
                        <td className="py-1.5 pl-3 text-right text-port-text-muted">{formatCount(snap.postCount)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {snapshots.length > 14 && (
              <button type="button" className={`${secondaryButton} mt-2`} onClick={() => setShowAllSnapshots((prev) => !prev)}>
                {showAllSnapshots ? 'Show latest 14 days' : `Show all ${snapshots.length} snapshots`}
              </button>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="x-batch-review-heading" className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="x-batch-review-heading" className="font-semibold text-port-text">Batch review (every {batchReview.batchSize} originals)</h2>
            <p className="mt-1 text-sm text-port-text-muted">
              {formatCount(batchReview.totalOriginals)} original(s) captured · {batchReview.completedBatches} completed batch{batchReview.completedBatches === 1 ? '' : 'es'}
              {' · '}next batch: {batchReview.nextBatchProgress.count}/{batchReview.nextBatchProgress.target} · Latest counts at mixed post ages
            </p>
          </div>
          {batches.length > 1 && (
            <label className="flex items-center gap-2 text-xs text-port-text-muted">
              <span>Batch</span>
              <select
                aria-label="Select batch review"
                className="rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text"
                value={activeBatch?.batchNumber ?? ''}
                onChange={(event) => setSelectedBatchNumber(Number(event.target.value))}
              >
                {batches.map((batch) => (
                  <option key={batch.batchNumber} value={batch.batchNumber}>
                    Batch #{batch.batchNumber} ({batch.postCount} originals)
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {!activeBatch ? (
          <p className="mt-3 text-sm text-port-text-muted">
            Capture {batchReview.batchSize - batchReview.nextBatchProgress.count} more original post(s) to unlock the first {batchReview.batchSize}-post batch review.
          </p>
        ) : (
          <div className="mt-3 space-y-4">
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="rounded border border-port-border p-3">
                <div className="text-xs uppercase tracking-wide text-port-text-muted">Batch #{activeBatch.batchNumber}</div>
                <div className="mt-1 text-sm font-medium text-port-text">
                  {activeBatch.from ? `${formatDate(activeBatch.from)} – ${formatDate(activeBatch.to)}` : `${activeBatch.postCount} originals`}
                </div>
              </div>
              <div className="rounded border border-port-border p-3">
                <div className="text-xs uppercase tracking-wide text-port-text-muted">Batch median</div>
                <div className="mt-1 text-xl font-semibold text-port-text">
                  {formatCount(activeBatch.medianImpressions != null ? Math.round(activeBatch.medianImpressions) : null)}
                </div>
              </div>
              <div className="rounded border border-port-border p-3">
                <div className="text-xs uppercase tracking-wide text-port-text-muted">Outliers (≥2×)</div>
                <div className="mt-1 text-xl font-semibold text-port-text">{formatCount(activeBatch.outliers.length)}</div>
              </div>
              <div className="rounded border border-port-border p-3">
                <div className="text-xs uppercase tracking-wide text-port-text-muted">Tagged posts</div>
                <div className="mt-1 text-xl font-semibold text-port-text">{activeBatch.taggedCount}/{activeBatch.postCount}</div>
              </div>
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-port-text-muted">Top outliers</h3>
              {activeBatch.outliers.length === 0 ? (
                <p className="mt-1 text-xs text-port-text-muted">No posts reached 2× the batch median.</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {activeBatch.outliers.map((outlier) => (
                    <article key={outlier.remoteId} className="rounded border border-port-border p-2.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-port-text">{formatCount(outlier.impressions)} impressions</span>
                          <span className="rounded border border-port-border bg-port-bg px-1.5 py-0.5 text-port-text-muted">{outlier.multiplier}× median</span>
                          {outlier.isBreakout && <span className="rounded border border-port-warning/50 bg-port-warning/15 px-1.5 py-0.5 text-port-warning">Breakout</span>}
                        </div>
                        {outlier.sourceUrl && (
                          <a className="text-port-accent hover:underline" href={outlier.sourceUrl} target="_blank" rel="noreferrer">Open on X</a>
                        )}
                      </div>
                      <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap wrap-anywhere text-port-text-muted">{outlier.body || '(no text captured)'}</p>
                      {outlier.draft && <XDraftTagBadges pillar={outlier.draft.pillar} format={outlier.draft.format} hookType={outlier.draft.hookType} className="mt-1.5" />}
                    </article>
                  ))}
                </div>
              )}
            </div>

            {(activeBatch.byPillar.length > 0 || activeBatch.byFormat.length > 0 || activeBatch.byHookType.length > 0) ? (
              <div className="grid gap-3 md:grid-cols-2">
                <TagBreakdownTable title="By pillar" rows={activeBatch.byPillar} />
                <TagBreakdownTable title="By format" rows={activeBatch.byFormat} />
                <TagBreakdownTable title="By hook type" rows={activeBatch.byHookType} />
              </div>
            ) : (
              <p className="text-xs text-port-text-muted">Tag drafts with pillar, format, or hook type and link published posts to see breakdowns here.</p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
