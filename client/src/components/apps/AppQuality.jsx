import AppQualityRunner from './AppQualityRunner';
import AppQualityHistory from './AppQualityHistory';
import AppLaneHealth from './AppLaneHealth';
import AppAuditScopeSummary from './AppAuditScopeSummary';
import AppQualityScheduleForm from './AppQualityScheduleForm';
import QualityPeerWarning, { instancePeerLink } from './QualityPeerWarning';
import { useState } from 'react';
import { CalendarClock, Play } from '../icons';
import { Link, useSearchParams } from '../../lib/router/index.js';
import { formatDateShort, formatDateTime, plural } from '../../lib/formatters';
import { publishAppQualitySnapshot } from '../../services/apiApps';
import toast from '../ui/Toast';
import InfoTooltip from '../ui/InfoTooltip';
import { QUALITY_CLEAN_SCORE, QUALITY_HEALTHY_THRESHOLD, QUALITY_SCORE_BANDS } from '../../../../server/lib/auditDomains.js';
import OverflowMenu from '../ui/OverflowMenu';
import Drawer from '../Drawer';
import useDrawerTab from '../../hooks/useDrawerTab';

// Run/schedule forms live in a slide-out keyed by ?qualityPanel so the page
// itself stays a metrics view; the value is the drawer title.
const PANELS = { run: 'Run quality checks', schedule: 'Weekly quality schedule' };

// The server refuses rather than fails when there is nothing to publish, so each
// `published: false` reason gets its own plain-language explanation.
const PUBLISH_SKIPPED = {
  'contribution-mode': 'Snapshot publication is disabled during upstream contribution. Switch to Own repository in the Workflow settings to publish a fork-only snapshot.',
  'no-changes': 'Snapshot already up to date in .quality.json',
  'no-evidence': 'No quality evidence yet — run an audit first',
  'no-repo-path': 'App repo path is not a git repository',
  'not-a-repo': 'App repo path is not a git repository',
  'no-remote': 'App repo has no origin remote to open a pull request against',
  'no-default-branch': 'Could not resolve the repository default branch',
  'pr-failed': 'Could not open a quality snapshot pull request',
  'snapshot-too-large': 'Quality history exceeds the snapshot size limit',
  'repository-mismatch': 'The quality file belongs to a different repository. Publish left it in place.',
  'unsupported-format': 'The committed quality file is in an unsupported format. Publish left it in place.',
  'invalid-evidence': 'The current measurements could not be written as a snapshot. Publish left the file in place.',
  'publish-pr-unreadable': 'Could not read the state of the quality snapshot pull request; publication was deferred',
  'ownership-unreadable': 'Could not confirm who owns the quality snapshot branch; publication was deferred',
  'publish-branch-unreadable': 'Could not read the quality snapshot branch; publication was deferred',
  'non-snapshot-changes': 'The quality snapshot branch has changes beyond the snapshot file; publication was deferred',
};
const PUBLISH_DEFERRED = 'Quality snapshot publication deferred while another task owns the publish branch';

// Success wording follows what the server actually did with the pull request.
function publishedMessage(result) {
  if (!result.prUrl) return 'Quality snapshot published to .quality.json';
  if (result.merged) return 'Quality snapshot pull request merged';
  if (result.queuedMerge) return 'Quality snapshot pull request opened; queued to merge when checks pass';
  return 'Quality snapshot pull request opened; review or merge manually';
}

