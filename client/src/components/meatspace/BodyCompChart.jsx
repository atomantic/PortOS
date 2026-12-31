import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend
} from '../ui/charts';
import { Plus, X, Check } from '../icons';
import { getBodyHistory, addBodyEntry, removeBodyEntry } from '../../services/apiMeatspace.js';
import { SkeletonCard, SkeletonRegion } from '../ui/Skeleton';
import LoadFailureNotice, { RefreshFailureNotice } from './LoadFailureNotice';
import { useMeatspaceResource } from './useMeatspaceResource';
import DeletableHealthRow from './DeletableHealthRow';
import { useHealthEntryForm } from './useHealthEntryForm.js';
import { parseOptionalNumber } from './mapHealthValidationErrors.js';
import { FormField } from '../ui/FormField';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import useChartColors from '../../hooks/useChartColors.js';
import { formatMonthDay, formatPercent, formatWeight } from '../../lib/formatters.js';

const EMPTY_FORM = {
  date: '',
  weightLbs: '',
  weightKg: '',
  fatPct: '',
  musclePct: '',
  boneMass: '',
  temperature: ''
};

const NO_ENTRIES = [];
const fetchBodyHistory = () => getBodyHistory({ silent: true });
const BODY_RESOURCES = ['body', 'healthBody'];

export default function BodyCompChart() {
  const chartColors = useChartColors();
  const { data: history, loading, failed, refreshFailed, refetch, updateData } = useMeatspaceResource(BODY_RESOURCES, fetchBodyHistory);
  const entries = Array.isArray(history) ? history : NO_ENTRIES;
  const setEntries = (update) => updateData(prev => update(Array.isArray(prev) ? prev : NO_ENTRIES));
  const [removingId, setRemovingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const {
    showForm, focusRef, form, setForm, saving, fieldErrors, formError,
    openForm, closeForm, handleSave,
  } = useHealthEntryForm({
    initialForm: EMPTY_FORM,
    fallbackError: 'Failed to save entry',
    onSave: (draft) => {
      const payload = {};
      if (draft.date) payload.date = draft.date;
      for (const key of ['weightLbs', 'weightKg', 'fatPct', 'musclePct', 'boneMass', 'temperature']) {
        const parsed = parseOptionalNumber(draft[key]);
        if (parsed !== undefined) payload[key] = parsed;
      }
      return addBodyEntry(payload, { silent: true });
    },
    onSuccess: (entry) => {
      setEntries(prev => {
        const entryId = entry.id || entry.date;
        const others = prev.filter(row => (row.id || row.date) !== entryId);
        return [...others, entry].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      });
    },
  });

  if (loading) {
    return (
      <SkeletonRegion label="Loading body composition chart">
        <SkeletonCard />
      </SkeletonRegion>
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
        <FormField label="Date" labelClassName="text-xs text-gray-500" error={fieldErrors.date} errorClassName="text-xs text-port-error mt-1">
          <input
            ref={focusRef}
            id="body-date"
            type="date"
            value={form.date}
            onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
          />
        </FormField>
        <FormField label="Weight (lbs)" labelClassName="text-xs text-gray-500" error={fieldErrors.weightLbs} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
        <FormField label="Weight (kg)" labelClassName="text-xs text-gray-500" error={fieldErrors.weightKg} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
        <FormField label="Body Fat %" labelClassName="text-xs text-gray-500" error={fieldErrors.fatPct} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
        <FormField label="Muscle %" labelClassName="text-xs text-gray-500" error={fieldErrors.musclePct} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
        <FormField label="Bone Mass" labelClassName="text-xs text-gray-500" error={fieldErrors.boneMass} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
        <FormField label="Temperature" labelClassName="text-xs text-gray-500" error={fieldErrors.temperature} errorClassName="text-xs text-port-error mt-1">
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
        </FormField>
      </div>
      {formError && <p role="alert" className="text-xs text-port-error mb-3">{formError}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={saving}
          className="port-studio-btn port-btn-tint flex items-center gap-1 px-3 py-1 rounded text-sm disabled:opacity-40 pointer-coarse:min-h-11"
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
              ref={focusRef}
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
            ref={focusRef}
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
          const weightLabel = formatWeight(entry.weightLbs, { fallback: 'Logged' });
          return (
            <DeletableHealthRow
              key={id}
              removing={removingId === id}
              onExited={() => {
                setEntries(prev => prev.filter(row => (row.id || row.date) !== id));
                setRemovingId(null);
              }}
              confirming={isConfirming(id)}
              deleteLabel={`body entry ${entry.date}`}
              onRequestDelete={() => requestDelete(id)}
              onCancelDelete={cancelDelete}
              onConfirmDelete={() => confirmDelete(async () => {
                const removed = await removeBodyEntry(id).catch(() => null);
                if (removed) setRemovingId(id);
              })}
            >
              <span className="text-sm font-mono text-gray-400">{entry.date}</span>
              <span className="text-sm text-gray-300">{weightLabel}</span>
            </DeletableHealthRow>
          );
        })}
      </div>
    </div>
  );
}
