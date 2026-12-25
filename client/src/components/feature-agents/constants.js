import { LayoutDashboard, Settings, Play, GitBranch, Terminal } from '../icons';
import { describeCron } from '../../lib/cronHelpers';
export { timeAgo } from '../../lib/formatters';

export const TABS = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'config', label: 'Config', icon: Settings },
  { id: 'runs', label: 'Runs', icon: Play },
  { id: 'output', label: 'Output', icon: Terminal },
  { id: 'git', label: 'Git', icon: GitBranch }
];

export const AUTONOMY_OPTIONS = [
  { value: 'scheduled', label: 'Scheduled - Runs on its schedule' },
  { value: 'standby', label: 'Standby - Only when triggered' },
];

export const PRIORITY_OPTIONS = [
  { value: 'LOW', label: 'Low' },
  { value: 'MEDIUM', label: 'Medium' },
  { value: 'HIGH', label: 'High' },
  { value: 'CRITICAL', label: 'Critical' },
];

export const STATUS_COLORS = {
  draft: 'text-port-text-muted',
  active: 'text-port-success',
  paused: 'text-port-warning'
};

export const STATUS_BG = {
  draft: 'bg-port-border/50',
  active: 'bg-port-success/10',
  paused: 'bg-port-warning/10'
};

export const PRIORITY_COLORS = {
  LOW: 'text-port-text-muted',
  MEDIUM: 'text-port-accent',
  HIGH: 'text-port-warning',
  CRITICAL: 'text-port-error'
};

const SCHEDULE_LABELS = {
  continuous: 'Continuous',
  interval: 'Interval',
  cron: 'Calendar schedule',
};

function formatContinuousSchedule(pauseBetweenRunsMs) {
  if (typeof pauseBetweenRunsMs !== 'number' || !Number.isFinite(pauseBetweenRunsMs) || pauseBetweenRunsMs < 0) {
    return SCHEDULE_LABELS.continuous;
  }
  if (pauseBetweenRunsMs === 0) return 'Continuous (no delay)';
  if (pauseBetweenRunsMs % 60000 === 0) return `Continuous (${pauseBetweenRunsMs / 60000}m delay)`;
  return `Continuous (${Math.round(pauseBetweenRunsMs / 1000)}s delay)`;
}

export function describeFeatureAgentSchedule(schedule) {
  const { mode, cronExpression, timezone, quietHours, pauseBetweenRunsMs } = schedule ?? {};
  const segments = [mode === 'cron' && cronExpression
    ? describeCron(cronExpression) || cronExpression
    : mode === 'continuous' || !mode
      ? formatContinuousSchedule(pauseBetweenRunsMs)
      : SCHEDULE_LABELS[mode] || SCHEDULE_LABELS.continuous];
  if (timezone && (mode === 'cron' || quietHours?.length)) segments.push(timezone);
  if (quietHours?.length === 1) {
    const [{ start, end }] = quietHours;
    segments.push(`Quiet ${start}–${end}`);
  } else if (quietHours?.length > 1) {
    segments.push(`${quietHours.length} quiet windows`);
  }
  return segments.join(' · ');
}

export const AUTONOMY_LABELS = {
  standby: 'Standby',
  assistant: 'Scheduled',
  manager: 'Scheduled',
  yolo: 'Scheduled'
};
