import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Minus, RefreshCw, TrendingDown, TrendingUp } from '../icons';
import useMounted from '../../hooks/useMounted.js';
import { getPortosMetrics } from '../../services/apiSystem.js';
import { formatCount, formatPercent, timeAgo } from '../../lib/formatters';
import ListLoadError from '../ui/ListLoadError';
import PortosMetricsOutputs from './PortosMetricsOutputs';
import StitchReportingCard from './StitchReportingCard';
import PostFunnel from '../meatspace/post/PostFunnel';
import { WORKSPACES } from '../../../../server/lib/ui/copyGlossary.js';
import {
  formatBenchmarkMetadata,
  formatDomainLabel,
  formatDrillLabel,
  formatPartialNotice,
  formatUnavailableNotice,
} from './portosMetricsFormatters';

const pct = (value) => formatPercent(value, { decimals: 0 });
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const formatReviewSampleHint = (sample) => {
  if (!sample || !isFiniteNumber(sample.reviewsTaken)) return undefined;
  if (isFiniteNumber(sample.reviewsPassed)) {
    return `${formatCount(sample.reviewsPassed)}/${formatCount(sample.reviewsTaken)} passed`;
  }
  return `${formatCount(sample.reviewsTaken)} rev`;
};

function Stat({ label, value, hint }) {
  return (
    <div className="rounded-lg border border-port-border bg-port-card px-3 py-2 min-w-0">
      <div className="text-xs text-port-text-muted">{label}</div>
      <div className="text-xl font-semibold text-port-text">{value}</div>
      {hint && <div className="text-xs text-port-text-muted truncate">{hint}</div>}
    </div>
  );
}

function Section({ title, children }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-port-text">{title}</h3>
      {children}
    </section>
  );
}

function Change({ value }) {
  if (value == null) return <span className="text-port-text-muted">—</span>;
  if (value > 0) return <span className="inline-flex items-center gap-1 text-port-success"><TrendingUp size={14} aria-hidden="true" />+{value}</span>;
  if (value < 0) return <span className="inline-flex items-center gap-1 text-port-error"><TrendingDown size={14} aria-hidden="true" />{value}</span>;
  return <span className="inline-flex items-center gap-1 text-port-text-muted"><Minus size={14} aria-hidden="true" />0</span>;
}

// One cell per local day: filled when POST was used, so missed days read at a glance.
function DailyStrip({ daily }) {
  if (!daily?.length) return null;
  return (
    <div className="flex gap-0.5" role="img" aria-label={`${WORKSPACES.brainTraining.label} used on ${daily.filter((day) => day.postActive).length} of the last ${daily.length} days`}>
      {daily.map((day) => (
        <div
          key={day.date}
          className={`h-6 flex-1 rounded-sm ${day.postActive ? 'bg-port-success/80' : 'bg-port-border'}`}
          title={`${day.date}: ${day.postActive ? `used${day.postScore != null ? `, score ${day.postScore}` : ''}` : 'not used'}`}
        />
      ))}
    </div>
  );
}

const MORSE_DRILL_SET = new Set(['morse-copy', 'morse-head-copy', 'morse-send']);

const formatLadderLevel = (ladder) => {
  if (!ladder) return '—';
  if (ladder.status === 'disabled') return 'Disabled';
  if (ladder.status === 'unavailable') return 'Unavailable';
  if (ladder.maxLevel != null) {
    return ladder.level != null ? `Koch ${ladder.level}/${ladder.maxLevel}` : '—';
  }
  if (ladder.level == null && ladder.floorLevel == null) return '—';
  const current = ladder.level != null ? `L${ladder.level}` : '—';
  const details = [
    ladder.floorLevel != null ? `floor L${ladder.floorLevel}` : null,
    ladder.recovering ? 'recovering' : null,
  ].filter(Boolean);
  return details.length > 0 ? `${current} (${details.join(' · ')})` : current;
};

