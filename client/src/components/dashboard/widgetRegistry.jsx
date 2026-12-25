import { lazyWithReload } from '../../lib/lazyWithReload';
import { WORKSPACES } from '../../../../server/lib/ui/copyGlossary.js';

// Widgets are lazy-loaded so a layout only downloads the widgets it actually
// uses. The Dashboard render path wraps each <Component> in <Suspense> with a
// per-cell skeleton so a slow widget can't stall sibling cells in the grid.
const BackupWidget          = lazyWithReload(() => import('./widgets/BackupWidget'));
const NetworkExposureWidget = lazyWithReload(() => import('./widgets/NetworkExposureWidget'));
const SystemHealthWidget    = lazyWithReload(() => import('./widgets/SystemHealthWidget'));
const CosDashboardWidget    = lazyWithReload(() => import('./widgets/CosDashboardWidget'));
const GoalProgressWidget    = lazyWithReload(() => import('./widgets/GoalProgressWidget'));
const UpcomingTasksWidget   = lazyWithReload(() => import('./widgets/UpcomingTasksWidget'));
const DecisionLogWidget     = lazyWithReload(() => import('./widgets/DecisionLogWidget'));
const DeathClockWidget      = lazyWithReload(() => import('./widgets/DeathClockWidget'));
const DailyPostWidget       = lazyWithReload(() => import('./widgets/DailyPostWidget'));
const TribeCareWidget       = lazyWithReload(() => import('./widgets/TribeCareWidget'));
const ProactiveAlertsWidget = lazyWithReload(() => import('./widgets/ProactiveAlertsWidget'));
const QuickBrainCapture     = lazyWithReload(() => import('./widgets/QuickBrainCapture'));
const QuickIdeaCapture      = lazyWithReload(() => import('./widgets/QuickIdeaCapture'));
const QuickImagePrompt      = lazyWithReload(() => import('./widgets/QuickImagePrompt'));
const QuickTaskWidget       = lazyWithReload(() => import('./widgets/QuickTaskWidget'));
const ReviewHubCard         = lazyWithReload(() => import('./widgets/ReviewHubCard'));
const WhileAwayWidget        = lazyWithReload(() => import('./widgets/WhileAwayWidget'));
const AppsGridWidget        = lazyWithReload(() => import('./builtins/AppsGridWidget'));
const QuickStatsWidget      = lazyWithReload(() => import('./builtins/QuickStatsWidget'));
const FeedsWidget           = lazyWithReload(() => import('./builtins/FeedsWidget'));
const MeatSpaceStreakWidget = lazyWithReload(() => import('./builtins/MeatSpaceStreakWidget'));
const AutoFixMetricsWidget  = lazyWithReload(() => import('./builtins/AutoFixMetricsWidget'));
const TodayAgendaWidget     = lazyWithReload(() => import('./builtins/TodayAgendaWidget'));
const OnThisDayWidget       = lazyWithReload(() => import('./builtins/OnThisDayWidget'));
const OpenThreadsWidget     = lazyWithReload(() => import('./builtins/OpenThreadsWidget'));
const CreativeInProgressWidget = lazyWithReload(() => import('./widgets/CreativeInProgressWidget'));
const ActiveProcessingWidget = lazyWithReload(() => import('./ActiveProcessingWidget'));
const DailyActionsWidget   = lazyWithReload(() => import('./widgets/DailyActionsWidget'));

