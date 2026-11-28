import AppQualityRunner from './AppQualityRunner';
import AppQualityHistory from './AppQualityHistory';
import AppLaneHealth from './AppLaneHealth';
import AppAuditScopeSummary from './AppAuditScopeSummary';
import AppQualityScheduleForm from './AppQualityScheduleForm';
import QualityPeerWarning, { instancePeerLink } from './QualityPeerWarning';
import { useId, useState } from 'react';
import { CalendarClock, Play } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import { formatDateShort } from '../../utils/formatters';
import { publishAppQualitySnapshot } from '../../services/apiApps';
import toast from '../ui/Toast';
import InfoTooltip from '../ui/InfoTooltip';
import { QUALITY_HEALTHY_THRESHOLD, QUALITY_SCORE_BANDS } from '../../../../server/lib/auditDomains.js';
import OverflowMenu from '../ui/OverflowMenu';
import Drawer from '../Drawer';
import useDrawerTab from '../../hooks/useDrawerTab';
import { pluralize } from '../../lib/textUtils';

// Run/schedule forms live in a slide-out keyed by ?qualityPanel so the page
// itself stays a metrics view; the value is the drawer title.
const PANELS = { run: 'Run quality checks', schedule: 'Weekly quality schedule' };

// The server refuses rather than fails when there is nothing to publish, so each
// `published: false` reason gets its own plain-language explanation.
const PUBLISH_SKIPPED = {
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

export default function AppQuality({ app, detail = false }) {
  const [params] = useSearchParams();
  const [publishing, setPublishing] = useState(false);
  const [categorySort, setCategorySort] = useState('score');
  const categorySortId = useId();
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
    <Link to={`/apps/${app.id}/quality`} className="text-xs text-port-accent hover:underline" title="View audit scores and coverage">
      {label}{score != null && ` · ${quality.ratedCategories} rated`}
    </Link>
  );
  const panelLink = (name, categoryId) => {
    const next = new URLSearchParams(params);
    next.set('qualityPanel', name);
    // Header actions open on the default selection; a row's Run preselects it.
    if (categoryId) next.set('qualityCheck', categoryId);
    else next.delete('qualityCheck');
    return { search: next.toString() };
  };
  const menuItems = [
    { id: 'runners', label: 'Scheduled audit runners', to: '/cos/schedule' },
    { id: 'agents', label: 'View agents', to: '/cos/agents' },
    ...(app.publishQualitySnapshot === true
      ? [{ id: 'publish', label: publishing ? 'Publishing snapshot…' : 'Publish snapshot now', onSelect: publishSnapshot, disabled: publishing }]
      : []),
  ];
  const federation = quality?.federation;
  return (
    <AppQualityRunner key={app.id} app={app}>{(runner, runStatus) => <section aria-label="App quality" className="space-y-4">
      <section aria-label="Quality status" className="bg-port-card border border-port-border rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4 min-w-0">
          <div className="text-4xl font-semibold tabular-nums text-white" aria-hidden="true">
            {score ?? '—'}<span className="text-base font-normal text-gray-500">/100</span>
          </div>
          <div className="min-w-0">
            <h3 className="flex flex-wrap items-center gap-1.5 font-semibold text-white">
              {label}
              {score != null && score >= QUALITY_HEALTHY_THRESHOLD && <span className="rounded-full border border-port-success/40 bg-port-success/10 px-2 py-0.5 text-xs font-medium text-port-success">Target met ({QUALITY_HEALTHY_THRESHOLD}+)</span>}
              <InfoTooltip label="How the quality score works" placement="below" align="start" width={320}>
                <p>Equal-weight mean of the category scores. Each category uses its newest qualifying run from the last 30 days rather than a rolling average across older runs. Qualifying assessments have broad coverage, medium or high confidence, and a slice score (using the verified post-fix score when an audit-and-fix run delivers a merged fix).</p>
                <p className="mt-1.5">Each run rates the whole slice it deep-reviewed using the severity, prevalence, and reach of verified defects. {QUALITY_SCORE_BANDS.map(([band, meaning]) => `${band} ${meaning}`).join(' · ')}.</p>
                <p className="mt-1.5">The target is {QUALITY_HEALTHY_THRESHOLD}–95. A clean slice with zero material findings scores 90–95. Extra hardening or micro-optimizations to chase 100 are unnecessary.</p>
                {federation && <p className="mt-1.5">Unified scores include eligible peer and release snapshot runs. A strictly newer peer or snapshot run can lead over an older local slice, and a newer local slice replaces older imported scores. Offline peers do not contribute.</p>}
                {score == null && !hasAssessments && <p className="mt-1.5">Maintenance tasks only supply a score when they return a valid quality report. Earlier runs are not scored retroactively.</p>}
              </InfoTooltip>
            </h3>
            <p className="text-xs text-gray-400">
              {quality?.ratedCategories ?? 0}/{categoryCount} applicable categories contribute
              {federation && ` · ${federation.available ?? 0} sync peers`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={panelLink('run')} className="inline-flex items-center gap-1.5 rounded bg-port-accent px-3 py-1.5 text-xs font-medium text-port-bg hover:opacity-90">
            <Play size={14} aria-hidden="true" />Run checks
          </Link>
          <Link to={panelLink('schedule')} className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg/60 px-3 py-1.5 text-xs font-medium text-gray-200 hover:border-port-accent hover:text-white">
            <CalendarClock size={14} aria-hidden="true" />Schedule
          </Link>
          <OverflowMenu label="More quality actions" items={menuItems} />
        </div>
        <QualityPeerWarning federation={federation} subject="the score" className="basis-full" />
        {score == null && !quality?.unavailable && <p className="basis-full text-sm text-gray-400">
          {hasAssessments ? 'Saved assessments do not qualify for an overall score yet. See the breakdown for coverage, confidence and age.' : 'No audit assessment saved yet. Run checks to collect one.'}
        </p>}
        {runStatus}
      </section>
      <AppAuditScopeSummary featurePriorities={app.featurePriorities} />
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <AppQualityHistory appId={app.id} categories={quality?.categories} />
        {!!quality?.categories?.length && (
          <section aria-label="Category breakdown" className="min-w-0 bg-port-card border border-port-border rounded-lg p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-medium">Category breakdown</h4>
              <label htmlFor={categorySortId} className="flex items-center gap-2 text-xs text-gray-400">
                Sort by
                <select
                  id={categorySortId}
                  value={categorySort}
                  onChange={event => setCategorySort(event.target.value)}
                  className="rounded border border-port-border bg-port-bg px-2 py-1 text-port-text"
                >
                  <option value="score">Worst score</option>
                  <option value="oldest-run">Oldest last run</option>
                </select>
              </label>
            </div>
            <table className="w-full text-sm text-left block sm:table" aria-label="Category audit results">
              <thead className="text-xs text-gray-400 hidden sm:table-header-group">
                <tr>
                  <th scope="col" className="py-1.5 px-2">Category</th>
                  <th scope="col" className="py-1.5 px-2">Score</th>
                  <th scope="col" className="py-1.5 px-2">Evidence</th>
                  <th scope="col" className="py-1.5 px-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="block sm:table-row-group">
                {sortedCategories.map(category => (
                  <CategoryRow
                    key={category.id}
                    category={category}
                    below={score != null && category.score != null && category.coverage !== 'not-applicable' && category.score < QUALITY_HEALTHY_THRESHOLD && category.score < score}
                    runLink={panelLink('run', category.id)}
                  />
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>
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

function CategoryRow({ category, below, runLink }) {
  const details = category.summary || category.slice || category.totalFiles > 0 || category.id === 'better-dependency-freedom';
  // Pre-#12076 servers send no window; a row with one shows how many runs fed its score.
  const windowRuns = category.window?.runs ?? 0;
  const menuItems = [
    { id: 'settings', label: 'Runner settings', to: `/cos/schedule?task=${encodeURIComponent(category.id)}` },
    ...(!category.sourcePeerId && category.agentId ? [{ id: 'run', label: 'View audit run', to: `/cos/agents/${category.agentId}` }] : []),
    ...(category.sourcePeerId ? [{ id: 'instances', label: 'View instances', to: instancePeerLink(category.sourcePeerId) }] : []),
  ];
  const inapplicable = category.applicable === false;
  const qualified = category.window ? windowRuns > 0 : !category.stale && category.coverage === 'broad' && category.confidence !== 'low';
  const targetMet = !inapplicable && qualified && category.score >= QUALITY_HEALTHY_THRESHOLD;
  // A consolidated domain names each folded-in series that has a run, so a legacy
  // profile (e.g. one now inside a broader domain) stays visible by name.
  const measuredMembers = (category.members || []).filter(member => member.assessedAt);
  const evidence = inapplicable ? <>Not applicable · {category.inapplicableReason}</> : <>
    {category.stale ? 'Stale · ' : ''}{category.coverage}{category.confidence && ` · ${category.confidence}`}
    {category.assessedAt && ` · ${formatDateShort(category.assessedAt)}`}
    {category.sourcePeerId || category.sourcePeerName ? ` · ${category.sourcePeerName || 'federated peer'}` : ''}
    {windowRuns > 1 && ` · ${pluralize(windowRuns, 'run')}`}
  </>;
  return (
    <tr className={`grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 py-2.5 px-2 sm:px-0 sm:py-0 border-t border-port-border rounded-lg sm:rounded-none sm:table-row sm:align-middle${below ? ' bg-port-warning/10' : ''}${inapplicable ? ' text-gray-500' : ''}`}>
      <th scope="row" className="font-medium text-left col-span-1 min-w-0 sm:table-cell sm:py-1.5 sm:px-2">
        <span className="inline-flex items-center gap-1.5">
          {category.label}
          {details && <InfoTooltip label={`${category.label} assessment details`} placement="below" align="start" width={288} panelClassName="font-normal">
            {category.summary && <p className="break-words">{category.summary}</p>}
            {category.slice && <p className="mt-1 break-words">Latest slice: {category.slice}{category.runScore != null && ` · rated ${category.runScore}/100`}</p>}
            {windowRuns > 1 && <p className="mt-1">Score: mean of the last {pluralize(windowRuns, 'qualifying run')}{category.window.worstSeverity != null && ` · worst severity in window: ${category.window.worstSeverity}/10`}</p>}
            {windowRuns === 1 && category.score != null && category.runScore != null && category.score !== category.runScore && <p className="mt-1">Qualifying score: {category.score}/100 from newest qualifying run{category.window.worstSeverity != null && ` · worst severity: ${category.window.worstSeverity}/10`}</p>}
            {category.totalFiles > 0 && <p className="mt-1">{category.scannedFiles}/{category.totalFiles} files scanned · Worst severity: {category.worstSeverity}/10</p>}
            {category.id === 'better-dependency-freedom' && <p className="mt-1">Assesses whether packages earn their place; dependency count carries no automatic penalty.</p>}
          </InfoTooltip>}
        </span>
      </th>
      <td className="tabular-nums text-right sm:text-left col-span-1 whitespace-nowrap sm:table-cell sm:py-1.5 sm:px-2">
        <span className={`font-semibold sm:font-normal ${inapplicable ? 'text-gray-500' : 'text-white'}`}>
          {category.score == null ? '—' : `${category.score}/100`}
        </span>
        {targetMet && <span className="block text-xs font-medium text-port-success">Target met</span>}
      </td>
      <td className="text-xs text-gray-400 col-span-1 min-w-0 sm:table-cell sm:py-1.5 sm:px-2">
        {evidence}
        {measuredMembers.length > 0 && (
          <span className="block mt-0.5 text-gray-500 break-words">
            Includes {measuredMembers.map((member, index) => (
              <span key={member.id}>{index > 0 && ' · '}{member.label} {member.score ?? '—'}{member.stale && ' (stale)'}</span>
            ))}
          </span>
        )}
      </td>
      <td className="col-span-1 sm:table-cell sm:py-1.5 sm:px-2">
        <div className="flex items-center justify-end gap-1">
          <Link to={runLink} aria-label={`Run ${category.label} check`} title="Run this check"
            className="inline-flex min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 items-center justify-center rounded border border-port-accent/60 bg-port-accent/10 p-1.5 text-port-accent hover:bg-port-accent/25">
            <Play size={12} aria-hidden="true" />
          </Link>
          <OverflowMenu label={`${category.label} actions`} items={menuItems} />
        </div>
      </td>
    </tr>
  );
}