const formatLadderHint = (ladder) => {
  if (ladder.status === 'disabled') return `Off in ${WORKSPACES.brainTraining.label} config`;
  if (ladder.status === 'unavailable') {
    if (ladder.reason === 'morse-progress-read-failed') return 'Morse progress unavailable';
    if (ladder.reason === 'ladder-progress-unavailable') return 'Ladder progress unavailable';
    return 'Config unavailable';
  }
  if (ladder.maxLevel != null) {
    return ladder.levelSet === false ? 'Default Koch start' : 'Koch ladder';
  }
  const parts = [
    ladder.floorLevel != null ? `Floor L${ladder.floorLevel}` : null,
    ladder.recovering ? 'Recovering' : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'No samples yet';
};

const drillLadderLookup = (difficulty, drill) => {
  if (!difficulty) return null;
  if (drill === 'multiplication') return difficulty.multiplication ?? null;
  if (drill === 'powers') return difficulty.powers ?? null;
  if (drill === 'applied-numeracy') return difficulty.appliedNumeracy ?? null;
  if (MORSE_DRILL_SET.has(drill)) return difficulty.morse ?? null;
  return difficulty.mathLadders?.[drill] ?? difficulty.cognitive?.[drill] ?? null;
};

function DrillDifficulty({ drills, difficulty }) {
  const drillList = Array.isArray(drills) ? drills : [];
  const ladderRows = [];
  if (difficulty) {
    if (difficulty.multiplication) ladderRows.push(['multiplication', difficulty.multiplication]);
    if (difficulty.powers) ladderRows.push(['powers', difficulty.powers]);
    if (difficulty.appliedNumeracy) ladderRows.push(['applied-numeracy', difficulty.appliedNumeracy]);
    for (const [type, ladder] of Object.entries(difficulty.mathLadders || {})) {
      if (ladder) ladderRows.push([type, ladder]);
    }
    for (const [type, ladder] of Object.entries(difficulty.cognitive || {})) {
      if (ladder) ladderRows.push([type, ladder]);
    }
    if (difficulty.morse) ladderRows.push(['morse', difficulty.morse]);
  }
  if (!drillList.length && !ladderRows.length) return null;
  return (
    <div className="space-y-4">
      {drillList.length > 0 && (
        <Section title="Score by drill (last 14 days vs 14 before)">
          <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
            {drillList.map((entry) => {
              const ladder = drillLadderLookup(difficulty, entry.drill);
              return (
                <li key={entry.drill} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <span className="min-w-0 truncate text-port-text">{formatDrillLabel(entry.drill)}</span>
                  <span className="flex items-center gap-3 shrink-0">
                    {ladder && (
                      <span className="text-xs text-port-text-muted">{formatLadderLevel(ladder)}</span>
                    )}
                    <span className="text-port-text font-medium">{entry.recentScore ?? '—'}</span>
                    <Change value={entry.change} />
                  </span>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {ladderRows.length > 0 && (
        <Section title="Difficulty ladders">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {ladderRows.map(([name, ladder]) => (
              <Stat
                key={name}
                label={formatDrillLabel(name)}
                value={
                  ladder.status === 'disabled'
                    ? 'Disabled'
                    : ladder.status === 'unavailable'
                      ? '—'
                      : ladder.level != null
                        ? (ladder.maxLevel != null ? `Koch ${ladder.level}/${ladder.maxLevel}` : `L${ladder.level}`)
                        : '—'
                }
                hint={formatLadderHint(ladder)}
              />
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}

function RecallHorizons({ recallHorizons }) {
  if (!recallHorizons) return null;
  const { skills, learn, memory } = recallHorizons;
  const skillsReadable = skills?.status === 'ok' || skills?.status === 'partial';
  const learnReadable = learn?.status === 'ok' || learn?.status === 'partial';
  const memoryReadable = memory?.status === 'ok' || memory?.status === 'partial';
  const learnStateParts = learnReadable
    ? [
      isFiniteNumber(learn.totalCards) ? `Total ${formatCount(learn.totalCards)}` : null,
      isFiniteNumber(learn.dueCount) ? `Due now ${formatCount(learn.dueCount)}` : null,
      isFiniteNumber(learn.states?.new) ? `New ${formatCount(learn.states.new)}` : null,
      isFiniteNumber(learn.states?.due) ? `Review due ${formatCount(learn.states.due)}` : null,
      isFiniteNumber(learn.states?.scheduled) ? `Scheduled ${formatCount(learn.states.scheduled)}` : null,
      isFiniteNumber(learn.states?.learned) ? `Learned ${formatCount(learn.states.learned)}` : null,
    ].filter(Boolean)
    : [];
  const hasUnattributedSkillReviews = isFiniteNumber(skills?.unattributed?.reviewsTaken) && skills.unattributed.reviewsTaken > 0;
  return (
    <Section title="Recall horizons">
      <div className="space-y-3">
        {skills?.status === 'disabled' ? (
          <p className="text-sm text-port-text-muted">Skill recall horizons: Disabled in {WORKSPACES.brainTraining.label} config.</p>
        ) : skills?.status === 'unavailable' ? (
          <p className="text-sm text-port-warning" role="status">
            {formatUnavailableNotice({
              subject: 'Skill review schedule',
              reason: skills.reason,
              reassurance: 'This is not zero retention.',
            })}
          </p>
        ) : skillsReadable ? (
          <div className="space-y-2">
            {skills.status === 'partial' && (
              <p className="text-sm text-port-warning" role="status">
                {formatPartialNotice({
                  subject: 'Skill recall horizons',
                  section: skills,
                  defaultReason: 'truncated-review-history',
                  verb: 'are',
                })}
              </p>
            )}
            <div className="flex flex-wrap gap-3 text-xs text-port-text-muted">
              <span>Skills:</span>
              <span>Fresh {formatCount(skills.states?.fresh, { fallback: '0' })}</span>
              <span>Due {formatCount(skills.states?.due, { fallback: '0' })}</span>
              <span>Needs refresh {formatCount(skills.states?.['needs-refresh'], { fallback: '0' })}</span>
              <span>Permanent {formatCount(skills.states?.permanent, { fallback: '0' })}</span>
              {hasUnattributedSkillReviews && (
                <span>
                  Unattributed{' '}
                  {isFiniteNumber(skills.unattributed.reviewsPassed)
                    ? `${formatCount(skills.unattributed.reviewsPassed)}/${formatCount(skills.unattributed.reviewsTaken)}`
                    : formatCount(skills.unattributed.reviewsTaken)}
                </span>
              )}
            </div>
            <div className={skills.refresh ? 'grid grid-cols-2 sm:grid-cols-4 gap-2' : 'grid grid-cols-3 gap-2'}>
              {(skills.stages || []).map((stage) => (
                <Stat
                  key={`skill-${stage.intervalDays}`}
                  label={`Skill ${stage.intervalDays}d`}
                  value={pct(stage.retentionPct)}
                  hint={`${formatCount(stage.tracked, { fallback: '0' })} tracked · ${formatCount(stage.reviewsTaken, { fallback: '0' })} rev`}
                />
              ))}
              {skills.refresh && (
                <Stat
                  label="Skill refresh (3d)"
                  value={pct(skills.refresh.retentionPct)}
                  hint={formatReviewSampleHint(skills.refresh)}
                />
              )}
            </div>
          </div>
        ) : null}

        {learn?.status === 'disabled' ? (
          <p className="text-sm text-port-text-muted">Learn recall horizons: Disabled in {WORKSPACES.brainTraining.label} config.</p>
        ) : learn?.status === 'unavailable' ? (
          <p className="text-sm text-port-warning" role="status">
            {formatUnavailableNotice({
              subject: 'Learn recall horizons',
              reason: learn.reason,
              reassurance: 'This is not zero progress.',
            })}
          </p>
        ) : learnReadable ? (
          <div className="space-y-2">
            {learn.status === 'partial' && (
              <p className="text-sm text-port-warning" role="status">
                {formatPartialNotice({
                  subject: 'Learn recall horizons',
                  section: learn,
                  defaultReason: 'historical-state-partial',
                  verb: 'are',
                })}
              </p>
            )}
            {learnStateParts.length > 0 && (
              <div className="flex flex-wrap gap-3 text-xs text-port-text-muted">
                <span>Learn:</span>
                {learnStateParts.map((part) => (
                  <span key={part}>{part}</span>
                ))}
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {(learn.intervals || []).map((bucket) => (
                <Stat
                  key={`learn-${bucket.intervalDays}`}
                  label={`Learn ${bucket.intervalDays}d`}
                  value={pct(bucket.recallPct)}
                  hint={`${formatCount(bucket.reviews, { fallback: '0' })} rev · ${formatCount(bucket.cards, { fallback: '0' })} cards`}
                />
              ))}
            </div>
          </div>
        ) : null}

        {memory?.status === 'disabled' ? (
          <p className="text-sm text-port-text-muted">Memory recall checks: Disabled in {WORKSPACES.brainTraining.label} config.</p>
        ) : memory?.status === 'unavailable' ? (
          <p className="text-sm text-port-warning" role="status">
            {formatUnavailableNotice({
              subject: 'Memory recall checks',
              reason: memory.reason,
              reassurance: 'This is not zero retention.',
            })}
          </p>
        ) : memoryReadable ? (
          <div className="space-y-2">
            {memory.status === 'partial' && (
              <p className="text-sm text-port-warning" role="status">
                {formatPartialNotice({
                  subject: 'Memory recall checks',
                  section: memory,
                  defaultReason: 'truncated-recall-history',
                  verb: 'are',
                })}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              {(memory.horizons || []).map((horizon) => (
                <Stat
                  key={`memory-${horizon.windowDays}`}
                  label={`Memory recall (${horizon.windowDays}d)`}
                  value={pct(horizon.recallPct)}
                  hint={`${formatCount(horizon.reviews, { fallback: '0' })} checks`}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </Section>
  );
}

function BenchmarkTrend({ benchmark }) {
  if (!benchmark) return null;
  if (benchmark.status === 'disabled') {
    return (
      <Section title="Benchmark trend">
        <p className="text-sm text-port-text-muted">Disabled in {WORKSPACES.brainTraining.label} config.</p>
      </Section>
    );
  }
  if (benchmark.status === 'unavailable') {
    return (
      <Section title="Benchmark trend">
        <p className="text-sm text-port-warning" role="status">
          {formatUnavailableNotice({
            subject: 'Benchmark trend',
            reason: benchmark.reason || 'benchmark-series-unavailable',
            reassurance: 'This is not zero progress.',
          })}
        </p>
      </Section>
    );
  }
  const protocolMeta = formatBenchmarkMetadata(benchmark);
  const domainEntries = benchmark.sessions > 0 && benchmark.byDomain && typeof benchmark.byDomain === 'object'
    ? Object.entries(benchmark.byDomain)
    : [];
  return (
    <Section title="Benchmark trend">
      {protocolMeta && <p className="text-xs text-port-text-muted">{protocolMeta}</p>}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Stat label="Benchmark sessions" value={formatCount(benchmark.sessions, { fallback: '0' })} />
        <Stat label="Latest benchmark" value={benchmark.latestScore ?? '—'} />
        <Stat label="Delta from first" value={<Change value={benchmark.deltaFromFirst} />} />
        <Stat label="Excluded (legacy)" value={formatCount(benchmark.excludedCount, { fallback: '0' })} />
      </div>
      {domainEntries.length > 0 && (
        <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
          {domainEntries.map(([domain, stats]) => (
            <li key={domain} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 truncate text-port-text">{formatDomainLabel(domain)}</span>
              <span className="flex items-center gap-3 shrink-0">
                <span className="text-xs text-port-text-muted">
                  {formatCount(stats?.sessions, { fallback: '0' })} {stats?.sessions === 1 ? 'session' : 'sessions'}
                </span>
                <span className="text-port-text font-medium">{stats?.latestScore ?? '—'}</span>
                <Change value={stats?.deltaFromFirst} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

const untrainedDeltaHint = (transfer) => {
  switch (transfer.untrainedDeltaState) {
    case 'measured':
      return transfer.untrainedBenchmarkDomainsCount != null
        ? `${formatCount(transfer.untrainedBenchmarkDomainsCount)} untrained benchmark ${transfer.untrainedBenchmarkDomainsCount === 1 ? 'domain' : 'domains'}`
        : 'Measured across untrained domains';
    case 'all-benchmark-domains-trained':
      return 'Both benchmark domains trained';
    case 'exposure-unknown':
      return 'Training exposure unknown';
    case 'insufficient-benchmark-days':
      return 'Need 2+ benchmark days';
    default:
      return undefined;
  }
};

function CrossDomainTransfer({ transfer }) {
  if (!transfer) return null;
  if (transfer.status === 'disabled') {
    return (
      <Section title="Cross-domain transfer">
        <p className="text-sm text-port-text-muted">Disabled in {WORKSPACES.brainTraining.label} config.</p>
      </Section>
    );
  }
  if (transfer.status === 'unavailable') {
    return (
      <Section title="Cross-domain transfer">
        <p className="text-sm text-port-warning" role="status">
          {formatUnavailableNotice({
            subject: 'Cross-domain transfer',
            reason: transfer.reason || 'benchmark-series-unavailable',
            reassurance: 'This is not zero progress.',
          })}
        </p>
      </Section>
    );
  }
  const trainedDomainsHint = transfer.trainedDomainsCount != null
    ? 'Between baseline and retest'
    : transfer.untrainedDeltaState === 'insufficient-benchmark-days'
      ? 'Need 2+ benchmark days'
      : transfer.untrainedDeltaState === 'exposure-unknown'
        ? 'Training exposure unknown'
        : undefined;
  const bothImprovedValue = transfer.bothBenchmarkDomainsImproved === true
    ? 'Yes'
    : transfer.bothBenchmarkDomainsImproved === false
      ? 'No'
      : '—';
  const bothImprovedHint = transfer.bothBenchmarkDomainsImproved == null
    ? 'Need 2+ benchmark days'
    : undefined;
  return (
    <Section title="Cross-domain transfer">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <Stat
          label="Trained domains"
          value={formatCount(transfer.trainedDomainsCount)}
          hint={trainedDomainsHint}
        />
        <Stat
          label="Both benchmark domains improved"
          value={bothImprovedValue}
          hint={bothImprovedHint}
        />
        <Stat
          label="Untrained domain delta"
          value={<Change value={transfer.untrainedDomainBenchmarkDelta} />}
          hint={untrainedDeltaHint(transfer)}
        />
      </div>
    </Section>
  );
}

function PostMetrics({ post, daily, dailyStatus }) {
  if (post.status === 'disabled') {
    return <p className="text-sm text-port-text-muted">{WORKSPACES.brainTraining.label} is turned off on this install, so it is not measured.</p>;
  }
  if (post.status !== 'ok') {
    return (
      <p className="text-sm text-port-warning" role="status">
        {formatUnavailableNotice({
          subject: `${WORKSPACES.brainTraining.label} history`,
          reason: post.reason,
          reassurance: 'This is not zero activity.',
        })}
      </p>
    );
  }
  const learning = post.learning;
  const memoryDisabled = learning?.memory?.status === 'disabled';
  const memoryUnavailable = learning?.memory?.status === 'unavailable';
  const skillRetentionDisabled = learning?.skillRetention?.status === 'disabled';
  const skillRetentionUnavailable = learning?.skillRetention?.status === 'unavailable';
  const skillRetentionPartial = learning?.skillRetention?.status === 'partial';
  const configUnavailable = learning?.configStatus?.status === 'unavailable';
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className={`text-sm ${post.completedToday ? 'text-port-success' : 'text-port-warning'}`}>
          {post.completedToday ? `${WORKSPACES.brainTraining.label} done today` : `${WORKSPACES.brainTraining.label} not done today`}
        </span>
        {!post.completedToday && <Link to="/post/launcher" className="text-sm text-port-accent hover:underline">Start {WORKSPACES.brainTraining.label}</Link>}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Stat label="Adherence (30 days)" value={pct(post.adherenceLast30Percent)} hint={`${formatCount(post.activeDaysLast30)} active days`} />
        <Stat label="Last 7 days" value={`${formatCount(post.activeDaysLast7)}/7`} />
        <Stat label="Streak" value={formatCount(post.currentStreak)} hint={`Best ${formatCount(post.longestStreak)}`} />
        <Stat label="Minutes (30 days)" value={learning?.status === 'ok' ? formatCount(learning.minutesLast30) : '—'} />
      </div>
      {dailyStatus?.status === 'unavailable' ? (
        <p className="text-sm text-port-warning" role="status">
          {formatUnavailableNotice({
            subject: 'Daily activity strip',
            reason: dailyStatus.reason || 'unknown',
            reassurance: 'This is not zero activity.',
          })}
        </p>
      ) : (
        <DailyStrip daily={daily} />
      )}
      <PostFunnel funnel={post.funnel} />
      {learning?.status === 'ok' ? (
        <>
          {configUnavailable && (
            <p className="text-sm text-port-warning" role="status">
              {formatUnavailableNotice({
                subject: `${WORKSPACES.brainTraining.label} config`,
                reason: learning.configStatus.reason || 'post-config-read-failed',
                reassurance: 'Enabled/disabled drill states are unknown.',
              })}
            </p>
          )}
          {learning.domains.length > 0 && (
            <Section title="Score by domain (last 14 days vs 14 before)">
              <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
                {learning.domains.map((domain) => (
                  <li key={domain.domain} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                    <span className="min-w-0 truncate text-port-text">{formatDomainLabel(domain.domain)}</span>
                    <span className="flex items-center gap-3 shrink-0">
                      <span className="text-port-text">{domain.recentScore ?? '—'}</span>
                      <Change value={domain.change} />
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          <DrillDifficulty drills={learning.drills} difficulty={learning.difficulty} />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Stat
              label="Memory items"
              value={memoryDisabled ? 'Disabled' : memoryUnavailable ? '—' : formatCount(learning.memory?.items, { fallback: '0' })}
              hint={memoryDisabled ? `Off in ${WORKSPACES.brainTraining.label} config` : memoryUnavailable ? 'Unavailable' : `${formatCount(learning.memory?.due, { fallback: '0' })} due`}
            />
            <Stat
              label="Memory mastery"
              value={memoryDisabled ? 'Disabled' : memoryUnavailable ? '—' : pct(learning.memory?.averageMasteryPct)}
              hint={memoryDisabled ? `Off in ${WORKSPACES.brainTraining.label} config` : memoryUnavailable ? 'Unavailable' : undefined}
            />
            <Stat
              label="Skill retention"
              value={skillRetentionDisabled ? 'Disabled' : skillRetentionUnavailable ? '—' : pct(learning.skillRetention?.retentionPct ?? learning.skillRetentionPct)}
              hint={skillRetentionDisabled ? `Off in ${WORKSPACES.brainTraining.label} config` : skillRetentionUnavailable ? 'Unavailable' : formatReviewSampleHint(learning.skillRetention)}
            />
            <Stat
              label="Delayed recall (30 days)"
              value={memoryDisabled ? 'Disabled' : memoryUnavailable ? '—' : pct(learning.memory?.delayedRecallPct)}
              hint={memoryDisabled ? `Off in ${WORKSPACES.brainTraining.label} config` : memoryUnavailable ? 'Unavailable' : 'First try on due items'}
            />
          </div>
          {memoryUnavailable && (
            <p className="text-sm text-port-warning" role="status">Memory items could not be read. This is not zero progress.</p>
          )}
          {skillRetentionUnavailable && (
            <p className="text-sm text-port-warning" role="status">Skill retention could not be read. This is not zero progress.</p>
          )}
          {skillRetentionPartial && (
            <p className="text-sm text-port-warning" role="status">
              {formatPartialNotice({
                subject: 'Skill retention',
                section: learning.skillRetention,
                defaultReason: 'truncated-review-history',
              })}
            </p>
          )}
          <RecallHorizons recallHorizons={learning.recallHorizons} />
          <BenchmarkTrend benchmark={learning.benchmark} />
          <CrossDomainTransfer transfer={learning.transfer} />
          <NewMaterial learn={learning.newMaterial} />
        </>
      ) : (
        <p className="text-sm text-port-warning" role="status">Learning progress could not be read. This is not zero progress.</p>
      )}
    </div>
  );
}

function NewMaterial({ learn }) {
  if (learn?.status === 'disabled') {
    return (
      <Section title="New material">
        <p className="text-sm text-port-text-muted">Disabled in {WORKSPACES.brainTraining.label} config.</p>
      </Section>
    );
  }
  if (learn?.status === 'unavailable') {
    return <p className="text-sm text-port-warning" role="status">Learn cards could not be read. This is not zero progress.</p>;
  }
  if (!learn) return null;
  const inventoryParts = [
    isFiniteNumber(learn.deckCount) ? `Decks ${formatCount(learn.deckCount)}` : null,
    isFiniteNumber(learn.totalCards) ? `Total ${formatCount(learn.totalCards)}` : null,
    isFiniteNumber(learn.newCards) ? `New ${formatCount(learn.newCards)}` : null,
    isFiniteNumber(learn.dueCards) ? `Due ${formatCount(learn.dueCards)}` : null,
    isFiniteNumber(learn.learnedCards) ? `Learned ${formatCount(learn.learnedCards)}` : null,
  ].filter(Boolean);
  const backlogHintParts = [
    isFiniteNumber(learn.newCards) ? `${formatCount(learn.newCards)} new` : null,
    isFiniteNumber(learn.dueCards) ? `${formatCount(learn.dueCards)} due` : null,
  ].filter(Boolean);
  return (
    <Section title={`New material (last ${learn.windowDays} days)`}>
      {inventoryParts.length > 0 && (
        <div className="flex flex-wrap gap-3 text-xs text-port-text-muted">
          <span>Inventory:</span>
          {inventoryParts.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Stat label="Cards added" value={formatCount(learn.cardsAdded)} />
        <Stat label="Recalled on first try" value={pct(learn.recallPct)} hint={`${formatCount(learn.reviews)} reviews`} />
        <Stat label="Retained at 7 days" value={formatCount(learn.cardsRetainedAt7Days)} hint={`${formatCount(learn.cardsCheckedAt7Days)} checked`} />
        <Stat
          label="Total cards"
          value={formatCount(learn.totalCards)}
          hint={backlogHintParts.length > 0 ? backlogHintParts.join(' · ') : undefined}
        />
      </div>
    </Section>
  );
}

function CreativeMetrics({ creative }) {
  if (creative?.status !== 'ok') {
    return <p className="text-sm text-port-warning">Creative commissions could not be read. This is not zero activity.</p>;
  }
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
      <Stat label="Feedback coverage (30 days)" value={pct(creative.feedbackCoverageLast30Percent)} />
      <Stat label="Unreviewed renders" value={formatCount(creative.unreviewedRenders, { fallback: '0' })} hint={creative.oldestUnreviewedAgeDays != null ? `Oldest ${creative.oldestUnreviewedAgeDays} days` : undefined} />
      <Stat label="Completed renders (30 days)" value={formatCount(creative.completedRendersLast30, { fallback: '0' })} />
    </div>
  );
}

export default function PortosMetricsTab() {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const mountedRef = useMounted();
  const requestIdRef = useRef(0);

  const load = useCallback(() => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setError(null);
    getPortosMetrics({ silent: true })
      .then((data) => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        setReport(data);
      })
      .catch((err) => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        setError(err);
      })
      .finally(() => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        setLoading(false);
      });
  }, [mountedRef]);

  useEffect(() => { load(); }, [load]);

  if (!report && error) return <ListLoadError what="PortOS metrics" error={error} onRetry={load} retrying={loading} />;
  if (!report) return <p className="text-sm text-port-text-muted">Loading metrics…</p>;

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-port-text-muted">
          Counts and scores only. The Persistent Mind and agents read this same report.
        </p>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="port-btn port-btn-secondary text-xs shrink-0"
          title={`Updated ${timeAgo(report.generatedAt)}`}
        >
          <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>
      {error && (
        <ListLoadError
          what="PortOS metrics"
          verb="refresh"
          error={error}
          onRetry={load}
          retrying={loading}
        />
      )}
      <Section title={`${WORKSPACES.brainTraining.label} (daily brain exercise)`}>
        <PostMetrics post={report.post} daily={report.daily} dailyStatus={report.dailyStatus} />
      </Section>
      <Section title="Creative feedback">
        <CreativeMetrics creative={report.creativeCommissions} />
      </Section>
      {report.outputs && (
        <Section title="Outputs (your verdicts)">
          <PortosMetricsOutputs outputs={report.outputs} />
        </Section>
      )}
      <Section title="External reporting">
        <StitchReportingCard />
      </Section>
    </div>
  );
}
