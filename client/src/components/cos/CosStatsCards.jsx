import { formatCount } from '../../lib/formatters.js';
import { useNavigate } from '../../lib/router/index.js';
import { Play, Pause, Square, Clock, CheckCircle, AlertCircle, Cpu, Brain } from '../icons';
import StatCard from '../ui/StatCard';
import { summarizeHealthIssues, healthIssueTone } from './constants';

const ICON_SIZE = {
  compact: 'w-4 h-4',
  mini: 'w-3 h-3 sm:w-4 sm:h-4 lg:w-5 lg:h-5',
};

export function CosDaemonControls({ cos, className = '', compact = false }) {
  const { status, pendingAction, handleStart, handleStop, handlePause, handleResume } = cos;
  const layoutClass = compact
    ? 'flex items-center gap-1 shrink-0'
    : `grid gap-1.5 ${status?.running ? 'grid-cols-2' : 'grid-cols-1'}`;
  return (
    <div role="group" aria-label="Chief of Staff controls" className={`${layoutClass} ${className}`}>
      <QueueControls status={status} disabled={Boolean(pendingAction)} compact={compact} onStart={handleStart} onStop={handleStop} onPause={handlePause} onResume={handleResume} />
    </div>
  );
}

function QueueControls({ status, disabled, compact, onStart, onStop, onPause, onResume }) {
  const buttonLayout = compact
    ? 'justify-center min-h-[44px] min-w-[44px] p-2'
    : 'gap-2 px-2 py-1.5 min-h-[52px] min-w-0';
  if (!status?.running) {
    return (
      <button
        type="button"
        onClick={onStart}
        disabled={disabled}
        className={`bg-port-success/20 hover:bg-port-success/30 text-port-success border border-port-success/30 rounded flex items-center transition-colors disabled:opacity-50 ${buttonLayout}`}
        aria-label="Start Chief of Staff agent"
        title={compact ? 'Start Chief of Staff agent' : undefined}
      >
        <Play size={16} className="shrink-0" aria-hidden="true" />
        {!compact && (
          <div className="flex-1 min-w-0 text-left">
            <div className="text-[10px] text-port-text truncate">Agent</div>
            <div className="text-sm font-bold truncate">Start</div>
          </div>
        )}
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={status.paused ? onResume : onPause}
        disabled={disabled}
        className={`border rounded flex items-center transition-colors disabled:opacity-50 ${buttonLayout} ${
          status.paused
            ? 'bg-port-success/20 hover:bg-port-success/30 text-port-success border-port-success/30'
            : 'bg-port-warning/20 hover:bg-port-warning/30 text-port-warning border-port-warning/30'
        }`}
        aria-label={status.paused ? 'Resume Chief of Staff scheduling' : 'Pause Chief of Staff scheduling'}
        title={status.paused
          ? 'Resume task evaluation and dispatch'
          : 'Pause new task evaluation and dispatch; running agents keep their work'}
      >
        {status.paused
          ? <Play size={16} className="shrink-0" aria-hidden="true" />
          : <Pause size={16} className="shrink-0" aria-hidden="true" />}
        {!compact && (
          <div className="flex-1 min-w-0 text-left">
            <div className="text-[10px] text-port-text truncate">Queue</div>
            <div className={`${status.paused ? 'text-xs' : 'text-sm'} font-bold truncate`}>{status.paused ? 'Resume' : 'Pause'}</div>
          </div>
        )}
      </button>
      <button
        type="button"
        onClick={onStop}
        disabled={disabled}
        className={`bg-port-error/20 hover:bg-port-error/30 text-port-error border border-port-error/30 rounded flex items-center transition-colors disabled:opacity-50 ${buttonLayout}`}
        aria-label="Stop Chief of Staff agent"
        title={compact ? 'Stop Chief of Staff agent' : undefined}
      >
        <Square size={16} className="shrink-0" aria-hidden="true" />
        {!compact && (
          <div className="flex-1 min-w-0 text-left">
            <div className="text-[10px] text-port-text truncate">Agent</div>
            <div className="text-sm font-bold text-port-error truncate">Stop</div>
          </div>
        )}
      </button>
    </>
  );
}

/** @param {{ cos: object, variant: 'sidebar' | 'dashboard' | 'collapsed' | 'bar' }} props `cos` is the `useCosPageData` result. */
export default function CosStatsCards({ cos, variant }) {
  const navigate = useNavigate();
  const { status, activeAgentCount, pendingTaskCount, learningSummary, health, healthLoaded, healthError } = cos;
  const bar = variant === 'bar';
  const size = bar ? 'mini' : 'compact';
  const sizeProp = { [size]: true };
  const iconSize = ICON_SIZE[size];

  // Historical learning recommendations do not indicate a scheduler pause.
  const learningLowSuccess = learningSummary?.lowSuccessCount ?? learningSummary?.skipped ?? 0;
  // `!= null`, not truthiness — a real 0% success rate is the highest-signal
  // state and must not render as the empty state. `null` is the sentinel each
  // tile falls back from to its own (differently sized) empty-state string.
  const learningRate = learningSummary?.overallSuccessRate != null ? `${learningSummary.overallSuccessRate}%` : null;

  // The Issues tile is the only place the UI admits CoS found something wrong,
  // so it has to click through to the detail. Without that, a warning-level
  // health issue parked the avatar on "Investigating" with Active 0, no agent
  // to open, and the offending message reachable only by guessing at System
  // Resources. `title` surfaces the same summary on hover/touch-and-hold.
  const healthIssues = health?.issues || [];

  return (
    <>
      <StatCard
        label="Active"
        value={activeAgentCount}
        icon={<Cpu className={`${iconSize} text-port-accent`} />}
        active={activeAgentCount > 0}
        {...sizeProp}
      />
      <StatCard
        label="Pending"
        value={pendingTaskCount}
        icon={<Clock className={`${iconSize} text-port-warning`} />}
        {...sizeProp}
      />
      <StatCard
        label="Done"
        value={formatCount(status?.stats?.tasksCompleted ?? 0)}
        valueClass="text-port-text [overflow-wrap:anywhere]"
        icon={<CheckCircle className={`${iconSize} text-port-success`} />}
        {...sizeProp}
      />
      <StatCard
        label="Issues"
        value={healthError || !healthLoaded ? '—' : healthIssues.length}
        tone={healthError ? 'warning' : healthIssueTone(healthIssues)}
        title={healthError ? 'Health unavailable — view last results and retry'
          : !healthLoaded ? 'Health not observed yet — view system health'
            : summarizeHealthIssues(healthIssues) || 'No issues detected — view system health'}
        onClick={() => navigate('/system-resources/overview')}
        icon={<AlertCircle className={iconSize} />}
        {...sizeProp}
      />
      {variant !== 'collapsed' && (
        // Clickable through to the Learning tab.
        <StatCard
          label="Learning"
          tone={learningLowSuccess > 0 ? 'warning' : (learningSummary?.status || 'default')}
          active={learningLowSuccess > 0}
          activeLabel={learningLowSuccess > 0 ? `${learningLowSuccess} low success` : null}
          title={learningSummary?.statusMessage || 'View learning analytics'}
          onClick={() => navigate('/cos/learning')}
          value={learningRate ?? (bar ? '—' : 'No data')}
          icon={<Brain className={bar ? iconSize : 'w-4 h-4'} />}
          className={variant === 'sidebar' ? 'hidden cos-wide:flex col-span-2' : undefined}
          {...sizeProp}
        />
      )}
    </>
  );
}
