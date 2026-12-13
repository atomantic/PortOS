import { useState, useEffect, useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend
} from '../ui/charts';
import { Trash2 } from '../icons';
import { getBodyHistory, removeBodyEntry } from '../../services/apiMeatspace.js';
import BrailleSpinner from '../BrailleSpinner';
import LoadFailureNotice from './LoadFailureNotice';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import useChartColors from '../../hooks/useChartColors.js';
import { formatMonthDay, formatPercent, formatWeight } from '../../lib/formatters.js';

export default function BodyCompChart() {
  const chartColors = useChartColors();
  const [entries, setEntries] = useState([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [removingId, setRemovingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const fetchData = useCallback(async () => {
    const history = await getBodyHistory({ silent: true }).catch(() => null);
    setFailed(history === null);
    setEntries(Array.isArray(history) ? history : []);
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  if (loading) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex justify-center py-8">
          <BrailleSpinner text="Loading chart" />
        </div>
      </div>
    );
  }

  if (failed) {
    return <LoadFailureNotice message="Could not load body composition. Retry." onRetry={fetchData} />;
  }

  const data = entries.map(entry => ({
    date: entry.date,
    label: formatMonthDay(entry.date),
    weight: entry.weightLbs || null,
    fatPct: entry.fatPct || null,
    musclePct: entry.musclePct || null
  })).filter(d => d.weight !== null);

  if (entries.length === 0) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-2">Body Composition</h3>
        <p className="text-gray-500 text-sm mb-3">No body composition data yet.</p>
        <Link to="/meatspace/settings" className="inline-block border border-port-accent/40 rounded-lg px-3 py-1.5 text-sm text-port-accent hover:bg-port-accent/10 pointer-coarse:min-h-11">Import health data</Link>
      </div>
    );
  }

  const CustomTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null;
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-2 text-sm">
        <p className="text-gray-400 mb-1">{label}</p>
        {payload.map(p => (
          <p key={p.dataKey} style={{ color: p.color }}>
            {p.name}: {p.dataKey === 'weight' ? formatWeight(p.value) : formatPercent(p.value)}
          </p>
        ))}
      </div>
    );
  };

  // Determine Y axes
  const hasBodyFat = data.some(d => d.fatPct);

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-6">
      <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-4">
        Body Composition Over Time
      </h3>
      {data.length > 0 && <ResponsiveContainer width="100%" height={300}>
        <LineChart title="Body composition over time" desc="Line chart of body composition measurements over time; exact entries are listed in the table below." data={data} margin={{ top: 5, right: 5, bottom: 5, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
          <XAxis
            dataKey="label"
            tick={{ fill: chartColors.axis, fontSize: 11 }}
            interval={Math.max(0, Math.floor(data.length / 12))}
          />
          <YAxis
            yAxisId="weight"
            tick={{ fill: chartColors.axis, fontSize: 11 }}
            domain={['dataMin - 5', 'dataMax + 5']}
          />
          {hasBodyFat && (
            <YAxis
              yAxisId="pct"
              orientation="right"
              tick={{ fill: chartColors.axis, fontSize: 11 }}
              domain={[0, 50]}
            />
          )}
          <Tooltip content={<CustomTooltip />} />
          <Legend />
          <Line
            yAxisId="weight"
            type="monotone"
            dataKey="weight"
            name="Weight (lbs)"
            stroke={chartColors.accent}
            dot={false}
            strokeWidth={2}
            connectNulls
          />
          {hasBodyFat && (
            <Line
              yAxisId="pct"
              type="monotone"
              dataKey="fatPct"
              name="Body Fat %"
              stroke={chartColors.error}
              dot={false}
              strokeWidth={2}
              connectNulls
            />
          )}
        </LineChart>
      </ResponsiveContainer>}
      <div className="mt-4">
        {[...entries].reverse().map(entry => {
          const id = entry.id || entry.date;
          const weightLabel = entry.weightLbs ? formatWeight(entry.weightLbs) : (entry.weightKg ? `${entry.weightKg} kg` : 'Logged');
          return (
            <CollapsibleListItem
              key={id}
              spacing="0.25rem"
              removing={removingId === id}
              onExited={() => {
                setEntries(prev => prev.filter(row => (row.id || row.date) !== id));
                setRemovingId(null);
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-mono text-gray-400">{entry.date}</span>
                <span className="text-sm text-gray-300">{weightLabel}</span>
                {isConfirming(id) ? (
                  <ConfirmButtonPair
                    prompt="Delete?"
                    confirmIcon={Trash2}
                    ariaLabel={`Confirm delete body entry ${entry.date}`}
                    onConfirm={() => confirmDelete(async () => {
                      const removed = await removeBodyEntry(id).catch(() => null);
                      if (removed) setRemovingId(id);
                    })}
                    onCancel={cancelDelete}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => requestDelete(id)}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-error transition-colors"
                    aria-label={`Delete body entry ${entry.date}`}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </CollapsibleListItem>
          );
        })}
      </div>
    </div>
  );
}
