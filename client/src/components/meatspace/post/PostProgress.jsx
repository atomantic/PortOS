import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ArrowLeft, Flame, Trophy, Clock, Gauge, TrendingUp, History, Target } from '../../icons';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid
} from '../../ui/charts';
import { useNavigate } from '../../../lib/router/index.js';
import { getPostProgress } from '../../../services/apiMeatspace.js';
import useChartColors from '../../../hooks/useChartColors.js';
import { formatDurationMin } from '../../../lib/formatters';
import { DRILL_LABELS, DRILL_TO_DOMAIN, domainLabel } from './constants';
import { describeRecovery } from './postRecovery';
import { streakGlyph } from '../../../lib/streakGlyph.js';
import ListLoadError from '../../ui/ListLoadError';
import StatCard from '../../ui/StatCard';
import PostHistory from './PostHistory';
import TabPills, { TabPanel } from '../../ui/TabPills';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';

const RANGES = [
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: 'All', days: 0 }
];

// Same domain palette PostHistory uses so the two views read as one system.
const DOMAIN_HEX = {
  math: '#60a5fa',
  memory: '#4ade80',
  wordplay: '#c084fc',
  verbal: '#fbbf24',
  imagination: '#22d3ee',
  cognitive: '#fb7185'
};
const domainHex = (key) => DOMAIN_HEX[key] || '#a3a3a3';

const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

// Build per-DOMAIN per-day series client-side from the server's per-DRILL
// series (keyed by drill type), mapping each type to its domain via
// DRILL_TO_DOMAIN — the same type→domain resolution PostHistory uses, which is
// finer-grained than the server's coarse module buckets.
function buildDomainSeries(byDrill) {
  const domains = {}; // domainKey -> Map(date -> {scores, accs, resp})
  for (const [type, points] of Object.entries(byDrill || {})) {
    const domain = DRILL_TO_DOMAIN[type] || 'other';
    const dmap = domains[domain] || (domains[domain] = new Map());
    for (const p of points || []) {
      const b = dmap.get(p.date) || { scores: [], accs: [], resp: [] };
      if (typeof p.score === 'number') b.scores.push(p.score);
      if (p.accuracy != null) b.accs.push(p.accuracy);
      if (p.avgResponseMs != null) b.resp.push(p.avgResponseMs);
      dmap.set(p.date, b);
    }
  }
  const out = {};
  for (const [domain, dmap] of Object.entries(domains)) {
    out[domain] = Array.from(dmap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, b]) => ({
        date,
        score: b.scores.length ? Math.round(mean(b.scores)) : null,
        accuracy: b.accs.length ? mean(b.accs) : null,
        avgResponseMs: b.resp.length ? Math.round(mean(b.resp)) : null,
      }));
  }
  return out;
}

// Routed progress sub-pages (`/post/progress/:subtab`). Exported so the
// nav-manifest contract test (server/lib/navManifest.test.js) can assert each one
// is reachable from ⌘K and voice, mirroring MEMORY_SUBROUTES in PostTab.jsx.
export const PROGRESS_SUBROUTES = [
  { id: 'sessions', label: 'Sessions' },
];

const PROGRESS_TABS = [
  { id: 'trends', label: 'Trends', icon: TrendingUp },
  { id: 'sessions', label: 'Sessions', icon: History },
];

