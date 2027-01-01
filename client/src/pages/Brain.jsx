import { useCallback, useEffect, useState, Suspense } from 'react';
import { lazyWithReload } from '../lib/lazyWithReload';
import { getBrainSummary, getBrainSettings } from '../services/apiBrain.js';
import {Brain as BrainIcon} from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import SectionErrorBoundary from '../components/SectionErrorBoundary';
import PageHeader from '../components/PageHeader';
import GroupedRouteTabsHeader from '../components/ui/GroupedRouteTabsHeader';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { buildPageNavGroups } from '../lib/pageNavTabs.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { useValidTab } from '../hooks/useValidTab';
import { sameJsonShape } from '../lib/sameJsonShape';

import { TABS, FULL_BLEED_TAB_IDS } from '../components/brain/constants';

const TAB_LOADERS = {
  inbox: () => import('../components/brain/tabs/InboxTab'),
  links: () => import('../components/brain/tabs/LinksTab'),
  memory: () => import('../components/brain/tabs/MemoryTab'),
  meditation: () => import('../components/brain/tabs/MeditationTab'),
  ideas: () => import('../components/brain/tabs/IdeasTab'),
  question: () => import('../components/brain/tabs/QuestionTab'),
  research: () => import('../components/brain/tabs/ResearchTab'),
  feeds: () => import('../components/brain/tabs/FeedsTab'),
  trust: () => import('../components/brain/tabs/TrustTab'),
  notes: () => import('../components/brain/tabs/NotesTab'),
  'daily-log': () => import('../components/brain/tabs/DailyLogTab'),
  config: () => import('../components/brain/tabs/ConfigTab'),
  import: () => import('../components/brain/tabs/ImportTab'),
  graph: () => import('../components/brain/tabs/BrainGraph'),
  spotify: () => import('../components/brain/tabs/SpotifyTab'),
  youtube: () => import('../components/brain/tabs/YoutubeTab'),
  threads: () => import('../components/brain/tabs/ThreadsTab'),
};

// Lazy-load tab bodies so opening one tab doesn't pull in all ten. BrainGraph in
// particular drags in the three.js stack, so it must stay out of the eager set.
const InboxTab = lazyWithReload(TAB_LOADERS.inbox);
const LinksTab = lazyWithReload(TAB_LOADERS.links);
const MemoryTab = lazyWithReload(TAB_LOADERS.memory);
const MeditationTab = lazyWithReload(TAB_LOADERS.meditation);
const IdeasTab = lazyWithReload(TAB_LOADERS.ideas);
const QuestionTab = lazyWithReload(TAB_LOADERS.question);
const ResearchTab = lazyWithReload(TAB_LOADERS.research);
const FeedsTab = lazyWithReload(TAB_LOADERS.feeds);
const TrustTab = lazyWithReload(TAB_LOADERS.trust);
const NotesTab = lazyWithReload(TAB_LOADERS.notes);
const DailyLogTab = lazyWithReload(TAB_LOADERS['daily-log']);
const ConfigTab = lazyWithReload(TAB_LOADERS.config);
const ImportTab = lazyWithReload(TAB_LOADERS.import);
const BrainGraph = lazyWithReload(TAB_LOADERS.graph);
const SpotifyTab = lazyWithReload(TAB_LOADERS.spotify);
const YoutubeTab = lazyWithReload(TAB_LOADERS.youtube);
const ThreadsTab = lazyWithReload(TAB_LOADERS.threads);

const BRAIN_EVENTS = ['brain:changed'];

