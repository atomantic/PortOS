import { Play, Pause, Square, Zap } from '../icons';

// One status -> buttons table for the card (`sm`) and the overview header (`md`).
const SIZES = {
  sm: {
    icon: 12,
    button: 'flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded transition-colors',
    tone: { success: 'text-port-success hover:bg-port-success/10', warning: 'text-port-warning hover:bg-port-warning/10', accent: 'text-port-accent hover:bg-port-accent/10', muted: 'text-port-text-muted hover:bg-port-border/50' },
  },
  md: {
    icon: 14,
    button: 'flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg transition-colors',
    tone: { success: 'text-port-success bg-port-success/10 hover:bg-port-success/20', warning: 'text-port-warning bg-port-warning/10 hover:bg-port-warning/20', accent: 'text-port-accent bg-port-accent/10 hover:bg-port-accent/20', muted: 'text-port-text-muted hover:bg-port-border/50' },
  },
};

export default function FeatureAgentActions({ agent, size = 'sm', onStart, onPause, onResume, onStop, onTrigger, isPending }) {
  const { icon, button, tone } = SIZES[size] || SIZES.sm;
  const action = (key, Icon, label, toneKey, handler) => (
    <button
      key={key}
      onClick={() => handler(agent.id)}
      disabled={isPending?.(key, agent.id)}
      className={`${button} ${tone[toneKey]} disabled:opacity-50`}
    >
      <Icon size={icon} /> {label}
    </button>
  );
  const { status } = agent;
  const buttons = [];
  if (status === 'draft') buttons.push(action('start', Play, 'Activate', 'success', onStart));
  if (status === 'active') {
    buttons.push(action('trigger', Zap, 'Trigger run', 'accent', onTrigger));
    buttons.push(action('pause', Pause, 'Pause', 'warning', onPause));
  }
  if (status === 'paused') buttons.push(action('resume', Play, 'Resume', 'success', onResume));
  if (status === 'active' || status === 'paused') buttons.push(action('stop', Square, 'Stop', 'muted', onStop));
  return <>{buttons}</>;
}