export default function PostProgress({ subtab, onBack }) {
  const navigate = useNavigate();
  const goToProgress = (id) => navigate(id === 'sessions' ? '/post/progress/sessions' : '/post/progress');
  const chartColors = useChartColors();
  const [progress, setProgress] = useState(null);
  const [range, setRange] = useState(90);
  const [domain, setDomain] = useState('all');
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // Guard against out-of-order responses: switching All (a full-history scan)
  // → 7d can let the slower All response land last and overwrite the 7d data
  // while the 7d range stays selected. Only the newest request may set state.
  const reqRef = useRef(0);

  const loadData = useCallback(async () => {
    // The Sessions sub-view renders PostHistory (its own fetch) — no need to
    // pull the progress payload for it.
    if (subtab === 'sessions') return;
    const reqId = ++reqRef.current;
    const p = await getPostProgress(range, { silent: true })
      .catch((err) => { console.warn(`⚠️ Failed to load ${WORKSPACES.brainTraining.label} progress: ` + err.message); return null; });
    if (reqId !== reqRef.current) return; // a newer request superseded this one
    setProgress(p);
    setLoadFailed(p == null);
    setLoaded(true);
  }, [range, subtab]);

  useEffect(() => { loadData(); }, [loadData]);

  const domainSeries = useMemo(
    () => buildDomainSeries(progress?.series?.byDrill),
    [progress]
  );
  const domainKeys = useMemo(() => Object.keys(domainSeries).sort(), [domainSeries]);

  // The active series drives all three trend charts: overall per-day buckets, or
  // one domain's per-day series when a domain is selected.
  const activeSeries = useMemo(() => {
    if (domain !== 'all' && domainSeries[domain]) return domainSeries[domain];
    return progress?.series?.byDay || [];
  }, [domain, domainSeries, progress]);

  const scoreData = useMemo(
    () => activeSeries.filter(p => p.score != null).map(p => ({ date: p.date, score: p.score })),
    [activeSeries]
  );
  const accuracyData = useMemo(
    () => activeSeries.filter(p => p.accuracy != null).map(p => ({ date: p.date, accuracy: Math.round(p.accuracy * 100) })),
    [activeSeries]
  );
  const speedData = useMemo(
    () => activeSeries.filter(p => p.avgResponseMs != null).map(p => ({ date: p.date, seconds: +(p.avgResponseMs / 1000).toFixed(2) })),
    [activeSeries]
  );
  const minutesData = useMemo(
    () => (progress?.series?.byDay || []).map(p => ({ date: p.date, minutes: p.minutes })),
    [progress]
  );
  // Protocol-scoped benchmark trend (issue #4442) — only sessions run under
  // the CURRENT fixed protocol/scorer version, separate from the blended
  // "Score Trend" above which includes every scored session. `excludedCount`
  // is surfaced explicitly rather than silently omitted.
  const benchmark = progress?.series?.benchmark || null;
  // `sessions` carries through so a same-day-average point can be labeled
  // honestly — getPostProgress buckets by day, so a day with 2+ compatible
  // runs reports their MEAN, not either individual run's actual score
  // (issue #4442 codex review).
  const benchmarkScoreData = useMemo(
    () => (benchmark?.byDay || []).filter(p => p.score != null).map(p => ({ date: p.date, score: p.score, sessions: p.sessions })),
    [benchmark]
  );

  // Sub-view: the full session-list table (reuses PostHistory), deep-linked at
  // /post/progress/sessions.
  if (subtab === 'sessions') {
    return (
      <div className="space-y-4">
        <ProgressTabs subtab="sessions" onChange={goToProgress} />
        <TabPanel prefix="post-progress-panel" tabId="sessions" className="contents"><PostHistory onBack={onBack} /></TabPanel>
      </div>
    );
  }

  const streak = progress?.streak || { current: 0, longest: 0 };
  const totals = progress?.totals || { minutesTrained: 0, sessions: 0, practiceEntries: 0 };
  const mastery = progress?.mastery || {
    multiplication: null,
    powers: null,
    appliedNumeracy: null,
    mathLadders: {},
    cognitive: {},
    memoryItems: [],
    reviews: undefined,
  };
  const mathLadderMastery = [
    mastery.multiplication && {
      ...mastery.multiplication,
      type: mastery.multiplication.type || 'multiplication',
      label: mastery.multiplication.label || mastery.multiplication.description || '',
      sampleUnit: mastery.multiplication.sampleUnit || 'questions',
    },
    mastery.powers && {
      ...mastery.powers,
      type: mastery.powers.type || 'powers',
      label: mastery.powers.label || mastery.powers.description || '',
      sampleUnit: mastery.powers.sampleUnit || 'questions',
    },
    ...Object.entries(mastery.mathLadders || {})
      .filter(([, info]) => Boolean(info))
      .map(([type, info]) => ({
        ...info,
        type: info.type || type,
        sampleUnit: info.sampleUnit || 'runs',
      })),
    mastery.appliedNumeracy && {
      ...mastery.appliedNumeracy,
      type: mastery.appliedNumeracy.type || 'applied-numeracy',
      label: mastery.appliedNumeracy.label || (mastery.appliedNumeracy.difficulty != null ? `Level ${mastery.appliedNumeracy.difficulty}` : ''),
      sampleUnit: mastery.appliedNumeracy.sampleUnit || 'runs',
    },
  ].filter(Boolean);
  const cognitiveMastery = Object.values(mastery.cognitive || {}).filter(Boolean);
  const memoryUnavailable = progress?.mastery?.memoryItems === null;
  const memoryItems = Array.isArray(mastery.memoryItems) ? mastery.memoryItems : [];
  const memoryStoredCount = typeof mastery.memoryStoredCount === 'number' && Number.isFinite(mastery.memoryStoredCount)
    ? mastery.memoryStoredCount
    : 0;
  const memoryAllDisabled = !memoryUnavailable && memoryItems.length === 0 && memoryStoredCount > 0;
  const dueTotal = memoryItems.reduce((n, m) => n + (m.dueCount || 0), 0);
  const reviewsUnavailable = progress?.mastery?.reviews === null;
  const reviews = mastery.reviews || null;
  const hasAny = totals.sessions > 0 || totals.practiceEntries > 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <button onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors" aria-label="Back">
            <ArrowLeft size={20} />
          </button>
          <h2 className="text-xl font-bold text-white">Progress</h2>
        </div>
        <div className="flex gap-1">
          {RANGES.map(r => (
            <button
              key={r.label}
              onClick={() => setRange(r.days)}
              className={`px-3 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-xs rounded-lg transition-colors ${
                range === r.days ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      <ProgressTabs subtab={undefined} onChange={goToProgress} />

      <TabPanel prefix="post-progress-panel" tabId="trends" className="contents">
      {loadFailed && (
        <ListLoadError what={`${WORKSPACES.brainTraining.label} progress`} onRetry={loadData} />
      )}

      {loaded && !loadFailed && !hasAny && (
        <div className="bg-port-card border border-port-border rounded-lg text-center text-gray-500 py-12 text-sm">
          No training activity yet. Complete a {WORKSPACES.brainTraining.label} test session or a practice drill to start tracking your progress.
        </div>
      )}

      {hasAny && (
        <>
          {/* Stat cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-3 sm:gap-4">
            <StatCard
              align="center"
              label="Current Streak"
              value={streak.current}
              suffix={streak.current === 1 ? 'day' : 'days'}
              icon={<span aria-hidden="true">{streakGlyph(streak.current)}</span>}
            />
            <StatCard
              align="center"
              label="Longest Streak"
              value={streak.longest}
              suffix={streak.longest === 1 ? 'day' : 'days'}
              icon={<Trophy size={14} className="text-port-accent" />}
            />
            <StatCard
              align="center"
              label="Time in Training"
              value={formatDurationMin(totals.minutesTrained) || '0m'}
              icon={<Clock size={14} className="text-port-success" />}
            />
            <StatCard align="center" label="Sessions" value={totals.sessions} />
            <StatCard align="center" label="Practice Drills" value={totals.practiceEntries} />
          </div>

          {/* Domain selector */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-gray-500 flex items-center gap-1"><Gauge size={12} /> Trend focus:</span>
            <button
              onClick={() => setDomain('all')}
              className={`px-3 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-xs rounded-lg transition-colors ${
                domain === 'all' ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'
              }`}
            >
              All domains
            </button>
            {domainKeys.map(key => (
              <button
                key={key}
                onClick={() => setDomain(key)}
                className={`px-3 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-xs rounded-lg transition-colors flex items-center gap-1.5 ${
                  domain === key ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'
                }`}
              >
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: domainHex(key) }} />
                {domainLabel(key)}
              </button>
            ))}
          </div>

          {/* Trend charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
            <TrendChart
              title="Score Trend"
              data={scoreData}
              dataKey="score"
              domainRange={[0, 100]}
              stroke={domain === 'all' ? chartColors.accent : domainHex(domain)}
              chartColors={chartColors}
              emptyText="Complete more sessions to chart your score."
            />
            <TrendChart
              title="Accuracy Trend"
              data={accuracyData}
              dataKey="accuracy"
              domainRange={[0, 100]}
              unit="%"
              stroke={chartColors.success}
              chartColors={chartColors}
              emptyText="No accuracy data yet."
            />
            <TrendChart
              title="Response Time (getting faster)"
              data={speedData}
              dataKey="seconds"
              domainRange={[0, 'auto']}
              unit="s"
              stroke={chartColors.warning}
              chartColors={chartColors}
              emptyText="No response-time data yet."
            />
            <TrendChart
              title="Time in Training (min/day)"
              data={minutesData}
              dataKey="minutes"
              domainRange={[0, 'auto']}
              unit="m"
              stroke={chartColors.chart2 || chartColors.success}
              chartColors={chartColors}
              emptyText="No training time logged yet."
            />
          </div>

          {/* Benchmark trend — a narrower, protocol-scoped comparison than the
              blended "Score Trend" above. Only counts sessions run under the
              CURRENT registered protocol/scorer version (issue #4442); a
              retired protocol/scorer version or an ordinary Quick/Test/Train
              session never contributes here, and the excluded count says so
              instead of quietly under-reporting. */}
          {benchmark && (
            <div className="grid grid-cols-1 gap-4 sm:gap-6">
              <div>
                {/* TrendChart's line needs 2+ points to plot — a single
                    compatible run is the common first-use case (issue #4442
                    codex review), so show its score directly instead of
                    falling into the chart's "no runs yet" empty state, which
                    would misreport a real result as none. */}
                {benchmarkScoreData.length === 1 ? (
                  <div className="bg-port-card border border-port-border rounded-lg p-4">
                    <h3 className="text-sm font-medium text-port-text-muted mb-3">
                      {`Benchmark Trend — ${benchmark.protocolId} v${benchmark.protocolVersion}`}
                    </h3>
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div className="text-sm text-port-text">
                        {benchmarkScoreData[0].sessions > 1
                          ? <>Day average ({benchmarkScoreData[0].sessions} runs): <span className="font-mono font-bold text-port-text">{benchmarkScoreData[0].score}</span> on {benchmarkScoreData[0].date}.</>
                          : <>Latest compatible run: <span className="font-mono font-bold text-port-text">{benchmarkScoreData[0].score}</span> on {benchmarkScoreData[0].date}.</>}
                        {' '}Complete another benchmark to chart a trend.
                      </div>
                      <button
                        type="button"
                        onClick={() => navigate('/post/launcher?start=benchmark')}
                        className="port-btn port-btn-secondary shrink-0 inline-flex items-center gap-2 text-xs"
                      >
                        <Target size={14} aria-hidden="true" />
                        Start Fixed Benchmark
                      </button>
                    </div>
                  </div>
                ) : (
                  <TrendChart
                    title={`Benchmark Trend — ${benchmark.protocolId} v${benchmark.protocolVersion}`}
                    data={benchmarkScoreData}
                    dataKey="score"
                    domainRange={[0, 100]}
                    stroke={chartColors.accent}
                    chartColors={chartColors}
                    emptyText="No compatible benchmark runs yet — run a baseline to start tracking comparable progress."
                    emptyAction={(
                      <button
                        type="button"
                        onClick={() => navigate('/post/launcher?start=benchmark')}
                        className="port-btn port-btn-secondary inline-flex items-center gap-2 text-xs"
                      >
                        <Target size={14} aria-hidden="true" />
                        Start Fixed Benchmark
                      </button>
                    )}
                  />
                )}
                {benchmark.excludedCount > 0 && (
                  <p className="text-xs text-gray-500 mt-2">
                    {benchmark.excludedCount} earlier benchmark {benchmark.excludedCount === 1 ? 'run' : 'runs'} excluded — different protocol/scoring version, not comparable to the current battery.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Mastery panel */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 sm:gap-6">
            {mathLadderMastery.length > 0 && (
              <LadderGroupCard title="Math Ladders" ladders={mathLadderMastery} />
            )}

            {cognitiveMastery.length > 0 && (
              <LadderGroupCard title="Cognitive Ladders" ladders={cognitiveMastery} />
            )}

            <div className="bg-port-card border border-port-border rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-medium text-gray-400">Memory Mastery</h3>
                {!memoryUnavailable && dueTotal > 0 && (
                  <span className="px-2 py-0.5 bg-port-warning/20 text-port-warning text-xs rounded-full">
                    {dueTotal} due
                  </span>
                )}
              </div>
              {memoryUnavailable ? (
                <div className="text-center text-port-warning py-6 text-sm">
                  Memory items could not be read. This is not zero progress.
                </div>
              ) : memoryItems.length > 0 ? (
                <div className="space-y-2">
                  {memoryItems.map(item => (
                    <div key={item.id} className="flex items-center gap-3">
                      <span className="text-xs text-gray-400 w-32 shrink-0 truncate" title={item.title}>{item.title}</span>
                      <ProgressBar
                        percent={item.overallPct}
                        label={`${item.title} mastery`}
                        role="meter"
                        valueText={`${Math.round(item.overallPct)}%`}
                        tone="success"
                        size="md"
                        className="flex-1"
                      />
                      <span className="text-xs font-mono w-10 text-right text-gray-400">{Math.round(item.overallPct)}%</span>
                      {item.dueCount > 0 && <Flame size={12} className="text-port-warning shrink-0" aria-label="Due for review" />}
                    </div>
                  ))}
                </div>
              ) : memoryAllDisabled ? (
                <div className="text-center text-port-text-muted py-6 text-sm">
                  No enabled memory items ({memoryStoredCount} saved {memoryStoredCount === 1 ? 'item is' : 'items are'} currently disabled).
                </div>
              ) : (
                <div className="text-center text-gray-500 py-6 text-sm">No memory items yet.</div>
              )}
            </div>
          </div>

          {/* Skill retention panel (issue #2096) — mastered skills' re-verification
              state + a 90-day retention %. Only shown once a skill is mastered,
              or when the review schedule sub-store failed to load. */}
          {reviewsUnavailable ? (
            <div className="bg-port-card border border-port-border rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-medium text-gray-400">Skill Retention</h3>
              </div>
              <div className="text-center text-port-warning py-4 text-sm">
                Skill retention could not be read.
              </div>
            </div>
          ) : reviews && reviews.trackedCount > 0 && (
            <div className="bg-port-card border border-port-border rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-medium text-gray-400">Skill Retention</h3>
                <div className="flex items-center gap-2">
                  {reviews.retentionPct != null && (
                    <span className="text-xs text-gray-400">
                      90-day retention: <span className="font-mono text-white">{reviews.retentionPct}%</span>
                    </span>
                  )}
                  {reviews.dueCount > 0 && (
                    <span className="px-2 py-0.5 bg-port-warning/20 text-port-warning text-xs rounded-full">
                      {reviews.dueCount} due
                    </span>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {(reviews.skills || []).map(s => (
                  <span
                    key={s.skillId}
                    className={`px-2 py-1 rounded-md text-xs border ${RETENTION_STATE_CLASS[s.state] || RETENTION_STATE_CLASS.fresh}`}
                    title={RETENTION_STATE_LABEL[s.state] || s.state}
                  >
                    {s.label}
                    <span className="ml-1">· {RETENTION_STATE_LABEL[s.state] || s.state}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      </TabPanel>
    </div>
  );
}

// Retention-state → badge styling + human label (issue #2096).
const RETENTION_STATE_CLASS = {
  fresh: 'bg-port-success/10 border-port-success/30 text-port-success',
  due: 'bg-port-warning/10 border-port-warning/30 text-port-warning',
  'needs-refresh': 'bg-port-error/10 border-port-error/30 text-port-error',
  permanent: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300',
};
const RETENTION_STATE_LABEL = {
  fresh: 'fresh',
  due: 'due for review',
  'needs-refresh': 'needs refresh',
  permanent: 'mastered permanently',
};

function LadderGroupCard({ title, ladders }) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 xl:col-span-2">
      <h3 className="text-sm font-medium text-port-text-muted mb-3">{title}</h3>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {ladders.map(info => {
          const levels = Array.isArray(info.levels) ? info.levels : [];
          const current = levels.find(level => level.level === info.level) || {};
          const targetAccuracy = info.thresholds?.targetAccuracy ?? 0;
          const minSamples = info.thresholds?.minSamples ?? 0;
          const sampleUnitLabel = info.sampleUnit === 'questions' ? 'answered questions' : 'exact-rung runs';
          const timedSamples = Number.isFinite(current.timedSamples)
            ? current.timedSamples
            : (current.avgResponseMs > 0 ? (current.samples || 0) : 0);
          const needsTimedSamples = current.targetMs != null && minSamples > 0 && timedSamples < minSamples;
          const label = info.label || info.description || '';
          const recovery = describeRecovery(info);
          const action = info.decision?.action || (info.currentMastered ? 'mastered' : 'hold');
          const badgeLabel = recovery ? recovery.badgeLabel : (action === 'promote' ? 'promoted' : action);
          const badgeClass = recovery
            ? (recovery.tone === 'accent'
              ? 'bg-port-accent/15 text-port-accent'
              : 'bg-port-warning/15 text-port-warning')
            : (action === 'promote' || action === 'mastered'
              ? 'bg-port-success/15 text-port-success'
              : 'bg-port-warning/15 text-port-warning');
          return (
            <div key={info.type} className="rounded-lg border border-port-border/60 bg-port-bg/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm text-port-text">{DRILL_LABELS[info.type] || info.type}</div>
                  <div className="text-xs text-port-text-muted">
                    {levels.length > 0
                      ? `L${info.level} · Level ${info.level + 1} of ${levels.length}${label ? ` · ${label}` : ''}`
                      : `L${info.level}${label ? ` · ${label}` : ''}`}
                  </div>
                </div>
                <span className={`shrink-0 text-[0.65rem] uppercase tracking-wide px-2 py-0.5 rounded-full ${badgeClass}`}>
                  {badgeLabel}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-port-text-muted">
                {info.floorLevel != null && <span>Earned floor: L{info.floorLevel}</span>}
                <span>{current.samples || 0}/{minSamples} {sampleUnitLabel}</span>
                <span>{Math.round((current.accuracy || 0) * 100)}% / {Math.round(targetAccuracy * 100)}% accuracy</span>
                {info.thresholds?.minCompletion != null && (
                  <span>{Math.round((current.completion || 0) * 100)}% avg completion (≥{Math.round(info.thresholds.minCompletion * 100)}% qualifies)</span>
                )}
                {current.incompleteSamples > 0 && <span>{current.incompleteSamples} incomplete excluded</span>}
                {current.targetMs != null && (
                  current.avgResponseMs > 0 ? (
                    <>
                      <span>{(current.avgResponseMs / 1000).toFixed(1)}s / ≤{(current.targetMs / 1000).toFixed(1)}s</span>
                      {needsTimedSamples && <span>{timedSamples}/{minSamples} timed Test</span>}
                    </>
                  ) : (
                    <span>
                      {needsTimedSamples
                        ? `${timedSamples}/${minSamples} timed Test (≤${(current.targetMs / 1000).toFixed(1)}s target)`
                        : `— / ≤${(current.targetMs / 1000).toFixed(1)}s`}
                    </span>
                  )
                )}
              </div>
              {needsTimedSamples && (
                <p className="mt-1.5 text-xs text-port-text-muted">
                  Timed Test mode is needed to unlock the speed check (untimed Train runs do not count).
                </p>
              )}
              {recovery && (
                <p className={`mt-2 text-xs ${recovery.tone === 'accent' ? 'text-port-accent' : 'text-port-warning'}`}>
                  {recovery.explanation}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ProgressTabs({ subtab, onChange }) {
  return (
    <TabPills
      tabs={PROGRESS_TABS}
      activeTab={subtab === 'sessions' ? 'sessions' : 'trends'}
      onChange={onChange}
      ariaLabel="Progress sections"
      controlsIdPrefix="post-progress-panel"
    />
  );
}

function TrendChart({ title, data, dataKey, domainRange, unit, stroke, chartColors, emptyText, emptyAction = null }) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4">
      <h3 className="text-sm font-medium text-gray-400 mb-3">{title}</h3>
      {data.length > 1 ? (
        <ResponsiveContainer width="100%" height={200}>
          <LineChart title={title} desc={`${title}, plotted by date${unit ? ` in ${unit}` : ''}`} data={data}>
            <CartesianGrid stroke={chartColors.grid} strokeDasharray="3 3" />
            <XAxis dataKey="date" tick={{ fontSize: 11, fill: chartColors.axis }} />
            <YAxis
              domain={domainRange}
              tick={{ fontSize: 11, fill: chartColors.axis }}
              tickFormatter={unit ? (v) => `${v}${unit}` : undefined}
            />
            <Tooltip
              contentStyle={{ backgroundColor: chartColors.tooltipBg, border: `1px solid ${chartColors.tooltipBorder}`, borderRadius: 8 }}
              labelStyle={{ color: chartColors.axis }}
              formatter={(v) => [`${v}${unit || ''}`, title]}
            />
            <Line type="monotone" dataKey={dataKey} stroke={stroke} strokeWidth={2} dot={{ r: 3 }} connectNulls />
          </LineChart>
        </ResponsiveContainer>
      ) : (
        <div className="text-center text-port-text-muted py-12 text-sm space-y-3">
          <div>{emptyText}</div>
          {emptyAction}
        </div>
      )}
    </div>
  );
}