export default function AppQuality({ app, detail = false, onRefresh }) {
  const [params, setParams] = useSearchParams();
  const [publishing, setPublishing] = useState(false);
  const [categorySort, setCategorySort] = useState('score');
  const [panel, setPanel] = useDrawerTab('qualityPanel', null, Object.keys(PANELS));
  // User-initiated, so every outcome toasts (the wrapper is silent).
  const publishSnapshot = async () => {
    setPublishing(true);
    const result = await publishAppQualitySnapshot(app.id).catch(err => ({ failure: err }));
    setPublishing(false);
    if (result?.failure) return toast.error(result.failure.message || 'Could not publish the quality snapshot');
    if (result?.published) {
      return toast.success(publishedMessage(result));
    }
    toast(PUBLISH_SKIPPED[result?.reason]
      || (result?.deferredPublication === true ? PUBLISH_DEFERRED : null)
      || 'Nothing to publish to .quality.json');
  };
  const quality = app.quality;
  const score = quality?.score;
  const sortedCategories = quality?.categories
    ? [...quality.categories].sort((a, b) => {
      // Categories that cannot apply to this repository sink below every
      // category that can, whichever sort is active.
      if ((a.applicable === false) !== (b.applicable === false)) return a.applicable === false ? 1 : -1;
      if (categorySort === 'oldest-run') {
        const aRun = Date.parse(a.assessedAt);
        const bRun = Date.parse(b.assessedAt);
        const aHasRun = Number.isFinite(aRun);
        const bHasRun = Number.isFinite(bRun);
        if (aHasRun !== bHasRun) return aHasRun ? 1 : -1;
        if (aHasRun && aRun !== bRun) return aRun - bRun;
      } else {
        const aScore = a.score ?? Infinity;
        const bScore = b.score ?? Infinity;
        if (aScore !== bScore) return aScore < bScore ? -1 : 1;
      }
      return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
    })
    : [];
  // Pre-applicability servers send no `applicableCategories`; fall back to the catalog size.
  const categoryCount = quality?.applicableCategories ?? quality?.totalCategories ?? 0;
  const hasAssessments = quality?.categories?.some(category => category.assessedAt);
  const unscoredLabel = hasAssessments ? 'Quality: no qualifying score' : 'Quality: not assessed';
  const label = quality?.unavailable ? 'Quality unavailable'
    : score == null ? unscoredLabel : `Quality: ${score}/100`;
  if (!detail) return (
    <span className="inline-flex items-center gap-1">
      <Link to={`/apps/${app.id}/quality`} className="text-xs text-port-accent hover:underline" title="View audit scores and coverage">
        {label}{score != null && ` · ${quality.ratedCategories} rated`}
      </Link>
      {quality?.unavailable && (
        <InfoTooltip label="Why quality is unavailable" placement="below" align="start">
          Quality scores could not be loaded from the server. Refresh to retry.
        </InfoTooltip>
      )}
    </span>
  );
  const panelLink = (name, categoryId) => {
    const next = new URLSearchParams(params);
    next.set('qualityPanel', name);
    // Header actions open on the default selection; a row's Run preselects it.
    if (categoryId) next.set('qualityCheck', categoryId);
    else next.delete('qualityCheck');
    return { search: next.toString() };
  };
  const contributionBlocksPublish = app.contributionMode != null && app.contributionMode !== 'origin';
  const menuItems = [
    { id: 'runners', label: 'Scheduled audit runners', to: '/cos/schedule' },
    { id: 'agents', label: 'View agents', to: '/cos/agents' },
    ...(app.publishQualitySnapshot === true && !contributionBlocksPublish
      ? [{ id: 'publish', label: publishing ? 'Publishing snapshot…' : 'Publish snapshot now', onSelect: publishSnapshot, disabled: publishing }]
      : []),
  ];
  const federation = quality?.federation;
  const openStatus = overallOpenStatus(quality?.categories);
  const trackerRead = trackerStatus(quality?.tracker);
  const noFindingOpen = sortedCategories.length > 0 && sortedCategories.every(category => category.applicable === false || isClean(category));
  const selectedId = params.get('qualityCategory');
  const selected = sortedCategories.find(category => category.id === selectedId) || null;
  // Tapping a tile charts that category; tapping it again returns to the overall line.
  const selectCategory = id => setParams(previous => {
    const next = new URLSearchParams(previous);
    if (id === selectedId) next.delete('qualityCategory');
    else next.set('qualityCategory', id);
    return next;
  });
  const sortItem = categorySort === 'score'
    ? { id: 'sort', label: 'Sort by oldest run', onSelect: () => setCategorySort('oldest-run') }
    : { id: 'sort', label: 'Sort by worst score', onSelect: () => setCategorySort('score') };
  return (
    <AppQualityRunner key={app.id} app={app}>{(runner, runStatus) => <section aria-label="App quality" className="space-y-3">
      <div className="bg-port-card border border-port-border rounded-lg p-3 sm:p-4 space-y-2 sm:space-y-3 min-w-0">
        <section aria-label="Quality status" className="space-y-2 sm:space-y-3 min-w-0">
          {contributionBlocksPublish && app.publishQualitySnapshot === true && <p className="text-sm text-port-text-muted">{PUBLISH_SKIPPED['contribution-mode']}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3 min-w-0">
              <h2 className="text-3xl font-semibold tabular-nums text-white shrink-0">
                <span className="sr-only">{label}</span>
                <span aria-hidden="true">{score ?? '—'}<span className="text-sm font-normal text-gray-500">/100</span></span>
              </h2>
              <div className="min-w-0 text-xs text-gray-400">
                {noFindingOpen && <p className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full border border-port-success/40 bg-port-success/10 px-2 py-0.5 font-medium text-port-success">{NO_FINDING_OPEN}</span>
                </p>}
                <div className="flex flex-wrap items-center gap-x-1.5">
                  <span className="tabular-nums" title={`${quality?.ratedCategories ?? 0} of ${categoryCount} applicable categories contribute`}>
                    {quality?.ratedCategories ?? 0}/{categoryCount} rated{federation && ` · ${plural(federation.available ?? 0, 'peer')}`}
                  </span>
                  {openStatus && <span>{openStatus}</span>}
                  {trackerRead && <span className={quality.tracker.failedAt ? 'text-port-warning' : undefined}>{trackerRead}</span>}
                  <InfoTooltip label="How the quality score works" placement="below" align="start" width={320}>
                    <p>A category shows the score of its worst recent scan that still has a finding open, or 100 when none has. Closing those findings in the tracker raises the score without a new scan. The overall score is the average of the rated categories.</p>
                    <p className="mt-1.5">Worst severity and score: {QUALITY_SCORE_BANDS.map(({ severity, score: bandScore }) => `${severity} is ${bandScore}`).join(' · ')}.</p>
                    {federation && <p className="mt-1.5">Unified scores include eligible peer and release snapshot runs. A strictly newer peer or snapshot run can lead over an older local slice, and a newer local slice replaces older imported scores. Offline peers do not contribute.</p>}
                    {score == null && !hasAssessments && <p className="mt-1.5">Maintenance tasks only supply a score when they return a valid quality report. Earlier runs are not scored retroactively.</p>}
                  </InfoTooltip>
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Link to={panelLink('run')} aria-label="Run checks" title="Run checks" className={`port-btn port-btn-primary ${HEADER_ACTION}`}>
                <Play size={14} aria-hidden="true" /><span className="hidden min-[360px]:inline">Run checks</span>
              </Link>
              <Link to={panelLink('schedule')} aria-label="Schedule" title="Weekly schedule" className={`${HEADER_ACTION} border border-port-border bg-port-bg/60 text-gray-200 hover:border-port-accent hover:text-white`}>
                <CalendarClock size={14} aria-hidden="true" /><span className="hidden min-[360px]:inline">Schedule</span>
              </Link>
              <OverflowMenu label="More quality actions" items={[sortItem, ...menuItems]} />
            </div>
          </div>
          <QualityPeerWarning federation={federation} subject="the score" />
          {quality?.unavailable && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-error/40 bg-port-error/10 px-3 py-2 text-sm text-port-error">
              <span>Quality score is currently unavailable. Refresh to retry.</span>
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  className="px-2.5 py-1 pointer-coarse:min-h-11 rounded border border-port-error/40 bg-port-bg/60 text-xs font-medium text-white hover:border-port-accent"
                >
                  Retry
                </button>
              )}
            </div>
          )}
          {score == null && !quality?.unavailable && <p className="text-sm text-gray-400">
            {hasAssessments ? 'Saved assessments do not qualify for an overall score yet. Select a category for its coverage, confidence and age.' : 'No audit assessment saved yet. Run checks to collect one.'}
          </p>}
          {runStatus}
        </section>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
          <div className="min-w-0 space-y-2">
            <AppQualityHistory appId={app.id} categories={quality?.categories} />
            {selected && <CategoryDetail category={selected} tracker={quality.tracker} runLink={panelLink('run', selected.id)} />}
          </div>
          {!!sortedCategories.length && (
            <ul aria-label="Categories" className="grid grid-cols-1 min-[380px]:grid-cols-2 gap-1 min-w-0">
              {sortedCategories.map(category => (
                <CategoryTile
                  key={category.id}
                  category={category}
                  tracker={quality.tracker}
                  selected={category.id === selected?.id}
                  below={score != null && category.score != null && category.coverage !== 'not-applicable' && category.score < QUALITY_HEALTHY_THRESHOLD && category.score < score}
                  onSelect={() => selectCategory(category.id)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
      <AppAuditScopeSummary featurePriorities={app.featurePriorities} />
      <AppLaneHealth appId={app.id} />
      <Drawer open={!!panel} onClose={() => setPanel(null)} title={PANELS[panel]} size="md" closeLabel="Close"
        // The schedule form holds an unapplied plan; a stray Esc/backdrop click would discard it.
        closeOnEsc={panel !== 'schedule'} closeOnBackdrop={panel !== 'schedule'}>
        {panel === 'run' && runner}
        {panel === 'schedule' && <AppQualityScheduleForm app={app} />}
      </Drawer>
    </section>}</AppQualityRunner>
  );
}

const HEADER_ACTION = 'inline-flex min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 items-center justify-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium';

// Whether a category's score counts toward the overall score (older servers send no window).
const isQualified = category => (category.window
  ? (category.window.runs ?? 0) > 0
  : !category.stale && category.coverage === 'broad' && category.confidence !== 'low');

// Not "nothing open": an issue filed more than a day after the scan does not count.
const NO_FINDING_OPEN = 'No scan finding open';
const TRACKER_UNKNOWN = 'Could not check the tracker';
const TRACKER_CHECKING = 'Checking the tracker';
const isClean = category => category.applicable !== false && isQualified(category) && category.score === QUALITY_CLEAN_SCORE
  && category.findings?.status !== 'unknown';

/** What became of the findings behind a category's score, or null when there is nothing to say. */
function findingsStatus(category, tracker) {
  const { status, open, fixedAt, scannedAt } = category.findings || {};
  if (status === 'open') {
    return `${plural(open, 'finding')} open${scannedAt === category.window?.assessedAt ? '' : ` from the ${formatDateShort(scannedAt)} scan`}`;
  }
  if (status === 'fixed') return `Findings closed ${formatDateShort(fixedAt)}`;
  if (status === 'untracked') return 'No issue filed for this result';
  if (status === 'unknown') return tracker?.refreshing ? TRACKER_CHECKING : TRACKER_UNKNOWN;
  return isClean(category) ? NO_FINDING_OPEN : null;
}

function overallOpenStatus(categories = []) {
  const open = categories.reduce((sum, category) => sum + (category.findings?.open ?? 0), 0);
  return open ? `${plural(open, 'finding')} open` : null;
}

/** How old the tracker read behind the scores is, and when the last try to renew it failed. */
function trackerStatus(tracker) {
  if (!tracker) return null;
  const failed = tracker.failedAt && formatDateTime(tracker.failedAt);
  if (tracker.readAt) return `Tracker read ${formatDateTime(tracker.readAt)}${failed ? `, last check failed ${failed}` : ''}`;
  return tracker.refreshing ? TRACKER_CHECKING : `${TRACKER_UNKNOWN}${failed ? ` ${failed}` : ''}`;
}

/** One compact, tappable score tile; details live in CategoryDetail once selected. */
function CategoryTile({ category, tracker, selected, below, onSelect }) {
  const inapplicable = category.applicable === false;
  const scoreTone = inapplicable || category.score == null ? 'text-gray-500'
    : isClean(category) ? 'text-port-success' : below ? 'text-port-warning' : isQualified(category) ? 'text-white' : 'text-gray-400';
  return (
    <li className="min-w-0">
      <button type="button" aria-pressed={selected} onClick={onSelect}
        title={inapplicable ? `Not applicable · ${category.inapplicableReason}` : findingsStatus(category, tracker) ?? undefined}
        className={`flex w-full min-h-[36px] sm:min-h-[40px] pointer-coarse:min-h-11 items-center justify-between gap-2 rounded border px-2 py-1 text-left hover:border-port-accent ${selected ? 'border-port-accent bg-port-accent/10' : below ? 'border-port-warning/30 bg-port-warning/10' : 'border-port-border bg-port-bg/40'}${inapplicable ? ' text-gray-500' : ''}`}>
        <span className="min-w-0 text-[11px] leading-tight line-clamp-2 break-words">{category.label}</span>
        <span className={`shrink-0 text-sm font-semibold tabular-nums ${scoreTone}`}>{category.score ?? '—'}</span>
      </button>
    </li>
  );
}

/** Evidence, provenance and actions for the selected category, shown under the chart. */
function CategoryDetail({ category, tracker, runLink }) {
  const showQualifyingScore = category.window?.runs === 1 && category.score != null
    && (category.coverage !== 'broad' || category.confidence === 'low' || category.score !== category.runScore);
  const details = showQualifyingScore || category.summary || category.slice || category.totalFiles > 0 || category.id === 'better-dependency-freedom';
  const menuItems = [
    { id: 'settings', label: 'Runner settings', to: `/cos/schedule?task=${encodeURIComponent(category.id)}` },
    ...(!category.sourcePeerId && category.agentId ? [{ id: 'run', label: 'View audit run', to: `/cos/agents/${category.agentId}` }] : []),
    ...(category.sourcePeerId ? [{ id: 'instances', label: 'View instances', to: instancePeerLink(category.sourcePeerId) }] : []),
  ];
  const inapplicable = category.applicable === false;
  const status = inapplicable ? null : findingsStatus(category, tracker);
  // A consolidated domain names each folded-in series that has a run, so a legacy
  // profile (e.g. one now inside a broader domain) stays visible by name.
  const measuredMembers = (category.members || []).filter(member => member.assessedAt);
  const evidence = inapplicable ? <>Not applicable · {category.inapplicableReason}</> : <>
    {category.stale ? 'Stale · ' : ''}{category.coverage}{category.confidence && ` · ${category.confidence}`}
    {category.assessedAt && ` · ${formatDateShort(category.assessedAt)}`}
    {category.sourcePeerId || category.sourcePeerName ? ` · ${category.sourcePeerName || 'federated peer'}` : ''}
  </>;
  return (
    <section aria-label={`${category.label} details`} className="flex items-start justify-between gap-2 rounded border border-port-border bg-port-bg/40 px-2 py-1.5 text-xs">
      <div className="min-w-0 space-y-0.5">
        <p className="inline-flex flex-wrap items-center gap-1.5 font-medium text-white">
          {category.label}
          <span className={`tabular-nums ${inapplicable ? 'text-gray-500' : ''}`}>{category.score == null ? '—' : `${category.score}/100`}</span>
          {status && <span className={isClean(category) ? 'text-port-success' : 'text-gray-400'}>{status}</span>}
          {details && <InfoTooltip label={`${category.label} assessment details`} placement="below" align="start" width={288} panelClassName="font-normal">
            {category.summary && <p className="break-words">{category.summary}</p>}
            {category.slice && <p className="mt-1 break-words">Latest slice: {category.slice}{category.runScore != null && ` · rated ${category.runScore}/100`}</p>}
            {showQualifyingScore && <p className="mt-1">Qualifying score: {category.window.score ?? category.score}/100 from newest qualifying run{category.window.worstSeverity != null && ` · worst severity: ${category.window.worstSeverity}/10`}</p>}
            {category.totalFiles > 0 && <p className="mt-1">{category.scannedFiles}/{category.totalFiles} files scanned · Worst severity: {category.worstSeverity}/10</p>}
            {category.id === 'better-dependency-freedom' && <p className="mt-1">Assesses whether packages earn their place; dependency count carries no automatic penalty.</p>}
          </InfoTooltip>}
        </p>
        <p className="text-gray-400 break-words">{evidence}</p>
        {measuredMembers.length > 0 && (
          <p className="text-gray-500 break-words">
            Includes {measuredMembers.map((member, index) => (
              <span key={member.id}>{index > 0 && ' · '}{member.label} {member.score ?? '—'}{member.stale && ' (stale)'}</span>
            ))}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Link to={runLink} aria-label={`Run ${category.label} check`} title="Run this check"
          className="inline-flex min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 items-center justify-center rounded border border-port-accent/60 bg-port-accent/10 p-1.5 text-port-accent hover:bg-port-accent/25">
          <Play size={12} aria-hidden="true" />
        </Link>
        <OverflowMenu label={`${category.label} actions`} items={menuItems} />
      </div>
    </section>
  );
}
