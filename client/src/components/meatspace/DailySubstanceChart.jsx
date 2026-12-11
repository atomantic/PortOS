import { useState, useEffect, useCallback } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer
} from '../ui/charts';
import BrailleSpinner from '../BrailleSpinner';
import LoadFailureNotice from './LoadFailureNotice';
import useChartColors from '../../hooks/useChartColors.js';
import useLatestRequest from '../../hooks/useLatestRequest.js';
import { formatMonthDay, localDateKey } from '../../lib/formatters';

const VIEWS = [
  { id: '7d', label: '7 Days', days: 7 },
  { id: '30d', label: '30 Days', days: 30 },
  { id: '90d', label: '90 Days', days: 90 }
];

const pillClass = (active) => `px-2 py-1 min-h-[40px] text-xs rounded transition-colors ${
  active ? 'bg-port-accent/10 text-port-accent' : 'text-gray-500 hover:text-gray-300'
}`;

/**
 * Daily bar chart shared by the MeatSpace substance tabs (alcohol, nicotine).
 *
 * `fetchDaily`, `entryValue` and `toPoint` must be stable references (module-level): they key the load callback, so an inline function would refetch every render.
 * - `fetchDaily(from, to, { silent })` resolves the day entries; a rejection shows the load-failure notice and never zero-fills.
 * - `entryValue(entry)` reads the day's amount; `toPoint(amount)` expands it into the chart row fields (e.g. `{ drinks, grams }`).
 * - `units` (optional `[{ id, label }]`) adds a unit toggle; `dataKey` is a row field or `(unit) => field`.
 * - `tooltip` is an element recharts clones with the hovered payload; `referenceLines(unit, colors)` renders extra chart children.
 */
export default function DailySubstanceChart({
  fetchDaily, entryValue, toPoint, dataKey, units, defaultUnit, unitAriaLabel, rangeAriaLabel,
  loadFailureMessage, chartTitle, chartDesc, yAxisLabel, barColor = 'accent', tooltip, referenceLines,
  onRefreshKey, onViewChange
}) {
  const [data, setData] = useState([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState('30d');
  const [unit, setUnit] = useState(defaultUnit ?? units?.[0]?.id);
  const chartColors = useChartColors();
  const beginLoad = useLatestRequest();

  const fetchData = useCallback(async () => {
    const isCurrent = beginLoad();
    const days = VIEWS.find(v => v.id === view)?.days || 30;
    const from = new Date();
    from.setDate(from.getDate() - days);
    const fromStr = localDateKey(from);
    const toStr = localDateKey();

    const entries = await fetchDaily(fromStr, toStr, { silent: true }).catch(() => null);
    if (!isCurrent()) return;
    setFailed(entries === null);
    if (entries === null) {
      // Do not zero-fill: a failed load must not read as a period of zero consumption.
      setData([]);
      setLoading(false);
      return;
    }

    // Build chart data with all dates in range (fill zeros)
    const amountByDate = {};
    for (const entry of entries) {
      amountByDate[entry.date] = entryValue(entry) || 0;
    }

    const chartData = [];
    const cursor = new Date(from);
    let dateStr = localDateKey(cursor);
    while (dateStr <= toStr) {
      chartData.push({
        date: dateStr,
        label: formatMonthDay(cursor),
        ...toPoint(amountByDate[dateStr] || 0)
      });
      cursor.setDate(cursor.getDate() + 1);
      dateStr = localDateKey(cursor);
    }

    setData(chartData);
    setLoading(false);
  }, [view, beginLoad, fetchDaily, entryValue, toPoint]);

  useEffect(() => {
    fetchData();
  }, [fetchData, onRefreshKey]);

  const activeDataKey = typeof dataKey === 'function' ? dataKey(unit) : dataKey;

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
          Daily Consumption
        </h2>
        <div className="flex items-center gap-3">
          {units && (
            <>
              <div className="flex gap-1" role="group" aria-label={unitAriaLabel}>
                {units.map(u => (
                  <button
                    key={u.id}
                    type="button"
                    aria-pressed={unit === u.id}
                    onClick={() => setUnit(u.id)}
                    className={pillClass(unit === u.id)}
                  >
                    {u.label}
                  </button>
                ))}
              </div>
              <div className="w-px h-4 bg-port-border" />
            </>
          )}
          <div className="flex gap-1" role="group" aria-label={rangeAriaLabel}>
            {VIEWS.map(v => (
              <button
                key={v.id}
                type="button"
                aria-pressed={view === v.id}
                onClick={() => { setView(v.id); onViewChange?.(v.id); }}
                className={pillClass(view === v.id)}
              >
                {v.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-8">
          <BrailleSpinner text="Loading chart" />
        </div>
      ) : failed ? (
        <LoadFailureNotice message={loadFailureMessage} onRetry={fetchData} />
      ) : (
        <ResponsiveContainer width="100%" height={250}>
          <BarChart title={chartTitle} desc={chartDesc} data={data} margin={{ top: 5, right: 5, bottom: 5, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
            <XAxis
              dataKey="label"
              tick={{ fill: chartColors.axis, fontSize: 11 }}
              interval={view === '7d' ? 0 : view === '30d' ? 2 : 6}
            />
            <YAxis
              tick={{ fill: chartColors.axis, fontSize: 11 }}
              label={yAxisLabel ? { value: yAxisLabel, angle: -90, position: 'insideLeft', fill: chartColors.axis, fontSize: 10 } : undefined}
            />
            <Tooltip content={tooltip} />
            {referenceLines?.(unit, chartColors)}
            <Bar
              dataKey={activeDataKey}
              radius={[2, 2, 0, 0]}
              fill={chartColors[barColor]}
              maxBarSize={view === '7d' ? 40 : view === '30d' ? 16 : 8}
            />
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}
