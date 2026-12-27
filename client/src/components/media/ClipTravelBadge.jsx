// The amber "Moves right to left" note on a take whose measured travel disagrees with its shot's
// Screen travel (#25030), with its one-click fix when the caller can apply it. Advice only: it never
// blocks choosing or rendering the take.

/**
 * `advice` comes from `clipTravelAdvice` (server/lib/video/screenTravel.js); nothing renders without it.
 * `onMirror()` and `onTrim(range)` are offered for their kind of advice when given.
 * `actionContext` ("take 2") tells the buttons apart where several takes carry a badge.
 */
export default function ClipTravelBadge({ advice, onMirror = null, onTrim = null, disabled = false, mirrorLabel = 'Mirror', actionContext = '', className = '' }) {
  if (!advice) return null;
  const action = advice.fix === 'mirror' ? onMirror && { label: mirrorLabel, run: () => onMirror() }
    : onTrim && { label: `Trim at ${Number(advice.flipAtSec.toFixed(1))} s`, run: () => onTrim(advice.trim) };
  return (
    <span className={`flex flex-wrap items-center gap-1 text-[10px] text-port-warning ${className}`} data-testid="clip-travel-badge">
      <span className="break-words">{advice.label}</span>
      {action && (
        <button type="button" className="port-btn port-btn-secondary min-h-[44px] px-1.5 py-0 text-[10px] pointer-fine:min-h-0"
          disabled={disabled} onClick={action.run} aria-label={actionContext ? `${action.label} for ${actionContext}` : undefined}>{action.label}</button>
      )}
    </span>
  );
}
