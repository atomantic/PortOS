// Shared layout shell for cognitive drill runners: header, drill content, and progress footer.
import ProgressBar from '../../../ui/ProgressBar.jsx';
import DrillHeader from './DrillHeader';

export default function DrillShell({
  type,
  isTraining,
  drillIndex,
  drillCount,
  onFinishEarly = null,
  progressPct,
  progressText,
  progressLabel,
  progressValueText = progressText,
  children,
}) {
  return (
    <div className="max-w-lg mx-auto space-y-6">
      <DrillHeader
        type={type}
        isTraining={isTraining}
        drillIndex={drillIndex}
        drillCount={drillCount}
        onFinishEarly={onFinishEarly}
      />
      {children}
      <div className="space-y-1">
        <div className="flex justify-between text-xs text-gray-500">
          <span>{progressText}</span>
          <span>{Math.round(progressPct)}%</span>
        </div>
        <ProgressBar
          percent={progressPct}
          label={progressLabel}
          valueText={progressValueText}
          tone="accent2"
          track="border"
        />
      </div>
    </div>
  );
}