// `tab` names the tab of a route that has no `:tab` segment (/brain/research/:reportId).
export default function Brain({ tab }) {
  const urlTab = useValidTab(TABS, 'inbox');
  const activeTab = tab ?? urlTab;
  const { isFeatureEnabled } = useInstanceFeatures();
  const navGroups = buildPageNavGroups(TABS, isFeatureEnabled);
  // Start downloading the active tab chunk while summary/settings load.
  useEffect(() => {
    TAB_LOADERS[activeTab]?.().catch(() => {});
  }, [activeTab]);
  // Full-bleed tabs own their internal scroll and fill height, so the shared
  // wrapper must NOT add padding or a second scrollbar (issue #1177). The set
  // is derived from the TABS registry so it can't drift from the tab list.
  const fullBleed = FULL_BLEED_TAB_IDS.has(activeTab);

  // Preserve the last good snapshot when a reconciliation read fails.
  const fetchData = useCallback(async () => {
    const [summary, settings] = await Promise.all([
      getBrainSummary({ silent: true }),
      getBrainSettings({ silent: true })
    ]);
    return { summary, settings };
  }, []);

  const { data, loading, error, refetch } = useSocketResource(fetchData, {
    events: BRAIN_EVENTS,
    compare: sameJsonShape,
  });
  const summary = data?.summary ?? null;
  const settings = data?.settings ?? null;

  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    await refetch();
    setRetrying(false);
  };

  const renderTabContent = () => {
    switch (activeTab) {
      case 'inbox':
        return <InboxTab onRefresh={refetch} settings={settings} />;
      case 'threads':
        return <ThreadsTab />;
      case 'links':
        return <LinksTab onRefresh={refetch} />;
      case 'meditation':
        return <MeditationTab />;
      case 'memory':
        return <MemoryTab onRefresh={refetch} />;
      case 'ideas':
        return <IdeasTab onRefresh={refetch} />;
      case 'notes':
        return <NotesTab onRefresh={refetch} />;
      case 'daily-log':
        return <DailyLogTab />;
      case 'graph':
        return <BrainGraph />;
      case 'question':
        return <QuestionTab />;
      case 'research':
        return <ResearchTab />;
      case 'feeds':
        return <FeedsTab onRefresh={refetch} />;
      case 'trust':
        return <TrustTab />;
      case 'import':
        return <ImportTab />;
      case 'spotify':
        return <SpotifyTab />;
      case 'youtube':
        return <YoutubeTab />;
      case 'config':
        return <ConfigTab onRefresh={refetch} />;
      default:
        return <InboxTab onRefresh={refetch} settings={settings} />;
    }
  };

  if (loading && activeTab !== 'inbox') {
    return (
      <PageSkeleton
        header="bar"
        label="Loading brain"
        fullHeight
        // Full-bleed tabs render edge to edge; padding them shifts the body on load.
        padded={!fullBleed}
        titleWidthClass="w-28"
        showSubtitle
        tabs={TABS.length}
        cards={3}
        sidebar={false}
      />
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      <PageHeader
        icon={BrainIcon}
        title="Brain"
        subtitle="Second brain for capturing and organizing thoughts"
        actions={error != null ? (
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs sm:text-sm">
            <span className="text-port-error">Brain summary unavailable</span>
            <button
              type="button"
              onClick={retry}
              disabled={retrying}
              className="port-btn port-btn-primary"
            >
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        ) : loading && !summary ? (
          <span role="status" className="text-xs text-gray-500">Loading Brain summary</span>
        ) : summary && (
          // Quick stats — wrap on small screens; only "needs review" stays loud
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:text-sm">
            {summary.needsReview > 0 && (
              <span className="px-2 py-0.5 rounded bg-port-warning/20 text-port-warning">
                {summary.needsReview} needs review
              </span>
            )}
            <span className="text-gray-500">
              {summary.counts?.links || 0} links
            </span>
            <span className="text-gray-500">
              {summary.counts?.projects || 0} projects
            </span>
            <span className="hidden sm:inline text-gray-500">
              {summary.counts?.people || 0} people
            </span>
          </div>
        )}
      />

      <GroupedRouteTabsHeader
        groups={navGroups}
        activeTab={activeTab}
        ariaLabel="Brain sections"
      />

      {/* Tab content — full-bleed tabs own their own scroll and fill height;
          document-style tabs scroll inside a padded wrapper. */}
      <div className={`flex-1 min-h-0 ${fullBleed ? 'overflow-hidden' : 'overflow-auto p-3 sm:p-4'}`}>
        {/* The lazy tab chunk lands in a region the page has already sized, so
            reserve that region's card stack rather than centering a spinner in
            it (#4147). Mirror the wrapper: a document-style tab is padded by the
            wrapper already, a full-bleed one isn't, so the skeleton pads itself
            there instead of running its cards into the edges. */}
        <SectionErrorBoundary
          variant="panel"
          label={TABS.find(({ id }) => id === activeTab)?.label || activeTab}
          resetKey={activeTab}
        >
          <Suspense fallback={<PageSkeleton header="none" label="Loading brain section" cards={3} sidebar={false} padded={fullBleed} />}>
            {renderTabContent()}
          </Suspense>
        </SectionErrorBoundary>
      </div>
    </div>
  );
}
