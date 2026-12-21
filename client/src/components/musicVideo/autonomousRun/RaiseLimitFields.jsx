const inputCls = 'w-24 bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0';

/**
 * The limits a parked production run can raise, with the same bounds the server enforces.
 * `limits` is the run's current limits; `value` is the director's draft (null until edited).
 */
export function raisedLimits(limits, value) {
  if (!value) return {};
  return Object.fromEntries(['maxGenerations', 'maxReviewAttempts', 'spendCapUsd']
    .filter((key) => value[key] != null && limits[key] != null && value[key] !== limits[key])
    .map((key) => [key, value[key]]));
}

export function limitsValid(limits, value) {
  if (!value) return true;
  const ok = (key, max, integer) => value[key] == null || (Number.isFinite(value[key]) && (!integer || Number.isInteger(value[key]))
    && value[key] >= limits[key] && value[key] <= max);
  return ok('maxGenerations', 500, true) && ok('maxReviewAttempts', 10, true) && ok('spendCapUsd', 100000, false);
}

export default function RaiseLimitFields({ id, limits, value, onChange }) {
  const set = (key) => (e) => onChange({ ...limits, ...value, [key]: Number(e.target.value) });
  return (
    <fieldset aria-label="Raise production limits" className="flex flex-wrap gap-2 text-xs">
      <label htmlFor={`${id}-generations`}>Max generations
        <input id={`${id}-generations`} type="number" min={limits.maxGenerations} max={500} value={value?.maxGenerations ?? limits.maxGenerations} onChange={set('maxGenerations')} className={inputCls} />
      </label>
      <label htmlFor={`${id}-reviews`}>Max reviews
        <input id={`${id}-reviews`} type="number" min={limits.maxReviewAttempts} max={10} value={value?.maxReviewAttempts ?? limits.maxReviewAttempts} onChange={set('maxReviewAttempts')} className={inputCls} />
      </label>
      {limits.spendCapUsd != null && (
        <label htmlFor={`${id}-cap`}>Spend cap (USD)
          <input id={`${id}-cap`} type="number" min={limits.spendCapUsd} max={100000} step={0.01} value={value?.spendCapUsd ?? limits.spendCapUsd} onChange={set('spendCapUsd')} className={inputCls} />
        </label>
      )}
    </fieldset>
  );
}
