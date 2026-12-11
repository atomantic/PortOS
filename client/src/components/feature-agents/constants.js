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
  { value: 'standby', label: 'Standby - Only when triggered' },
  { value: 'assistant', label: 'Assistant - Follows instructions closely' },
  { value: 'manager', label: 'Manager - Makes independent decisions' },
  { value: 'yolo', label: 'YOLO - Full autonomy' },
];

export const PRIORITY_OPTIONS = [
  { value: 'LOW', label: 'Low' },
  { value: 'MEDIUM', label: 'Medium' },
  { value: 'HIGH', label: 'High' },
  { value: 'CRITICAL', label: 'Critical' },
];

// `completed` / `error` are kept: no version ever wrote them as an agent status, but
// the server's forced trigger still accepts a stored `error` agent (featureAgents.js).
export const STATUS_COLORS = {
  draft: 'text-gray-400',
  active: 'text-port-success',
  paused: 'text-port-warning',
  completed: 'text-port-accent',
  error: 'text-port-error'
};

export const STATUS_BG = {
  draft: 'bg-gray-400/10',
  active: 'bg-port-success/10',
  paused: 'bg-port-warning/10',
  completed: 'bg-port-accent/10',
  error: 'bg-port-error/10'
};

export const PRIORITY_COLORS = {
  LOW: 'text-gray-400',
  MEDIUM: 'text-port-accent',
  HIGH: 'text-port-warning',
  CRITICAL: 'text-port-error'
};

const SCHEDULE_LABELS = {
  continuous: 'Continuous',
  interval: 'Interval',
  cron: 'Calendar schedule',
};

export function describeFeatureAgentSchedule(schedule) {
  if (schedule?.mode === 'cron' && schedule.cronExpression) {
    const description = describeCron(schedule.cronExpression) || schedule.cronExpression;
    return schedule.timezone ? `${description} · ${schedule.timezone}` : description;
  }
  return SCHEDULE_LABELS[schedule?.mode] || 'Continuous';
}

export const AUTONOMY_LABELS = {
  standby: 'Standby',
  assistant: 'Assistant',
  manager: 'Manager',
  yolo: 'YOLO'
};
