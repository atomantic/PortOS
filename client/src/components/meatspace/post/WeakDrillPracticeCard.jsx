import { Dumbbell } from '../../icons';
import { DRILL_LABELS } from './constants';

export const WEAK_DRILL_THRESHOLD = 70;

export function findLowestScoringWeakDrill(drillResults) {
  let lowest = null;
  for (const result of drillResults || []) {
    if (!result?.type) continue;
    if (typeof result.score !== 'number' || !Number.isFinite(result.score)) continue;
    if (result.score >= WEAK_DRILL_THRESHOLD) continue;
    if (!lowest || result.score < lowest.score) {
      lowest = result;
    }
  }
  return lowest;
}

export default function WeakDrillPracticeCard({ weakDrill, onPractice, starting = false }) {
  if (!weakDrill || !onPractice) return null;

  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-port-text">
          {DRILL_LABELS[weakDrill.type] || weakDrill.type} scored {weakDrill.score}%
        </p>
        <p className="text-xs text-port-text-muted">
          Rehearse this drill untimed with immediate feedback and hints — not scored.
        </p>
      </div>
      <button
        type="button"
        onClick={onPractice}
        disabled={starting}
        className="port-btn port-btn-tint shrink-0 flex items-center justify-center gap-2 min-h-11 px-4 py-2 text-sm"
      >
        <Dumbbell size={15} aria-hidden="true" />
        {starting ? 'Starting...' : 'Practice untimed'}
      </button>
    </div>
  );
}
