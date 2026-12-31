// Shows goal completion and progress on the dashboard.

import ProgressBar from '../../ui/ProgressBar.jsx';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from '../../../lib/router/index.js';
import { ChevronRight, AlertTriangle, Target } from '../../icons';
import { getGoals } from '../../../services/apiGoals.js';
import { getPostStats } from '../../../services/apiMeatspace.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { useTimeTick } from '../../../hooks/useTimeTick';
import useUserTimezone from '../../../hooks/useUserTimezone.js';
import { equalListByKeys } from '../../../lib/compareHelpers';
import { dayKeyInTimezone } from '../../../lib/timezone.js';
import { goalStall, STALL_DAYS } from '../../../../../server/lib/goalTimeline.js';
import { CATEGORY_CONFIG, GOAL_TYPE_CONFIG, GOALS_LIST_PATH, GOAL_AREA_ICONS, goalDetailPath } from '../../goals/goalConstants';
import { getGoalFeatureAreas } from '../../../lib/goalFeatureMap.js';
import { buildPostLauncherLink } from '../../../lib/returnPath.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import PostPromptShown from '../../meatspace/post/PostPromptShown.jsx';

const RESOURCE_EVENTS = ['goals:changed'];

const HORIZON_LABELS = {
  '1-year': '1Y', '3-year': '3Y', '5-year': '5Y',
  '10-year': '10Y', '20-year': '20Y', 'lifetime': 'Life'
};