// Each entry: { id, label, Component, width, defaultH?, feature?, domain?, needs?, gate?, hidden? }.
// An optional `feature` must be enabled before the widget or its streams load.
// An optional `domain` (matching `NAV_DOMAIN_IDS`) filters widget visibility and
// dashboard streams when that sidebar navigation domain is hidden.
// `needs` names the dashboardState streams the widget (or its gate) reads; the
// page fetches only the streams a layout's widgets need and passes
// `dashboardState` only to widgets that declare one, so a self-fetching widget
// is not re-rendered as each unrelated stream lands.
// `gate(state) => bool` skips the widget when it has nothing useful to show.
// The Apps tile waits for its first read before rendering so a slow response
// cannot flash the empty-state CTA over an existing installation. It still
// renders its own empty-state CTA after a successful empty response.
//
// `defaultH` is the row count (each row ≈ 80px) used when a widget is first
// auto-placed into a grid. It is a STARTING size, not the rendered height:
// dashboard cells measure their content and float up (see DashboardGrid), so
// this only has to be in the right ballpark for the first paint.
export const WIDGETS = [
  { id: 'actions',           label: 'Actions',                Component: ReviewHubCard,          width: 'full',    defaultH: 4 },
  { id: 'daily-actions',      label: 'Today\'s Actions',        Component: DailyActionsWidget,      width: 'full',    defaultH: 4 },
  { id: 'quick-brain',       label: 'Quick Brain Capture',   Component: QuickBrainCapture,      width: 'half',    defaultH: 4, domain: 'brain' },
  { id: 'quick-idea',        label: 'Quick Idea (Catalog)',  Component: QuickIdeaCapture,       width: 'half',    defaultH: 4, domain: 'create' },
  { id: 'quick-image',       label: 'Quick Image Prompt',    Component: QuickImagePrompt,       width: 'half',    defaultH: 6, domain: 'create' },
  { id: 'quick-task',        label: 'Quick Task',            Component: QuickTaskWidget,        width: 'half',    defaultH: 5, domain: 'cos' },
  { id: 'apps',              label: 'Apps Grid',             Component: AppsGridWidget,         width: 'full',    needs: ['apps'], defaultH: 5, gate: (s) => s.appsLoading === false },
  { id: 'cos',               label: 'Chief of Staff',        Component: CosDashboardWidget,     width: 'third',   defaultH: 6, domain: 'cos' },
  { id: 'goal-progress',     label: 'Goal Progress',         Component: GoalProgressWidget,     width: 'third',   defaultH: 5 },
  { id: 'upcoming-tasks',    label: 'Upcoming Tasks',        Component: UpcomingTasksWidget,    width: 'third',   defaultH: 5, domain: 'cos' },
  { id: 'proactive-alerts',  label: 'Proactive Alerts',      Component: ProactiveAlertsWidget,  width: 'quarter', defaultH: 4 },
  // Hidden legacy alias for `actions` so saved layouts keep rendering ReviewHubCard without duplicate picker items.
  { id: 'review-hub',        label: 'Review Hub',            Component: ReviewHubCard,          width: 'quarter', defaultH: 4, hidden: true },
  { id: 'while-away',        label: 'While You Were Away',   Component: WhileAwayWidget,        width: 'third',   defaultH: 5, domain: 'cos' },
  { id: 'system-health',     label: 'System Health',         Component: SystemHealthWidget,     width: 'quarter', needs: ['health'], defaultH: 8 },
  { id: 'network-exposure',  label: 'Network Exposure',      Component: NetworkExposureWidget,  width: 'quarter', defaultH: 5 },
  { id: 'backup',            label: 'Backup',                Component: BackupWidget,           width: 'quarter', defaultH: 5 },
  { id: 'death-clock',       label: WORKSPACES.health.widgetTitle, Component: DeathClockWidget, width: 'quarter', defaultH: 4, feature: 'health', domain: 'health' },
  { id: 'daily-post',        label: WORKSPACES.brainTraining.widgetTitle, Component: DailyPostWidget, width: 'quarter', defaultH: 3, feature: 'post', domain: 'brain-training' },
  { id: 'tribe-care',        label: 'Tribe Care',            Component: TribeCareWidget,        width: 'quarter', domain: 'brain', needs: ['tribeCare'], defaultH: 4, gate: (s) => !!s.tribeCare?.hasPeople },
  { id: 'quick-stats',       label: 'Quick Stats',           Component: QuickStatsWidget,       width: 'quarter', needs: ['apps'], defaultH: 3, gate: (s) => s.apps.length > 0 || !!s.appsError },
  { id: 'decision-log',      label: 'Decision Log',          Component: DecisionLogWidget,      width: 'quarter', defaultH: 4, domain: 'cos' },
  { id: 'feeds',             label: 'Feeds Digest',          Component: FeedsWidget,            width: 'quarter', domain: 'brain', needs: ['feeds'], defaultH: 4, gate: (s) => (s.feeds?.totalFeeds ?? 0) > 0 },
  { id: 'meatspace-streak',  label: 'Health Logging Streak', Component: MeatSpaceStreakWidget,  width: 'third',   feature: 'health', domain: 'health', needs: ['meatspaceLogging'], defaultH: 4, gate: (s) => (s.meatspaceLogging?.totalLogged ?? 0) > 0 },
  { id: 'today-agenda',      label: 'Today\'s Agenda',       Component: TodayAgendaWidget,      width: 'third',   domain: 'calendar', needs: ['calendarAgenda'], defaultH: 4, gate: (s) => (s.calendarAgenda?.accountCount ?? 0) > 0 },
  { id: 'on-this-day',       label: 'On This Day',           Component: OnThisDayWidget,        width: 'third',   domain: 'brain', needs: ['brainOnThisDay'], defaultH: 4, gate: (s) => (s.brainOnThisDay?.total ?? 0) > 0 },
  { id: 'open-threads',      label: 'Open Threads',          Component: OpenThreadsWidget,      width: 'third',   defaultH: 4, domain: 'brain' },
  { id: 'autofix-metrics',   label: 'Auto-Fix Telemetry',    Component: AutoFixMetricsWidget,   width: 'quarter', defaultH: 5, domain: 'cos' },
  { id: 'creative-in-progress', label: 'Continue (creative projects)', Component: CreativeInProgressWidget, width: 'full', defaultH: 9, domain: 'create' },
  { id: 'active-processing', label: 'Active Processing',     Component: ActiveProcessingWidget, width: 'half',    defaultH: 5 },
];

export const WIDGETS_BY_ID = Object.fromEntries(WIDGETS.map((w) => [w.id, w]));

// Local fallback used when the layouts endpoint is unreachable. Keeps the
// dashboard usable during a transient server outage instead of rendering a
// blank page. Intentionally minimal — the full built-ins live server-side.
export const FALLBACK_LAYOUT = Object.freeze({
  id: '_fallback',
  name: 'Default (offline)',
  builtIn: true,
  widgets: ['apps', 'cos', 'upcoming-tasks', 'system-health'],
});

// Width keyword → 12-column grid units. Used when synthesizing a default
// grid for a layout that hasn't been positionally edited yet.
export const WIDTH_TO_COLS = {
  full:    12,
  half:    6,
  third:   4,
  quarter: 3,
};

export const GRID_COLS = 12;
export const GRID_DEFAULT_H = 4;
