import { useState } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, ReferenceLine
} from '../ui/charts';
import { HeartPulse, Plus, X, Check, TrendingUp, TrendingDown, Trash2 } from '../icons';
import { getBloodPressure, addBloodPressure, removeBloodPressure } from '../../services/apiMeatspace.js';
import BrailleSpinner from '../BrailleSpinner';
import LoadFailureNotice, { RefreshFailureNotice } from './LoadFailureNotice';
import { useMeatspaceResource } from './useMeatspaceResource';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import useChartColors from '../../hooks/useChartColors.js';
import { formatMonthDay, localDateKey } from '../../lib/formatters.js';
import { classifyBP, bpLongevityImpact, BP_CATEGORIES } from './bpClassification';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// Stage 1 hypertension reference line sits between the warning (elevated) and
// error (stage 2) tokens — an intentional 3-tier severity escalation with no
// matching --port-* token, so it stays a literal color rather than collapsing
// onto warning or error and losing the middle step.
const BP_STAGE_1_COLOR = '#f97316';

const EMPTY_FORM = { date: '', systolic: '', diastolic: '' };

function parseNum(v) {
  if (v === '' || v == null) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

const NO_READINGS = [];
const fetchBloodPressure = () => getBloodPressure({ silent: true });

export default function BloodPressureCard() {
  const chartColors = useChartColors();
  const { data, loading, failed, refreshFailed, refetch, updateData } = useMeatspaceResource('bloodPressure', fetchBloodPressure);
  const readings = Array.isArray(data?.readings) ? data.readings : NO_READINGS;
  const setReadings = (update) => updateData(prev => ({
    ...prev,
    readings: update(Array.isArray(prev?.readings) ? prev.readings : NO_READINGS)
  }));
  const [showForm, setShowForm] = useState(false);
  const addRef = useSwapFocus(showForm);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [removingDate, setRemovingDate] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const openForm = () => {
    setForm({ ...EMPTY_FORM, date: localDateKey() });
    setShowForm(true);
  };

  const handleSave = async () => {
    const sys = parseNum(form.systolic);
    const dia = parseNum(form.diastolic);
    if (sys == null || dia == null || !form.date) return;
    setSaving(true);
    const reading = await addBloodPressure({ date: form.date, systolic: sys, diastolic: dia })
      .catch(() => null);
    setSaving(false);
    if (!reading) return;
    setReadings(prev => {
      const others = prev.filter(r => r.date !== reading.date);
      return [...others, reading].sort((a, b) => a.date.localeCompare(b.date));
    });
    setForm(EMPTY_FORM);
    setShowForm(false);
  };

  const chartData = readings.map(r => ({
    date: r.date,
    label: formatMonthDay(r.date),
    systolic: r.systolic,
    diastolic: r.diastolic
  }));

  const latest = readings.at(-1);
  const latestCategory = latest ? BP_CATEGORIES[classifyBP(latest.systolic, latest.diastolic)] : null;
  const impact = latest ? bpLongevityImpact(latest.systolic, latest.diastolic) : null;

  const CustomTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null;
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-2 text-sm">
        <p className="text-gray-400 mb-1">{label}</p>
        {payload.map(p => (
          <p key={p.dataKey} style={{ color: p.color }}>
            {p.name}: {p.value} mmHg
          </p>
        ))}
      </div>
    );
  };

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <HeartPulse size={18} className="text-port-error" />
          <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
            Blood Pressure ({loading ? '...' : readings.length})
          </h3>
        </div>
        {!showForm && (
          <button
            ref={addRef}
            onClick={openForm}
            className="flex items-center gap-1 px-2.5 py-1 border border-port-accent/40 rounded-lg text-xs text-port-accent hover:bg-port-accent/10 transition-colors pointer-coarse:min-h-11"
          >
            <Plus size={14} /> Add Reading
          </button>
        )}
      </div>

      {showForm && (
        <div className="bg-port-bg border border-port-border rounded-lg p-4 mb-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
            <div>
              <label htmlFor="bp-date" className="text-xs text-gray-500">Date</label>
              <input
                ref={addRef}
                id="bp-date" type="date" value={form.date}
                onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
              />
            </div>
            <div>
              <label htmlFor="bp-sys" className="text-xs text-gray-500">Systolic</label>
              <input
                id="bp-sys" type="number" inputMode="numeric" placeholder="120"
                value={form.systolic}
                onChange={e => setForm(f => ({ ...f, systolic: e.target.value }))}
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
              />
            </div>
            <div>
              <label htmlFor="bp-dia" className="text-xs text-gray-500">Diastolic</label>
              <input
                id="bp-dia" type="number" inputMode="numeric" placeholder="80"
                value={form.diastolic}
                onChange={e => setForm(f => ({ ...f, diastolic: e.target.value }))}
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
              />
            </div>
          </div>
          <div className="flex gap-2">
            <button
              onClick={handleSave}
              disabled={saving || !form.date || parseNum(form.systolic) == null || parseNum(form.diastolic) == null}
              className="flex items-center gap-1 px-3 py-1 bg-port-accent/20 text-port-accent rounded text-sm hover:bg-port-accent/30 disabled:opacity-40"
            >
              <Check size={14} /> {saving ? 'Saving…' : 'Save Reading'}
            </button>
            <button
              onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}
              className="flex items-center gap-1 px-3 py-1 text-gray-400 hover:text-gray-200 text-sm"
            >
              <X size={14} /> Cancel
            </button>
          </div>
        </div>
      )}

      <RefreshFailureNotice what="blood pressure" show={refreshFailed} onRetry={refetch} />

      {loading ? (
        <div className="flex justify-center py-8"><BrailleSpinner text="Loading blood pressure" /></div>
      ) : failed ? (
        <LoadFailureNotice message="Could not load blood pressure. Retry." onRetry={refetch} />
      ) : readings.length === 0 ? (
        <p className="text-gray-500 text-sm">
          No blood pressure data yet. Add a manual reading, or enable MortalLoom iCloud sync to share readings with the mobile app.
        </p>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={260}>
            <LineChart title="Blood pressure over time" desc="Line chart of systolic and diastolic readings in mmHg; exact readings are listed in the table below." data={chartData} margin={{ top: 5, right: 5, bottom: 5, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
              <XAxis
                dataKey="label"
                tick={{ fill: chartColors.axis, fontSize: 11 }}
                interval={Math.max(0, Math.floor(chartData.length / 12))}
              />
              <YAxis
                tick={{ fill: chartColors.axis, fontSize: 11 }}
                domain={[dataMin => Math.max(40, Math.floor(dataMin - 10)), dataMax => Math.ceil(dataMax + 10)]}
                label={{ value: 'mmHg', angle: -90, position: 'insideLeft', fill: chartColors.axis, fontSize: 11 }}
              />
              <Tooltip content={<CustomTooltip />} />
              <Legend />
              <ReferenceLine y={120} stroke={chartColors.warning} strokeDasharray="3 3" label={{ value: 'Elevated', fill: chartColors.warning, fontSize: 10, position: 'insideTopRight' }} />
              <ReferenceLine y={130} stroke={BP_STAGE_1_COLOR} strokeDasharray="3 3" label={{ value: 'Stage 1', fill: BP_STAGE_1_COLOR, fontSize: 10, position: 'insideTopRight' }} />
              <ReferenceLine y={140} stroke={chartColors.error} strokeDasharray="3 3" label={{ value: 'Stage 2', fill: chartColors.error, fontSize: 10, position: 'insideTopRight' }} />
              <Line type="monotone" dataKey="systolic" name="Systolic" stroke={chartColors.error} dot={chartData.length <= 90} strokeWidth={2} connectNulls />
              <Line type="monotone" dataKey="diastolic" name="Diastolic" stroke={chartColors.accent} dot={chartData.length <= 90} strokeWidth={2} connectNulls />
            </LineChart>
          </ResponsiveContainer>

          {latest && latestCategory && (
            <div className="mt-4 pt-4 border-t border-port-border">
              <div className="flex items-baseline justify-between flex-wrap gap-2">
                <div>
                  <span className="text-xs text-gray-500 uppercase tracking-wider">Latest</span>
                  <div className="flex items-baseline gap-2">
                    <span className="text-2xl font-bold text-white font-mono">
                      {Math.round(latest.systolic)}/{Math.round(latest.diastolic)}
                    </span>
                    <span className="text-xs text-gray-500">mmHg · {latest.date}</span>
                  </div>
                </div>
                <span className={`text-sm font-semibold ${latestCategory.color}`}>
                  {latestCategory.label}
                </span>
              </div>
              <div className="flex items-center gap-1.5 mt-2 text-xs text-gray-400">
                {impact >= 0
                  ? <TrendingUp size={12} className="text-port-success" />
                  : <TrendingDown size={12} className="text-port-error" />}
                <span>
                  {impact >= 0 ? '+' : ''}{impact.toFixed(1)} years estimated life expectancy impact
                </span>
              </div>
            </div>
          )}
          {readings.length > 0 && (
            <div className="mt-4">
              {[...readings].reverse().map(reading => (
                <CollapsibleListItem
                  key={reading.date}
                  spacing="0.25rem"
                  removing={removingDate === reading.date}
                  onExited={() => {
                    setReadings(prev => prev.filter(row => row.date !== reading.date));
                    setRemovingDate(null);
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-mono text-gray-400">{reading.date}</span>
                    <span className="text-sm font-mono text-gray-300">
                      {Math.round(reading.systolic)}/{Math.round(reading.diastolic)}
                    </span>
                    {isConfirming(reading.date) ? (
                      <ConfirmButtonPair
                        prompt="Delete?"
                        confirmIcon={Trash2}
                        ariaLabel={`Confirm delete blood pressure ${reading.date}`}
                        onConfirm={() => confirmDelete(async () => {
                          const removed = await removeBloodPressure(reading.date).catch(() => null);
                          if (removed) setRemovingDate(reading.date);
                        })}
                        onCancel={cancelDelete}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => requestDelete(reading.date)}
                        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-error transition-colors"
                        aria-label={`Delete blood pressure ${reading.date}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </CollapsibleListItem>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
