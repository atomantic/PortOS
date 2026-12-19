import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend
} from '../ui/charts';
import { Trash2, Plus, X, Check } from '../icons';
import { getBodyHistory, addBodyEntry, removeBodyEntry } from '../../services/apiMeatspace.js';
import BrailleSpinner from '../BrailleSpinner';
import LoadFailureNotice, { RefreshFailureNotice } from './LoadFailureNotice';
import { useMeatspaceResource } from './useMeatspaceResource';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import useChartColors from '../../hooks/useChartColors.js';
import { formatMonthDay, formatPercent, formatWeight, localDateKey } from '../../lib/formatters.js';

const EMPTY_FORM = {
  date: '',
  weightLbs: '',
  weightKg: '',
  fatPct: '',
  musclePct: '',
  boneMass: '',
  temperature: ''
};

const BODY_FIELDS = new Set(Object.keys(EMPTY_FORM));

function parseOptionalNumber(v) {
  if (v === '' || v == null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

function mapValidationErrors(err) {
  const fieldErrors = {};
  const details = err?.context?.details;
  let formError = null;
  if (Array.isArray(details) && details.length > 0) {
    for (const detail of details) {
      const key = detail?.path;
      const msg = detail?.message;
      if (!msg) continue;
      if (key && BODY_FIELDS.has(key)) {
        if (!fieldErrors[key]) fieldErrors[key] = msg;
      } else if (!formError) {
        formError = msg;
      }
    }
  } else {
    formError = err?.message || 'Failed to save entry';
  }
  return { fieldErrors, formError };
}

const NO_ENTRIES = [];
const fetchBodyHistory = () => getBodyHistory({ silent: true });
const BODY_RESOURCES = ['body', 'healthBody'];

export default function BodyCompChart() {
  const chartColors = useChartColors();
  const { data: history, loading, failed, refreshFailed, refetch, updateData } = useMeatspaceResource(BODY_RESOURCES, fetchBodyHistory);
  const entries = Array.isArray(history) ? history : NO_ENTRIES;
  const setEntries = (update) => updateData(prev => update(Array.isArray(prev) ? prev : NO_ENTRIES));
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [removingId, setRemovingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const openForm = () => {
    setForm({ ...EMPTY_FORM, date: localDateKey() });
    setFieldErrors({});
    setFormError(null);
    setShowForm(true);
  };

  const closeForm = () => {
    setShowForm(false);
    setForm(EMPTY_FORM);
    setFieldErrors({});
    setFormError(null);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving) return;
    setFieldErrors({});
    setFormError(null);
    const payload = {};
    if (form.date) payload.date = form.date;
    for (const key of ['weightLbs', 'weightKg', 'fatPct', 'musclePct', 'boneMass', 'temperature']) {
      const parsed = parseOptionalNumber(form[key]);
      if (parsed !== undefined) payload[key] = parsed;
    }
    setSaving(true);
    try {
      const entry = await addBodyEntry(payload, { silent: true });
      if (entry) {
        setEntries(prev => {
          const entryId = entry.id || entry.date;
          const others = prev.filter(row => (row.id || row.date) !== entryId);
          return [...others, entry].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        });
        closeForm();
      }
    } catch (err) {
      const mapped = mapValidationErrors(err);
      setFieldErrors(mapped.fieldErrors);
      setFormError(mapped.formError);
    } finally {
      setSaving(false);
    }
  };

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
    return <LoadFailureNotice message="Could not load body composition. Retry." onRetry={refetch} />;
  }

  const data = entries.map(entry => ({
    date: entry.date,
    label: formatMonthDay(entry.date),
    weight: entry.weightLbs || null,
    fatPct: entry.fatPct || null,
    musclePct: entry.musclePct || null
  })).filter(d => d.weight !== null);

  const formElement = showForm && (
    <form onSubmit={handleSave} noValidate className="bg-port-bg border border-port-border rounded-lg p-4 mb-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 mb-3">
        <div>
          <label htmlFor="body-date" className="text-xs text-gray-500">Date</label>
          <input
            id="body-date"
            type="date"
            value={form.date}
            onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.date && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.date}</p>}
        </div>
        <div>
          <label htmlFor="body-weight-lbs" className="text-xs text-gray-500">Weight (lbs)</label>
          <input
            id="body-weight-lbs"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="170"
            value={form.weightLbs}
            onChange={e => setForm(f => ({ ...f, weightLbs: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.weightLbs && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.weightLbs}</p>}
        </div>
        <div>
          <label htmlFor="body-weight-kg" className="text-xs text-gray-500">Weight (kg)</label>
          <input
            id="body-weight-kg"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="77"
            value={form.weightKg}
            onChange={e => setForm(f => ({ ...f, weightKg: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.weightKg && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.weightKg}</p>}
        </div>
        <div>
          <label htmlFor="body-fat-pct" className="text-xs text-gray-500">Body Fat %</label>
          <input
            id="body-fat-pct"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="18"
            value={form.fatPct}
            onChange={e => setForm(f => ({ ...f, fatPct: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.fatPct && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.fatPct}</p>}
        </div>
        <div>
          <label htmlFor="body-muscle-pct" className="text-xs text-gray-500">Muscle %</label>
          <input
            id="body-muscle-pct"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="42"
            value={form.musclePct}
            onChange={e => setForm(f => ({ ...f, musclePct: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.musclePct && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.musclePct}</p>}
        </div>
        <div>
          <label htmlFor="body-bone-mass" className="text-xs text-gray-500">Bone Mass</label>
          <input
            id="body-bone-mass"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="7.5"
            value={form.boneMass}
            onChange={e => setForm(f => ({ ...f, boneMass: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.boneMass && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.boneMass}</p>}
        </div>
        <div>
          <label htmlFor="body-temperature" className="text-xs text-gray-500">Temperature</label>
          <input
            id="body-temperature"
            type="number"
            inputMode="decimal"
            step="any"
            placeholder="98.6"
            value={form.temperature}
            onChange={e => setForm(f => ({ ...f, temperature: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
          {fieldErrors.temperature && <p role="alert" className="text-xs text-port-error mt-1">{fieldErrors.temperature}</p>}
        </div>
      </div>
      {formError && <p role="alert" className="text-xs text-port-error mb-3">{formError}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={saving}
          className="flex items-center gap-1 px-3 py-1 bg-port-accent/20 text-port-accent rounded text-sm hover:bg-port-accent/30 disabled:opacity-40 pointer-coarse:min-h-11"
        >
          <Check size={14} /> {saving ? 'Saving…' : 'Save Entry'}
        </button>
        <button
          type="button"
          onClick={closeForm}
          className="flex items-center gap-1 px-3 py-1 text-gray-400 hover:text-gray-200 text-sm pointer-coarse:min-h-11"
        >
          <X size={14} /> Cancel
        </button>
      </div>
    </form>
  );

  const refreshNotice = <RefreshFailureNotice what="body composition" show={refreshFailed} onRetry={refetch} />;

  if (entries.length === 0) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center justify-between gap-2 mb-2">
          <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Body Composition</h3>
          {!showForm && (
            <button
              type="button"
              onClick={openForm}
              className="flex items-center gap-1 px-2.5 py-1 border border-port-accent/40 rounded-lg text-xs text-port-accent hover:bg-port-accent/10 transition-colors pointer-coarse:min-h-11"
            >
              <Plus size={14} /> Add Entry
            </button>
          )}
        </div>
        {refreshNotice}
        {formElement}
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
      <div className="flex items-center justify-between gap-2 mb-4">
        <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
          Body Composition Over Time
        </h3>
        {!showForm && (
          <button
            type="button"
            onClick={openForm}
            className="flex items-center gap-1 px-2.5 py-1 border border-port-accent/40 rounded-lg text-xs text-port-accent hover:bg-port-accent/10 transition-colors pointer-coarse:min-h-11"
          >
            <Plus size={14} /> Add Entry
          </button>
        )}
      </div>
      {refreshNotice}
      {formElement}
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
