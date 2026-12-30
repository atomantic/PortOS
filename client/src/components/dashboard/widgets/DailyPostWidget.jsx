// Shows daily POST activity and configuration on the dashboard.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from '../../../lib/router/index.js';
import { Brain, ArrowRight, Compass, Target } from '../../icons';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { getPostStats, getPostConfig, getPostRecommendations } from '../../../services/apiMeatspace.js';
import { buildPostLauncherLink } from '../../../lib/returnPath.js';
import { streakGlyph } from '../../../lib/streakGlyph.js';
import { computeGoalProgress } from '../../meatspace/post/constants';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent.js';
import WidgetUnavailable from '../WidgetUnavailable.jsx';
import PostMoreOptionsLink from '../../meatspace/post/PostMoreOptionsLink.jsx';
import PostPromptShown from '../../meatspace/post/PostPromptShown.jsx';

// Stretches a link over the whole card, so a tap anywhere on it counts.
const CARD_LINK = 'rounded after:absolute after:inset-0 after:rounded-xl focus-visible:outline-hidden focus-visible:after:ring-2 focus-visible:after:ring-port-accent';

// Surfaces the daily POST cognitive self-test on the dashboard: today's
// completion status, the current practice streak, the top "what to practice
// next" recommendation, and goal progress. Until today's session is done, a tap
// on the card starts one drill. Self-fetches (the dashboardState payload doesn't carry POST data),
// mirroring DeathClockWidget.
export default function DailyPostWidget() {
  const { pathname, search, hash } = useLocation();
  const returnTo = `${pathname}${search}${hash}`;
  const [attempt, setAttempt] = useState(0);
  const [stats, setStats] = useState(null);
  const [statsWeek, setStatsWeek] = useState(null);
  const [config, setConfig] = useState(null);
  const [topRec, setTopRec] = useState(null);
  const [benchmarkDue, setBenchmarkDue] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadedForFeature, setLoadedForFeature] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const { features } = useInstanceFeatures();
  // Read the raw list rather than the hook's navigation helper: a failed or
  // still-loading feature read must hide this dashboard widget.
  const featureEnabled = features?.find((feature) => feature.id === 'post')?.enabled === true;
  const requestIdRef = useRef(0);
  const featureEnabledRef = useRef(featureEnabled);
  featureEnabledRef.current = featureEnabled;
  const hasStatsRef = useRef(false);

  const loadPostData = useCallback(({ background = false } = {}) => {
    if (!featureEnabledRef.current) return;
    const requestId = ++requestIdRef.current;
    setRefreshing(true);

    // Recommendations/config/week-stats are best-effort — a failure just hides
    // the extra rows; the streak card still renders from `stats`.
    Promise.all([
      getPostStats(undefined, { silent: true }).catch(() => null),
      getPostStats(7, { silent: true }).catch(() => null),
      getPostConfig({ silent: true }).catch(() => null),
      getPostRecommendations(1, { silent: true }).catch(() => null),
    ]).then(([data, week, cfg, recs]) => {
      if (requestIdRef.current !== requestId || !featureEnabledRef.current) return;
      if (data) {
        hasStatsRef.current = true;
        setStats(data);
        setStatsWeek(week);
        setConfig(cfg);
        setTopRec(recs?.recommendations?.[0] || null);
        setBenchmarkDue(recs?.benchmark?.due === true);
        setStale(false);
        setLoadedForFeature(true);
        setLoaded(true);
      } else if (!background) {
        hasStatsRef.current = false;
        setStats(null);
        setStatsWeek(week);
        setConfig(cfg);
        setTopRec(recs?.recommendations?.[0] || null);
        setBenchmarkDue(false);
        setStale(false);
        setLoadedForFeature(true);
        setLoaded(true);
      } else if (!hasStatsRef.current) {
        setBenchmarkDue(false);
        setStale(false);
        setLoadedForFeature(true);
        setLoaded(true);
      } else {
        setStale(true);
      }
      setRefreshing(false);
    });
  }, []);

  const refreshPostData = useCallback(() => {
    loadPostData({ background: true });
  }, [loadPostData]);

  useEffect(() => {
    if (!featureEnabled) {
      requestIdRef.current += 1;
      hasStatsRef.current = false;
      setStats(null);
      setStatsWeek(null);
      setConfig(null);
      setTopRec(null);
      setBenchmarkDue(false);
      setRefreshing(false);
      setStale(false);
      setLoadedForFeature(false);
      setLoaded(true);
      return undefined;
    }

    setLoaded(false);
    setLoadedForFeature(null);
    setStale(false);
    loadPostData({ background: false });
    return () => {
      requestIdRef.current += 1;
    };
  }, [featureEnabled, attempt, loadPostData]);

  // POST completion routes (`noteCompleted`) emit `post:completed`, while
  // `reconcile` covers tab-show / socket-reconnect refreshes on open dashboards.
  useSocketEvent('post:completed', refreshPostData, {
    enabled: featureEnabled,
    reconcile: refreshPostData,
  });

  if (!loaded || loadedForFeature !== featureEnabled || !featureEnabled) return null;

  if (!stats) return (
    <div className="bg-port-card border border-port-border rounded-xl p-4">
      <h2 className="mb-2 text-sm font-semibold text-port-text">{WORKSPACES.brainTraining.widgetTitle}</h2>
      <WidgetUnavailable onRetry={() => setAttempt(n => n + 1)} />
    </div>
  );

  const streak = stats.currentStreak ?? 0;
  const longest = stats?.longestStreak ?? 0;
  const completedToday = !!stats?.completedToday;
  const todayScore = stats?.todayScore;

  // Widget goal metrics: streak + this week's sessions (no today-minutes /
  // Morse-WPM fetch here — computeGoalProgress omits goals whose metric is
  // unavailable, so those simply don't render on the compact widget).
  const goalRows = computeGoalProgress(config?.goals, {
    currentStreak: streak,
    weekSessions: statsWeek?.sessionCount,
  }).slice(0, 2);

  return (
    <div className="relative bg-port-card border border-port-border rounded-xl p-4 h-full hover:border-port-text-muted/50 transition-colors">
      <div className="flex items-center gap-2 mb-3">
        <Brain size={16} className="text-port-text-muted" />
        <h2 className="text-sm font-semibold text-port-text">{WORKSPACES.brainTraining.widgetTitle}</h2>
        {completedToday ? (
          <span className="ml-auto px-2 py-0.5 bg-port-success/20 text-port-success text-xs rounded-full">
            Done today{typeof todayScore === 'number' ? ` · ${todayScore}%` : ''}
          </span>
        ) : (
          // Above the stretched link, and tall without making the header row taller.
          <span className="relative z-10 -my-3 -mr-2 ml-auto"><PostMoreOptionsLink from="dashboard" returnTo={returnTo} /></span>
        )}
      </div>

      {completedToday ? (
        <Link to="/post/launcher" aria-label={`Open ${WORKSPACES.brainTraining.widgetTitle}`} className={CARD_LINK} />
      ) : (
        <div className="mb-2">
          {!refreshing && !stale && <PostPromptShown surface="dashboard" />}
          <Link to={buildPostLauncherLink({ start: 'one', from: 'dashboard', returnTo })} className={`flex min-h-[44px] items-center gap-1 text-sm font-medium text-port-accent ${CARD_LINK}`}>
            One drill, about a minute <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      )}

      {/* Rest is free: after a break there is no zero to look at. */}
      {streak > 0 && <div className="flex items-center gap-3">
        <div className="text-2xl" aria-hidden="true">{streakGlyph(streak)}</div>
        <div>
          <div className="text-xl font-bold text-port-text">
            {streak} day{streak !== 1 ? 's' : ''}
          </div>
          <div className="text-xs text-port-text-muted">Current streak</div>
        </div>
        {longest > streak && (
          <div className="ml-auto text-right">
            <div className="text-sm font-semibold text-port-accent">{longest} days</div>
            <div className="text-xs text-port-text-muted">Best</div>
          </div>
        )}
        {streak === longest && (
          <div className="ml-auto px-2 py-1 bg-port-success/20 text-port-success text-xs rounded-full">
            Personal best!
          </div>
        )}
      </div>}

      {/* Top "what to practice next" recommendation (issue #2100). Before today's
          completion the card CTA starts generic `?start=one` (which need not be this
          drill), so label the preview "Suggested practice" rather than promising
          "Up next"; once done, the card opens the launcher where this rec is Up next. */}
      {topRec?.title && (
        <div className="mt-3 flex items-start gap-2 pt-3 border-t border-port-border">
          <Compass size={14} className="text-port-accent mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-medium text-port-text-muted">
              {completedToday ? 'Up next' : 'Suggested practice'}
            </div>
            <div className="text-sm text-port-text truncate">{topRec.title}</div>
          </div>
        </div>
      )}

      {/* Goal progress chips (issue #2100) — only goals with a known metric. */}
      {goalRows.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {goalRows.map(g => (
            <span key={g.key} className={g.met ? 'text-port-success' : 'text-port-text-muted'}>
              {g.label}: <span className="font-mono">{g.current}/{g.target}</span>
            </span>
          ))}
        </div>
      )}

      {benchmarkDue && !refreshing && !stale && (
        <div className="relative z-10 mt-2 flex items-center">
          <Link
            to={buildPostLauncherLink({ start: 'benchmark', from: 'dashboard', returnTo })}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded text-xs font-medium text-port-text-muted hover:text-port-text hover:underline"
          >
            <Target size={13} aria-hidden="true" />
            Benchmark due
          </Link>
        </div>
      )}
    </div>
  );
}
