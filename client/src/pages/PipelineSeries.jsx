import { evolutionTextOverLimit } from '../components/character/CharacterEvolutionLens.jsx';
import { TITLE_LOGO_MAX } from '../../../server/lib/story/storyArcLimits.js';
import { PREMISE_MAX, STYLE_NOTES_MAX } from '../../../server/lib/universe/universeBibleLimits.js';
import { FACT_REFERENCE_LIMIT } from '../components/pipeline/series/FactReferenceSection.jsx';
import { STYLE_GUIDE_LIMITS } from '../../../server/lib/styleGuide.js';
import { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { compareIssuesInSeries } from '../../../server/lib/pipeline/pipelineIssueOrder.js';
/**
 * Pipeline — Series detail page.
 *
 * Two-pane layout (Phase 1 of the Story Arc Planning redesign):
 *   - Left  : bible sidebar (name, logline, premise, style, linked universe). Sticky,
 *             internally scrollable, collapsible into a hairline rail at lg+. State
 *             persists in localStorage under PIPELINE_SIDEBAR_KEY.
 *   - Right : structural canvas — today a card grid of issues/episodes; in subsequent
 *             phases it becomes the Arc → Season → Episode tree.
 * Mobile (< lg): single column, sidebar reflows above canvas.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useNavigate } from '../lib/router/index.js';
import {
  ArrowLeft, Save, Loader2, Workflow as WorkflowIcon, Globe, NotebookPen,
  PanelLeftOpen, BookOpen, FileInput, Compass, BookMarked,
  Fingerprint, Download, ClipboardCheck, Bot, GitBranch,
} from '../components/icons';
import toast from '../components/ui/Toast';
import PageLayout from '../components/PageLayout';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import PageHeader from '../components/PageHeader';
import AddToThreadButton from '../components/threads/AddToThreadButton';
import PageSkeleton from '../components/ui/PageSkeleton';
import useListResource from '../hooks/useListResource';
import ArcCanvas from '../components/pipeline/ArcCanvas';
import BibleSidebar, { STYLE_OVERRIDE_MODE_DEFAULT, STYLE_OVERRIDE_LIMIT } from '../components/pipeline/series/BibleSidebar';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import { getPipelineSeries, listPipelineIssues } from '../services/apiPipeline.js';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { buildImporterLink } from '../lib/importerDeepLink';
import useDrawerTab from '../hooks/useDrawerTab';
import { usePipelineSeriesLiveRead } from '../hooks/usePipelineSeriesLiveRead';
import useAutopilotSession from '../components/pipeline/useAutopilotSession';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool';
import { useArcCanvasSync } from '../hooks/useArcCanvasSync';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import PageLoader from '../components/PageLoader';
import { lazyWithReload } from '../lib/lazyWithReload';
import useRecordTitle from '../hooks/useRecordTitle.js';

const AutopilotPanel = lazyWithReload(() => import('../components/pipeline/AutopilotPanel'));
const SeriesReviewPanel = lazyWithReload(() => import('../components/pipeline/SeriesReviewPanel'));
const SeriesLoomsPanel = lazyWithReload(() => import('../components/pipeline/SeriesLoomsPanel'));

const EDITOR_TABS = [
  { id: 'issues', label: 'Issues & arc', icon: BookOpen },
  { id: 'editorial', label: 'Editorial', icon: ClipboardCheck },
  { id: 'autopilot', label: 'Autopilot', icon: Bot },
  { id: 'branching', label: 'Branching', icon: GitBranch },
];

const PIPELINE_SIDEBAR_KEY = 'portos-pipeline-series-sidebar-collapsed';

// Bible fields the host flushes before an ArcCanvas generate/verify, plus the
// empty-value defaults the server expects for the optional ones. Module-level
// constants so the `useArcCanvasSync` callbacks keep a stable identity.
const ARC_FLUSH_FIELDS = [
  'name', 'logline', 'premise', 'styleNotes', 'factCritical', 'factReference', 'styleGuide',
  'titleLogo', 'author', 'authorId',
  'stylePromptOverride', 'stylePromptOverrideMode', 'issueCountTarget', 'universeId', 'characterArcs',
  'imageMode', 'imageModelId',
];
const ARC_PAYLOAD_DEFAULTS = {
  titleLogo: '',
  author: '',
  authorId: null,
  stylePromptOverride: '',
  stylePromptOverrideMode: STYLE_OVERRIDE_MODE_DEFAULT,
  // Fact-checking opt-in + author fact reference (#1588). false / '' are the
  // server-sanitizer defaults for "not fact-critical" / "no reference".
  factCritical: false,
  factReference: '',
  // Structured house style — null means "no style guide", which the server
  // sanitizer also produces from an all-empty guide.
  styleGuide: null,
  // Per-character story arcs (#1293) — [] means "no authored arcs"; the server
  // sanitizer drops empty arcs/beats and dedupes by character identity.
  characterArcs: [],
  // Per-record render pin (#3231 Phase 3) — null means "no pin", which the
  // server sanitizer also produces from an absent field.
  imageMode: null,
  imageModelId: null,
};

export default function PipelineSeries() {
  const { seriesId } = useParams();
  const navigate = useNavigate();
  const [editorTab, setEditorTab] = useDrawerTab('view', 'issues', EDITOR_TABS.map((tab) => tab.id));
  const [visitedEditorTabs, setVisitedEditorTabs] = useState(() => new Set([editorTab]));
  useEffect(() => {
    setVisitedEditorTabs((visited) => visited.has(editorTab) ? visited : new Set([...visited, editorTab]));
  }, [editorTab]);
  const [series, setSeries] = useState(null);
  useRecordTitle(series?.name);
  const [issues, setIssues] = useState([]);
  const fetchUniverses = useCallback(() => listUniverseNames({ silent: true }), []);
  const universesResource = useListResource(fetchUniverses);
  const { items: universes } = universesResource;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useLocalStorageBool(
    PIPELINE_SIDEBAR_KEY,
    false,
    { format: 'true' },
  );

  useEffect(() => {
    let canceled = false;
    // Drop the previous series immediately so it can't be edited or saved
    // under the new series' URL while the next one loads.
    setLoading(true);
    setSeries(null);
    setIssues([]);
    Promise.all([
      getPipelineSeries(seriesId, { silent: true }),
      listPipelineIssues(seriesId, { silent: true }),
    ])
      .then(([s, is]) => {
        if (canceled) return;
        setSeries(s);
        setIssues(Array.isArray(is) ? is : []);
      })
      .catch((err) => {
        if (canceled) return;
        toast.error(err.message || 'Failed to load series');
        navigate('/pipeline');
      })
      .finally(() => { if (!canceled) setLoading(false); });
    return () => { canceled = true; };
  }, [seriesId, navigate]);

  const toggleSidebar = () => setSidebarCollapsed((prev) => !prev);

  const patchSeries = (patch) => setSeries((prev) => ({ ...prev, ...patch }));
  // Undo a failed optimistic patch only while the same series still shows the
  // optimistic values; a later selection or a series switch must survive.
  const rollbackSeries = (id, optimistic, prior) => setSeries((prev) => (
    prev?.id === id && Object.keys(optimistic).every((k) => (prev[k] ?? null) === optimistic[k])
      ? { ...prev, ...prior }
      : prev
  ));

  // Host-side ArcCanvas wiring (lastSavedRef dirty-check + server-confirmed
  // setters). Flushes the full bible field-set; the API helper's auto-toast is
  // suppressed (silent) so `onFlushError` emits the single failure toast that
  // tells the user their edits didn't persist.
  const overLimit = isTextOverLimit(series?.premise, PREMISE_MAX)
    || isTextOverLimit(series?.styleNotes, STYLE_NOTES_MAX)
    || isTextOverLimit(series?.titleLogo, TITLE_LOGO_MAX)
    || isTextOverLimit(series?.stylePromptOverride, STYLE_OVERRIDE_LIMIT)
    || isTextOverLimit(series?.factReference, FACT_REFERENCE_LIMIT)
    || (series?.characterArcs || []).some(({ evolution }) => evolutionTextOverLimit(evolution))
    || [...(series?.styleGuide?.voiceExemplars || []), ...(series?.styleGuide?.voiceAntiExemplars || [])]
      .some(({ passage }) => isTextOverLimit(passage, STYLE_GUIDE_LIMITS.EXEMPLAR_PASSAGE_MAX));
  const { updateSeriesFromServer, handleIssuesUpdate, flushPending, registerDraftFlush, isDirty } = useArcCanvasSync({
    series,
    setSeries,
    setIssues,
    flushFields: ARC_FLUSH_FIELDS,
    canFlush: !overLimit,
    payloadDefaults: ARC_PAYLOAD_DEFAULTS,
    silent: true,
    onFlushError: (err) => toast.error(`Pre-flush save failed: ${err.message}`),
  });
  // Live re-read when another writer (autopilot, peer sync, Story Builder, a
  // review fix) changes this series; the series merge keeps pending bible edits.
  usePipelineSeriesLiveRead({
    seriesId,
    enabled: !!series,
    onSeries: updateSeriesFromServer,
    onIssues: handleIssuesUpdate,
  });
  // Track already-running autopilot work even before its tab is opened.
  const autopilotSession = useAutopilotSession({ seriesId: series?.id });
  // Unsaved bible edits park every exit — another series in the sidebar, ⌘K,
  // Back, tab close (#8423). Discarding just lets the navigation run; the next
  // series' load replaces the local state and recaptures the baseline.
  const routeGuard = useUnsavedChangesGuard(isDirty);

  const handleSave = async () => {
    if (!series || overLimit) return;
    setSaving(true);
    const didSave = await flushPending();
    setSaving(false);
    if (didSave) toast.success('Series saved');
  };

  if (loading) {
    return (
      <PageSkeleton
        layout="split"
        label="Loading series"
        fullHeight
        padded
        bodyClassName="p-4"
        sideCollapsed={sidebarCollapsed}
        splitColsClass={sidebarCollapsed ? 'lg:grid-cols-[0px_1fr]' : 'lg:grid-cols-[360px_1fr]'}
        sideClassName="flex flex-col gap-3 border-b lg:border-b-0 lg:border-r border-port-border bg-port-card/40 p-3 lg:p-4 lg:h-full lg:overflow-hidden"
        cards={3}
      />
    );
  }
  if (!series) return null;

  // Mobile = flex column (grid template ignored); lg+ = grid where the inline
  // `gridTemplateColumns` swap between collapsed/expanded widths takes effect.
  // Mirrors the UniverseBuilder full-bleed layout so the bible rail sits flush
  // against the main app sidebar instead of floating inside Layout padding.
  // Collapsed track is 0px (not a thin rail) — matches CoS pattern where a
  // floating expand button stands in for the rail.
  const desktopGridCols = sidebarCollapsed ? '0px minmax(0, 1fr)' : '360px minmax(0, 1fr)';

  return (
    // The full-bleed route removes Layout's default scroll container. On
    // mobile the bible and canvas reflow into one column, so this page owns
    // that single scroll region; desktop keeps its independent pane scrollers.
    <PageLayout
      className="overflow-y-auto lg:overflow-hidden"
      bodyClassName="flex flex-col lg:overflow-hidden"
      header={(
        <PageHeader
          icon={WorkflowIcon}
          title={series.name || 'Untitled series'}
          actions={(
            <>
              <Link to="/pipeline" className="inline-flex items-center gap-1 text-sm text-gray-400 hover:text-white">
                <ArrowLeft size={14} /> All Series
              </Link>
              <AddToThreadButton
                refItem={{ kind: 'series', id: series.id, label: series.name || series.id }}
                size="sm"
                ariaLabel={`Add series "${series.name || series.id}" to Brain thread`}
              />
              {series.writersRoomWorkId ? (
                <Link
                  to={`/writers-room/works/${encodeURIComponent(series.writersRoomWorkId)}`}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                  title="Open the Writers Room draft this series was promoted from"
                >
                  <NotebookPen size={12} /> Writers Room
                </Link>
              ) : null}
              <Link
                to={`/pipeline/series/${series.id}/manuscript`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="Open the full manuscript editor"
              >
                <BookOpen size={12} /> Manuscript
              </Link>
              <Link
                to={`/pipeline/series/${series.id}/reverse-outline`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="Map the drafted manuscript into a color-coded scene-by-plotline reverse outline"
              >
                <Compass size={12} /> Reverse Outline
              </Link>
              <Link
                to={`/pipeline/series/${series.id}/continuity-bible`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="Browse the established-facts ledger — physical traits, ages, dates, places, possessions, world rules, and who knows what"
              >
                <BookMarked size={12} /> Continuity
              </Link>
              <Link
                to={`/pipeline/series/${series.id}/voice-fingerprint`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="See every issue's statistical prose fingerprint (sentence rhythm, register, dialogue ratio…) with drift outliers highlighted"
              >
                <Fingerprint size={12} /> Voice Fingerprint
              </Link>
              <Link
                to={buildImporterLink({ universeId: series.universeId, seriesId: series.id })}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="Import an existing manuscript, novel, screenplay, or comic script into this series"
              >
                <FileInput size={12} /> Import
              </Link>
              <Link
                to={`/pipeline/series/${series.id}/export`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border bg-port-card"
                title="Export the compiled manuscript, an ePub, or a print-interior PDF"
              >
                <Download size={12} /> Export
              </Link>
              <button
                type="button"
                onClick={handleSave}
                disabled={saving || overLimit}
                className="port-btn port-btn-primary gap-2"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                Save series
              </button>
            </>
          )}
        />
      )}
    >
      <div
        className="relative flex-1 flex flex-col lg:grid min-h-0 transition-[grid-template-columns] duration-200"
        style={{ gridTemplateColumns: desktopGridCols }}
      >
        {sidebarCollapsed && (
          <button
            type="button"
            onClick={toggleSidebar}
            className="min-h-[44px] min-w-[44px] items-center justify-center hidden lg:flex absolute left-0 top-2 z-20 p-1.5 text-gray-500 hover:text-white transition-colors rounded-r-md hover:bg-port-card bg-port-card/60 border border-l-0 border-port-border"
            title="Show series bible"
            aria-label="Expand series bible sidebar"
          >
            <PanelLeftOpen size={16} />
          </button>
        )}

        <section className={`lg:col-start-2 lg:row-start-1 @container shrink-0 lg:shrink flex flex-col gap-4 p-4 min-h-0 lg:overflow-y-auto ${sidebarCollapsed ? 'lg:pl-12' : ''}`}>

          <UnsavedChangesConfirm
            guard={routeGuard}
            when={!saving}
            question="Discard your unsaved series bible changes?"
            label={`Discard unsaved changes to ${series.name || 'this series'}`}
            onDiscard={routeGuard.proceed}
          />

          <div className="flex flex-wrap items-center gap-3 text-sm">
            {issues.length > 0 && (
              <Link className="text-port-accent hover:underline" to={`/pipeline/issues/${[...issues].sort(compareIssuesInSeries)[0].id}`}>
                <BookOpen size={14} className="inline mr-1" /> Open first issue
              </Link>
            )}
            {series.universeId && (
              <Link className="text-port-accent hover:underline" to={`/universes/${series.universeId}`}>
                <Globe size={14} className="inline mr-1" /> Universe bible
              </Link>
            )}
            {['running', 'paused'].includes(series.autopilot?.status) && (
              <button type="button" className="text-amber-400 hover:underline" onClick={() => setEditorTab('autopilot')}>
                View autopilot progress
              </button>
            )}
          </div>
          <TabPills tabs={EDITOR_TABS} activeTab={editorTab} onChange={setEditorTab}
            ariaLabel="Series editor" controlsIdPrefix="series-editor" size="sm" />
          {/* Once visited, keep editor tabs mounted to preserve their drafts. */}
          <div role="tabpanel" id="series-editor-editorial" aria-labelledby={tabButtonId('series-editor', 'editorial')} hidden={editorTab !== 'editorial'}>
            {(editorTab === 'editorial' || visitedEditorTabs.has('editorial')) && (
              <TabbedSectionOutlet label="Editorial" resetKey={`editorial:${series.id}`} fallback={<PageLoader />}>
                <SeriesReviewPanel series={series} />
              </TabbedSectionOutlet>
            )}
          </div>
          <div role="tabpanel" id="series-editor-autopilot" aria-labelledby={tabButtonId('series-editor', 'autopilot')} hidden={editorTab !== 'autopilot'}>
            {(editorTab === 'autopilot' || visitedEditorTabs.has('autopilot')) && (
              <TabbedSectionOutlet label="Autopilot" resetKey={`autopilot:${series.id}`} fallback={<PageLoader />}>
                <AutopilotPanel series={series} session={autopilotSession} />
              </TabbedSectionOutlet>
            )}
          </div>
          <div role="tabpanel" id="series-editor-branching" aria-labelledby={tabButtonId('series-editor', 'branching')} hidden={editorTab !== 'branching'}>
            {(editorTab === 'branching' || visitedEditorTabs.has('branching')) && (
              <TabbedSectionOutlet label="Branching" resetKey={`branching:${series.id}`} fallback={<PageLoader />}>
                <SeriesLoomsPanel series={series} />
              </TabbedSectionOutlet>
            )}
          </div>
          <div role="tabpanel" id="series-editor-issues" aria-labelledby={tabButtonId('series-editor', 'issues')} hidden={editorTab !== 'issues'}>
            <TabbedSectionOutlet label="Issues" resetKey={`issues:${series.id}`}>
              <ArcCanvas
                series={series}
                issues={issues}
                onSeriesUpdate={updateSeriesFromServer}
                onIssuesUpdate={handleIssuesUpdate}
                onFlushPending={flushPending}
                onRegisterDraftFlush={registerDraftFlush}
              />
            </TabbedSectionOutlet>
          </div>
        </section>
        {sidebarCollapsed ? (
          <div className="hidden lg:block lg:col-start-1 lg:row-start-1 overflow-hidden min-w-0" />
        ) : (
          <aside className="lg:col-start-1 lg:row-start-1 border-b lg:border-b-0 lg:border-r border-port-border bg-port-card/40 lg:overflow-y-auto">
            <BibleSidebar
              series={series}
              universes={universes}
              universesError={universesResource.error}
              universesRetry={universesResource.retry}
              patchSeries={patchSeries}
              rollbackSeries={rollbackSeries}
              onSeriesUpdate={updateSeriesFromServer}
              onFlushPending={flushPending}
              onCollapse={toggleSidebar}
            />
          </aside>
        )}

      </div>
    </PageLayout>
  );
}
