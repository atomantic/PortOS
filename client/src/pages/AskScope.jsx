import { useId } from 'react';

const WINDOWS = [
  ['', 'Default'],
  ['all', 'All time'],
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
  ['365', 'Last year'],
  ['custom', 'Custom range'],
];
const SOURCES = [6, 12, 24, 36];
const DAY_MS = 86_400_000;
const field = 'w-full min-w-0 min-h-[44px] rounded-md bg-port-bg border border-port-border px-2 text-sm';

function customTimeWindow(startDate, endDate) {
  if (!startDate || !endDate || startDate > endDate) return null;
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T23:59:59.999`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  return /^\d{4}-/.test(startIso) && /^\d{4}-/.test(endIso) ? { startDate: startIso, endDate: endIso } : null;
}

export function validAskScope({ window, startDate, endDate }) {
  return window !== 'custom' || Boolean(customTimeWindow(startDate, endDate));
}

export function askScopePayload({ providerId, model, window, startDate, endDate, maxSources }) {
  let timeWindow;
  if (window === 'all') {
    timeWindow = { allTime: true };
  } else if (window === 'custom') {
    timeWindow = customTimeWindow(startDate, endDate);
  } else if (window) {
    const now = Date.now();
    timeWindow = { startDate: new Date(now - Number(window) * DAY_MS).toISOString(), endDate: new Date(now).toISOString() };
  }
  return {
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    ...(timeWindow ? { timeWindow } : {}),
    ...(maxSources ? { maxSources: Number(maxSources) } : {}),
  };
}

export default function AskScope({ scope, setScope, disabled }) {
  const id = useId();
  const chipLabels = [
    scope.window && `Calendar: ${WINDOWS.find(([value]) => value === scope.window)?.[1]}`,
    scope.maxSources && scope.maxSources !== '12' && `Up to ${scope.maxSources} sources`,
  ].filter(Boolean);
  const update = (patch) => setScope((prev) => ({ ...prev, ...patch }));
  const showDateRangeMessage = scope.window === 'custom' && !validAskScope(scope);
  const dateRangeInvalid = showDateRangeMessage && Boolean(scope.startDate && scope.endDate);
  const dateRangeErrorId = showDateRangeMessage ? `${id}-date-range-error` : undefined;

  return (
    <details className="mb-2 rounded-md border border-port-border bg-port-bg/40">
      <summary className="min-h-[44px] cursor-pointer px-3 py-2 text-sm text-gray-300">
        Scope
        {chipLabels.length > 0 && (
          <span className="ml-2 inline-flex max-w-full flex-wrap gap-1 align-middle">
            {chipLabels.map((label, index) => (
              <span key={index} className="max-w-full break-all rounded border border-port-border px-1.5 text-xs">{label}</span>
            ))}
          </span>
        )}
      </summary>
      <fieldset disabled={disabled} className="min-w-0 px-3 pb-3 space-y-2">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
          <label className="min-w-0 text-xs text-gray-400">Calendar window
            <select className={field} value={scope.window || ''} onChange={(event) => update({ window: event.target.value })}>
              {WINDOWS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="min-w-0 text-xs text-gray-400">Source limit
            <select className={field} value={scope.maxSources || ''} onChange={(event) => update({ maxSources: event.target.value })}>
              <option value="">Default (12)</option>
              {SOURCES.map((count) => <option key={count} value={count}>{count}</option>)}
            </select>
          </label>
        </div>
        {scope.window === 'custom' && (
          <div className="flex flex-wrap gap-2">
            <label className="text-xs text-gray-400">Start date
              <input className={field} type="date" value={scope.startDate || ''} max={scope.endDate || '9999-12-31'}
                aria-invalid={dateRangeInvalid ? 'true' : undefined}
                aria-describedby={dateRangeErrorId}
                onChange={(event) => update({ startDate: event.target.value })} />
            </label>
            <label className="text-xs text-gray-400">End date
              <input className={field} type="date" value={scope.endDate || ''} min={scope.startDate} max="9999-12-31"
                aria-invalid={dateRangeInvalid ? 'true' : undefined}
                aria-describedby={dateRangeErrorId}
                onChange={(event) => update({ endDate: event.target.value })} />
            </label>
            {showDateRangeMessage && (
              <p
                id={dateRangeErrorId}
                role={dateRangeInvalid ? 'alert' : undefined}
                className={dateRangeInvalid ? 'w-full text-xs text-port-error' : 'w-full text-xs text-gray-400'}
              >
                Choose a start and end date in order.
              </p>
            )}
          </div>
        )}
      </fieldset>
    </details>
  );
}
