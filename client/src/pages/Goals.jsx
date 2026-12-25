import { useEffect, Suspense } from 'react';
import { useParams, useNavigate } from '../lib/router/index.js';
import { Activity, Target, TreePine, List } from '../components/icons';
import { getGoalsTree } from '../services/apiGoals.js';
import MortalLoomBanner from '../components/MortalLoomBanner';
import PageHeader from '../components/PageHeader';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import { useSocketResource } from '../hooks/useSocketResource';
import { useValidTab } from '../hooks/useValidTab';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { plural } from '../lib/formatters';
import { restingGoalLabel } from '../components/goals/goalConstants';
import { lazyWithReload } from '../lib/lazyWithReload';

const GOALS_EVENTS = ['goals:changed'];
const fetchGoalsTree = ({ signal }) => getGoalsTree({ signal, silent: true });

const GoalsListView = lazyWithReload(() => import('../components/goals/GoalsListView'));
const GoalsTreeView = lazyWithReload(() => import('../components/goals/GoalsTreeView'));
const GoalsLongevityView = lazyWithReload(() => import('../components/goals/GoalsLongevityView'));

// Icon per tab id. The manifest (`tabGroup: 'goals'`) owns id/label/order —
// this page owns only how each tab looks; the short page-local labels
// ("List"/"Tree"/"Longevity" vs. the manifest's "Goals"/"Goals Tree"/"Longevity")
// come from the manifest's `tabLabel`. Throws at import time on drift.
const TAB_PRESENTATION = {
  list: { icon: List },
  tree: { icon: TreePine },
  longevity: { icon: Activity },
};

export const TABS = buildPageNavTabs(getPageNavTabs('goals'), TAB_PRESENTATION, 'Goals');

// A goal without a status counts as active.
const goalCount = (goals = []) => {
  const active = goals.filter(goal => !restingGoalLabel(goal)).length;
  return active === goals.length ? plural(active, 'active goal') : `${active} active of ${plural(goals.length, 'goal')}`;
};

export default function Goals() {
  const { tab: rawTab, goalId } = useParams();
  const tab = useValidTab(TABS, 'list');
  const navigate = useNavigate();
  const { data, loading, error, refetch } = useSocketResource(fetchGoalsTree, { events: GOALS_EVENTS });

  useEffect(() => {
    // `tab !== rawTab` only when the param failed validation and fell back.
    if (rawTab && rawTab !== tab) {
      navigate('/goals/list', { replace: true });
    }
  }, [rawTab, tab, navigate]);

  const handleTabChange = (tabId) => {
    navigate(goalId && tabId !== 'longevity' ? `/goals/${tabId}/${encodeURIComponent(goalId)}` : `/goals/${tabId}`, { replace: true });
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <MortalLoomBanner section="Goals" />

      <PageHeader
        icon={Target}
        title="Goals"
        className="bg-port-card"
        actions={(
          <>
            {data && (
              <span className="text-xs sm:text-sm text-port-text-muted">
                {goalCount(data.flat)}
              </span>
            )}
            <TabPills
              tabs={TABS}
              activeTab={tab}
              onChange={handleTabChange}
              variant="pills"
              size="sm"
              ariaLabel="Goals views"
              controlsIdPrefix="goals-panel"
            />
          </>
        )}
      />

      {data && error && (
        <ListLoadError what="updated goals" error={error} onRetry={refetch} className="mx-3 my-2 shrink-0" />
      )}

      {/* Content */}
      <TabPanel prefix="goals-panel" tabId={tab} className="flex-1 min-h-0 overflow-hidden">
        {tab === 'longevity' ? (
          <Suspense fallback={<PageSkeleton header="none" label="Loading longevity" fullHeight cards={2} sidebar={false} />}>
            <GoalsLongevityView onRefresh={refetch} />
          </Suspense>
        ) : loading ? (
          <PageSkeleton header="none" label="Loading goals" fullHeight cards={4} sidebar={false} />
        ) : !data && error ? (
          <LoadFailedState title="Could not load goals" hint={error.message} onRetry={refetch} />
        ) : tab === 'list' ? (
          <Suspense fallback={<PageSkeleton header="none" label="Loading goal list" cards={4} sidebar={false} />}>
            <GoalsListView data={data} onRefresh={refetch} selectedGoalId={goalId} />
          </Suspense>
        ) : (
          // Same reserved shape the page's own load branch uses above — the tree
          // chunk arriving late shouldn't look different from the data arriving
          // late (#4147).
          <Suspense fallback={<PageSkeleton header="none" label="Loading goal tree" fullHeight cards={4} sidebar={false} />}>
            <GoalsTreeView data={data} onRefresh={refetch} selectedGoalId={goalId} />
          </Suspense>
        )}
      </TabPanel>
    </div>
  );
}