const GoalProgressWidget = memo(function GoalProgressWidget() {
  const { pathname, search } = useLocation();
  const returnTo = `${pathname}${search}`;
  // Let errors throw — `useSocketResource` preserves the last-good goal set on
  // transient failures rather than wiping the widget.
  const { data: goalsData, loading } = useSocketResource(
    () => getGoals({ silent: true }),
    {
      events: RESOURCE_EVENTS,
      // Goal invalidations can leave the rendered values unchanged. Skip the re-render (and the
      // useMemo recompute that re-derives stalled goals + avg progress) when
      // the goal set and every rendered/derived per-goal field are unchanged.
      // Covers: title, category, horizon, goalType (rendered as labels/icons),
      // progress (bar + % label), status + parentId + urgency (filter/sort
      // inputs), and the last update and stall time that drive
      // `daysSinceUpdate` / `isStalled` (a backfilled or corrected history
      // entry or check-in changes them without changing array length).
      compare: (prev, next) => prev != null && equalListByKeys(prev.goals, next.goals, [
        'id', 'title', 'category', 'horizon', 'goalType', 'progress',
        'status', 'parentId', 'urgency', (goal) => goalStall(goal).lastUpdate, (goal) => goalStall(goal).stalledAt,
        // Related-page links are rendered per goal, so a changed override must re-render.
        (goal) => (goal.featureAreas || []).join(','),
      ]),
    },
  );

  // Tick hourly so `daysSinceUpdate` / `isStalled` derivations cross the
  // 14-day stall boundary without waiting for an unrelated payload change to
  // re-render. Day-level precision doesn't need a per-minute tick.
  const tick = useTimeTick(3600000);

  // Dashboard widgets fail closed on an unreadable feature list: a gated page
  // link stays hidden rather than pointing at a feature this install does not run.
  const { features } = useInstanceFeatures();
  const isFeatureEnabled = useCallback((featureId) => (
    !featureId
    || (Array.isArray(features) && features.some((feature) => feature.id === featureId && feature.enabled === true))
  ), [features]);

  const { goals, stalledCount, avgProgress } = useMemo(() => {
    if (!goalsData?.goals?.length) return { goals: [], stalledCount: 0, avgProgress: 0 };

    const topLevel = goalsData.goals
      .filter(g => !g.parentId && g.status === 'active')
      .sort((a, b) => (b.urgency || 0) - (a.urgency || 0))
      .map(g => {
        const { lastUpdate, stalledAt } = goalStall(g);
        return {
          ...g,
          daysSinceUpdate: Math.floor((Date.now() - Date.parse(lastUpdate)) / 86400000),
          isStalled: stalledAt !== null && stalledAt <= Date.now(),
        };
      });

    return {
      goals: topLevel,
      stalledCount: topLevel.filter(g => g.isStalled).length,
      avgProgress: topLevel.length ? Math.round(topLevel.reduce((sum, g) => sum + (g.progress || 0), 0) / topLevel.length) : 0
    };
    // `tick` is in the dep array on purpose — when the wall-clock hour rolls
    // over the derivation re-runs so a goal can cross the stall threshold
    // without needing a new resource snapshot.
  }, [goalsData, tick]);

  const hasPostGoal = useMemo(() => (
    !loading
    && isFeatureEnabled('post')
    && goals.some((goal) => getGoalFeatureAreas(goal, isFeatureEnabled).some((area) => area.area === 'post'))
  ), [loading, goals, isFeatureEnabled]);

  // Sentinel: `null` while loading or when stats cannot be read so POST
  // impressions fail closed rather than inflating on completed or errored days.
  const [postCompletedToday, setPostCompletedToday] = useState(null);
  const postStatsRequestIdRef = useRef(0);
  // Match the server's configured-timezone POST day contract (#2681) so a
  // remote/travel browser rolls over at the user's configured midnight rather
  // than browser-local midnight. `useUserTimezone` starts on the browser zone
  // and settles to the configured zone (or UTC on invalid config / browser
  // fallback on settings failure); if the settled day differs, the effect
  // re-fetches cleanly behind `postStatsRequestIdRef`.
  const userTimezone = useUserTimezone();
  const postDayKey = dayKeyInTimezone(userTimezone, new Date(tick));

  const refreshPostStatus = useCallback(() => {
    const requestId = ++postStatsRequestIdRef.current;
    // Fail closed immediately on invalidation so a hidden goal card becoming
    // visible during a refresh cannot report a stale 'shown' impression.
    setPostCompletedToday(null);
    getPostStats(undefined, { silent: true })
      .then((stats) => {
        if (postStatsRequestIdRef.current !== requestId) return;
        setPostCompletedToday(typeof stats?.completedToday === 'boolean' ? stats.completedToday : null);
      })
      .catch(() => {
        if (postStatsRequestIdRef.current !== requestId) return;
        setPostCompletedToday(null);
      });
  }, []);

  useEffect(() => {
    if (!hasPostGoal) {
      postStatsRequestIdRef.current += 1;
      setPostCompletedToday(null);
      return undefined;
    }
    refreshPostStatus();
    return () => {
      postStatsRequestIdRef.current += 1;
    };
  }, [hasPostGoal, postDayKey, refreshPostStatus]);

  // POST completion routes (`noteCompleted`) emit `post:completed`, avoiding
  // refetches on unrelated CoS/review queue changes, while `reconcile` covers
  // tab-show / socket-reconnect refreshes on open dashboards.
  useSocketEvent('post:completed', refreshPostStatus, {
    enabled: hasPostGoal,
    reconcile: refreshPostStatus,
  });

  if (loading || !goals.length) return null;

  return (
    <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <Target className="w-6 h-6 text-port-accent" aria-hidden="true" />
          <div>
            <h2 className="text-lg font-semibold text-white">Goals</h2>
            <p className="text-sm text-gray-500">
              {goals.length} active &middot; {avgProgress}% avg
            </p>
          </div>
        </div>
        <Link
          to={GOALS_LIST_PATH}
          className="flex items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors min-h-[40px] px-2"
        >
          <span className="@max-xs:sr-only">View All</span>
          <ChevronRight size={16} />
        </Link>
      </div>

      <div className="space-y-3">
        {goals.map((goal) => {
          const cat = CATEGORY_CONFIG[goal.category] || CATEGORY_CONFIG.mastery;
          const CatIcon = cat.icon;
          const areas = getGoalFeatureAreas(goal, isFeatureEnabled);

          return (
            <div key={goal.id} className="space-y-1.5">
              <Link to={goalDetailPath(goal.id)} className="block group">
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <CatIcon size={14} className={`shrink-0 ${cat.color}`} aria-hidden="true" />
                    {goal.goalType && goal.goalType !== 'standard' && (
                      <span className={`shrink-0 text-[10px] px-1 py-0.5 rounded ${GOAL_TYPE_CONFIG[goal.goalType]?.bg} ${GOAL_TYPE_CONFIG[goal.goalType]?.color}`}>
                        {GOAL_TYPE_CONFIG[goal.goalType]?.label}
                      </span>
                    )}
                    <span className="text-sm font-medium text-gray-300 truncate group-hover:text-white transition-colors">
                      {goal.title}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-2">
                    {goal.isStalled && (
                      <AlertTriangle size={12} className="text-port-warning" title={`No update in ${goal.daysSinceUpdate}d`} />
                    )}
                    <span className="text-xs text-gray-600">{HORIZON_LABELS[goal.horizon] || goal.horizon}</span>
                    <span className="text-xs font-medium text-gray-400">{goal.progress || 0}%</span>
                  </div>
                </div>
                <ProgressBar
                  percent={goal.progress || 0}
                  label={`${goal.title} progress`}
                  valueText={`${goal.progress || 0}%`}
                  track="border"
                  duration={500}
                />
              </Link>
              {areas.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {areas.map((area) => {
                    const Icon = GOAL_AREA_ICONS[area.icon] || Target;
                    const to = area.area === 'post'
                      ? buildPostLauncherLink({ from: 'dashboard', returnTo })
                      : area.to;
                    const link = (
                      <Link
                        key={area.area}
                        to={to}
                        className="inline-flex items-center gap-1 px-2 py-0.5 pointer-coarse:min-h-11 pointer-coarse:px-3 rounded-full bg-port-accent/15 text-port-accent text-xs hover:bg-port-accent/25 transition-colors"
                      >
                        <Icon size={11} aria-hidden="true" />
                        {area.label}
                      </Link>
                    );
                    if (area.area === 'post' && postCompletedToday === false) {
                      return (
                        <Fragment key={area.area}>
                          <PostPromptShown surface="dashboard" />
                          {link}
                        </Fragment>
                      );
                    }
                    return link;
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {stalledCount > 0 && (
        <div className="mt-4 pt-3 border-t border-port-border">
          <div className="flex items-center gap-1.5 text-xs text-port-warning">
            <AlertTriangle size={12} />
            <span>{stalledCount} goal{stalledCount !== 1 ? 's' : ''} stalled ({STALL_DAYS}+ days without an update)</span>
          </div>
        </div>
      )}
    </div>
  );
});

export default GoalProgressWidget;
