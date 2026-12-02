import { useState, useEffect, useCallback } from 'react';
import { clampPercent } from '../ui/ProgressBar';
import toast from '../ui/Toast';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import {Plus, Trash2, ChevronDown, ChevronRight,
  Activity, Pill, Heart, CheckCircle, Calendar, FlameKindling} from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import ListLoadError from '../ui/ListLoadError';
import StatusPill from '../ui/Pill';
import useListResource from '../../hooks/useListResource';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import {
  getEpigeneticInterventions,
  getEpigeneticCompliance,
  getEpigeneticRecommendations,
  addEpigeneticIntervention,
  logEpigeneticEntry,
  updateEpigeneticIntervention,
  deleteEpigeneticIntervention,
} from '../../services/apiMeatspace.js';

const CATEGORY_ICONS = {
  supplement: Pill,
  lifestyle: Heart,
  custom: Activity
};

const EVIDENCE_COLORS = {
  strong: 'bg-port-success/20 text-port-success border-port-success/30',
  moderate: 'bg-port-warning/20 text-port-warning border-port-warning/30',
  emerging: 'bg-port-accent/20 text-port-accent border-port-accent/30'
};

export default function EpigeneticTracker({ markerCategories = [] }) {
  const [interventions, setInterventions] = useState({});
  const [intError, setIntError] = useState(null);
  const [compliance, setCompliance] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [expandedRecs, setExpandedRecs] = useState({});
  const [expandedTracked, setExpandedTracked] = useState({});
  const [logAmounts, setLogAmounts] = useState({});
  const [loggingId, setLoggingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  // Custom intervention form
  const [customForm, setCustomForm] = useState({
    name: '', category: 'supplement', dosage: '', frequency: 'daily', trackingUnit: 'mg', notes: ''
  });

  const fetchData = useCallback(async () => {
    // A failed tracked-list read must stay distinct from an empty map: keep the last
    // good list and flag the error so Start Tracking is not offered for ids that may
    // already be tracked (addIntervention on an existing id rewrites its record).
    const [intData, compData] = await Promise.all([
      getEpigeneticInterventions({ silent: true }).catch((err) => ({ failed: err || new Error('request failed') })),
      getEpigeneticCompliance(30, { silent: true }).catch(() => null)
    ]);
    if (intData.failed) {
      setIntError(intData.failed);
    } else {
      setIntError(null);
      setInterventions(intData.interventions || {});
    }
    setCompliance(compData);
    setLoading(false);
  }, []);

  // Recommendations are read-only suggestions; a failed read gets its own error row
  // instead of reading as "nothing recommended".
  const fetchRecommendations = useCallback(
    () => getEpigeneticRecommendations(markerCategories, { silent: true }).then((data) => data?.recommendations || []),
    [markerCategories]
  );
  const { items: recommendations, state: recState, error: recError, retry: retryRecs } = useListResource(fetchRecommendations);

  useEffect(() => { fetchData(); }, [fetchData]);

  const handleAddCurated = useCallback(async (rec) => {
    const result = await addEpigeneticIntervention({
      id: rec.id,
      name: rec.name,
      category: rec.category,
      dosage: rec.dosageRange?.optimal || '',
      frequency: 'daily',
      trackingUnit: rec.trackingUnit,
      notes: ''
    }).catch(() => null);
    if (result) {
      toast.success(`Tracking ${rec.name}`);
      await fetchData();
    }
  }, [fetchData]);

  const [handleAddCustom, addingCustom] = useAsyncAction(async () => {
    if (!customForm.name.trim()) {
      toast.error('Name is required');
      return;
    }
    const result = await addEpigeneticIntervention(customForm).catch(() => null);
    if (result) {
      toast.success(`Tracking ${customForm.name}`);
      setCustomForm({ name: '', category: 'supplement', dosage: '', frequency: 'daily', trackingUnit: 'mg', notes: '' });
      setShowAdd(false);
      await fetchData();
    }
  });

  const handleLog = useCallback(async (id) => {
    const amount = parseFloat(logAmounts[id]);
    if (isNaN(amount) || amount < 0) {
      toast.error('Enter a valid amount');
      return;
    }
    setLoggingId(id);
    const result = await logEpigeneticEntry(id, { amount }).catch(() => null);
    if (result) {
      toast.success('Logged');
      setLogAmounts(prev => ({ ...prev, [id]: '' }));
      await fetchData();
    }
    setLoggingId(null);
  }, [logAmounts, fetchData]);

  const handleToggleActive = useCallback(async (id, active) => {
    await updateEpigeneticIntervention(id, { active: !active }).catch(() => null);
    await fetchData();
  }, [fetchData]);

  const handleDelete = useCallback(async (id, name) => {
    // A 204 resolves to null, so success is "did not reject", never a truthy body.
    const removed = await deleteEpigeneticIntervention(id).then(() => true, () => false);
    if (!removed) return;
    toast.success(`Removed ${name}`);
    await fetchData();
  }, [fetchData]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  const trackedList = Object.entries(interventions);
  const trackedIds = new Set(trackedList.map(([, i]) => i.id));
  const untrackedRecs = recommendations.filter(r => !trackedIds.has(r.id));

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h3 className="text-lg font-semibold text-white flex items-center gap-2">
            <FlameKindling size={20} className="text-orange-400" />
            Epigenetic Lifestyle Interventions
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Track neuroprotective supplements and lifestyle practices that modify genetic risk through epigenetic mechanisms.
          </p>
        </div>
        <button
          type="button"
          aria-expanded={showAdd}
          onClick={() => setShowAdd(!showAdd)}
          className="flex items-center gap-1.5 px-3 py-2 bg-port-accent/20 text-port-accent border border-port-accent/30 rounded text-sm hover:bg-port-accent/30 transition-colors"
        >
          <Plus size={14} />
          Custom Intervention
        </button>
      </div>

      {/* Custom Intervention Form */}
      {showAdd && (
        <div className="p-4 rounded bg-port-card border border-port-border space-y-3">
          <h4 className="text-sm font-medium text-white">Add Custom Intervention</h4>
          <div className="grid grid-cols-2 gap-3">
            <input
              type="text"
              value={customForm.name}
              onChange={(e) => setCustomForm(prev => ({ ...prev, name: e.target.value }))}
              placeholder="Intervention name"
              aria-label="Intervention name"
              className="col-span-2 px-3 py-2 bg-port-bg border border-port-border rounded text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent"
            />
            <select
              aria-label="Category"
              value={customForm.category}
              onChange={(e) => setCustomForm(prev => ({ ...prev, category: e.target.value }))}
              className="px-3 py-2 bg-port-bg border border-port-border rounded text-sm text-white focus:outline-hidden"
            >
              <option value="supplement">Supplement</option>
              <option value="lifestyle">Lifestyle</option>
              <option value="custom">Custom</option>
            </select>
            <select
              aria-label="Frequency"
              value={customForm.frequency}
              onChange={(e) => setCustomForm(prev => ({ ...prev, frequency: e.target.value }))}
              className="px-3 py-2 bg-port-bg border border-port-border rounded text-sm text-white focus:outline-hidden"
            >
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="as_needed">As Needed</option>
            </select>
            <input
              type="text"
              value={customForm.dosage}
              onChange={(e) => setCustomForm(prev => ({ ...prev, dosage: e.target.value }))}
              placeholder="Target dosage (e.g. 5g/day)"
              aria-label="Target dosage"
              className="px-3 py-2 bg-port-bg border border-port-border rounded text-sm text-white placeholder-gray-600 focus:outline-hidden"
            />
            <input
              type="text"
              value={customForm.trackingUnit}
              onChange={(e) => setCustomForm(prev => ({ ...prev, trackingUnit: e.target.value }))}
              placeholder="Unit (g, mg, min, etc.)"
              aria-label="Tracking unit"
              className="px-3 py-2 bg-port-bg border border-port-border rounded text-sm text-white placeholder-gray-600 focus:outline-hidden"
            />
          </div>
          <div className="flex gap-2">
            <button
              onClick={handleAddCustom}
              disabled={addingCustom}
              className="px-3 py-1.5 bg-port-accent/20 text-port-accent border border-port-accent/30 rounded text-sm hover:bg-port-accent/30 disabled:opacity-50"
            >
              Add
            </button>
            <button
              onClick={() => setShowAdd(false)}
              className="px-3 py-1.5 bg-port-card border border-port-border rounded text-sm text-gray-400 hover:text-white"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Compliance Summary */}
      {compliance && Object.keys(compliance.summary).length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Object.entries(compliance.summary).map(([id, s]) => (
            <div key={id} className="p-3 rounded bg-port-card border border-port-border">
              <div className="text-xs text-gray-500 truncate">{s.name}</div>
              <div className="flex items-center gap-2 mt-1">
                <div
                  className="flex-1 h-1.5 bg-port-bg rounded-full overflow-hidden"
                  role="progressbar"
                  aria-label={`${s.name} compliance`}
                  aria-valuenow={clampPercent(Math.round(s.compliance * 100))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full transition-all ${
                      s.compliance >= 0.8 ? 'bg-port-success' :
                      s.compliance >= 0.5 ? 'bg-port-warning' : 'bg-port-error'
                    }`}
                    style={{ width: `${Math.round(s.compliance * 100)}%` }}
                  />
                </div>
                <span className="text-xs font-mono text-white">{Math.round(s.compliance * 100)}%</span>
              </div>
              {s.streak > 0 && (
                <div className="text-xs text-orange-400 mt-1 flex items-center gap-1">
                  <FlameKindling size={10} />
                  {s.streak}d streak
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {intError && (
        <ListLoadError what="tracked interventions" error={intError} onRetry={fetchData} />
      )}

      {/* Currently Tracked */}
      {trackedList.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Tracking ({trackedList.length})</h4>
          {trackedList.map(([key, intervention]) => {
            const Icon = CATEGORY_ICONS[intervention.category] || Activity;
            const isExpanded = expandedTracked[key];
            const recentLogs = intervention.logs?.slice(-7) || [];

            return (
              <div key={key} className="rounded bg-port-card border border-port-border overflow-hidden">
                <button
                  type="button"
                  aria-expanded={Boolean(isExpanded)}
                  onClick={() => setExpandedTracked(prev => ({ ...prev, [key]: !prev[key] }))}
                  className="w-full flex items-center gap-3 p-3 text-left hover:bg-white/5 transition-colors"
                >
                  <Icon aria-hidden="true" size={16} className={intervention.active ? 'shrink-0 text-port-success' : 'shrink-0 text-gray-600'} />
                  <span className="flex flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={`text-sm font-medium ${intervention.active ? 'text-white' : 'text-gray-500'}`}>
                      {intervention.name}
                    </span>
                    {!intervention.active && <StatusPill size="xs">Paused</StatusPill>}
                  </span>
                  {intervention.dosage && (
                    <span className="text-xs text-gray-500">{intervention.dosage}</span>
                  )}
                  <span className="text-xs text-gray-600">{intervention.frequency}</span>
                  {isExpanded ? <ChevronDown size={14} className="text-gray-500" /> : <ChevronRight size={14} className="text-gray-500" />}
                </button>

                {isExpanded && (
                  <div className="px-3 pb-3 space-y-3 border-t border-port-border/50">
                    {/* Quick log */}
                    <div className="flex items-center gap-2 mt-3">
                      <input
                        type="number"
                        value={logAmounts[key] || ''}
                        onChange={(e) => setLogAmounts(prev => ({ ...prev, [key]: e.target.value }))}
                        onKeyDown={(e) => e.key === 'Enter' && handleLog(key)}
                        placeholder={`Amount (${intervention.trackingUnit})`}
                        aria-label={`Amount to log for ${intervention.name}`}
                        className="flex-1 max-w-[160px] px-3 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent font-mono"
                        min="0"
                        step="any"
                      />
                      <span className="text-xs text-gray-500">{intervention.trackingUnit}</span>
                      <button
                        onClick={() => handleLog(key)}
                        disabled={loggingId === key}
                        className="flex items-center gap-1 px-3 py-1.5 bg-port-success/20 text-port-success border border-port-success/30 rounded text-sm hover:bg-port-success/30 disabled:opacity-50"
                      >
                        {loggingId === key ? <BrailleSpinner /> : <CheckCircle size={12} />}
                        Log Today
                      </button>
                    </div>

                    {/* Recent log history */}
                    {recentLogs.length > 0 && (
                      <div className="flex gap-1 items-end">
                        <Calendar size={12} className="text-gray-600 mb-0.5" />
                        <div className="flex gap-1">
                          {recentLogs.map(log => (
                            <div
                              key={log.id}
                              title={`${log.date}: ${log.amount} ${log.unit}`}
                              className="w-6 h-6 rounded bg-port-success/20 border border-port-success/30 flex items-center justify-center text-[10px] text-port-success font-mono"
                            >
                              {log.amount}
                            </div>
                          ))}
                        </div>
                        <span className="text-[10px] text-gray-600 ml-1">last 7 entries</span>
                      </div>
                    )}

                    {/* Actions */}
                    <div className="flex gap-2 text-xs">
                      <button
                        onClick={() => handleToggleActive(key, intervention.active)}
                        className="px-2 py-1 bg-port-bg border border-port-border rounded text-gray-400 hover:text-white"
                      >
                        {intervention.active ? 'Pause' : 'Resume'}
                      </button>
                      {isConfirming(key) ? (
                        <ConfirmButtonPair
                          prompt="Delete?"
                          confirmIcon={Trash2}
                          ariaLabel={`Confirm delete ${intervention.name}`}
                          onConfirm={() => confirmDelete(() => handleDelete(key, intervention.name))}
                          onCancel={cancelDelete}
                        />
                      ) : (
                        <button
                          aria-label={`Delete ${intervention.name}`}
                          onClick={() => requestDelete(key)}
                          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-1 bg-port-error/10 border border-port-error/20 rounded text-port-error hover:bg-port-error/20"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Recommended Interventions (not yet tracked) */}
      {recState === 'error' && (
        <ListLoadError what="recommended interventions" error={recError} onRetry={retryRecs} />
      )}
      {!intError && untrackedRecs.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
            Recommended Interventions ({untrackedRecs.length})
          </h4>
          <p className="text-xs text-gray-600">
            Evidence-based interventions targeting your genetic risk markers. Click to learn more and start tracking.
          </p>
          {untrackedRecs.map(rec => {
            const Icon = CATEGORY_ICONS[rec.category] || Activity;
            const isExpanded = expandedRecs[rec.id];

            return (
              <div key={rec.id} className="rounded bg-port-card border border-port-border overflow-hidden">
                <button
                  type="button"
                  aria-expanded={Boolean(isExpanded)}
                  onClick={() => setExpandedRecs(prev => ({ ...prev, [rec.id]: !prev[rec.id] }))}
                  className="w-full flex items-center gap-3 p-3 text-left hover:bg-white/5 transition-colors"
                >
                  <Icon size={16} className="text-port-accent-2" />
                  <span className="text-sm font-medium text-white flex-1">{rec.name}</span>
                  <span className={`px-1.5 py-0.5 rounded text-xs border ${EVIDENCE_COLORS[rec.evidenceLevel] || EVIDENCE_COLORS.emerging}`}>
                    {rec.evidenceLevel}
                  </span>
                  {isExpanded ? <ChevronDown size={14} className="text-gray-500" /> : <ChevronRight size={14} className="text-gray-500" />}
                </button>

                {isExpanded && (
                  <div className="px-3 pb-3 space-y-3 border-t border-port-border/50">
                    <p className="text-sm text-gray-400 mt-2">{rec.mechanism}</p>

                    <div className="flex flex-wrap gap-3 text-xs">
                      <div>
                        <span className="text-gray-500">Optimal: </span>
                        <span className="text-white">{rec.dosageRange?.optimal}</span>
                      </div>
                      <div>
                        <span className="text-gray-500">Range: </span>
                        <span className="text-white">{rec.dosageRange?.min}–{rec.dosageRange?.max} {rec.dosageRange?.unit}</span>
                      </div>
                      <div>
                        <span className="text-gray-500">Targets: </span>
                        <span className="text-port-accent-2">{rec.targetMarkers.join(', ')}</span>
                      </div>
                    </div>

                    {rec.references?.length > 0 && (
                      <div className="text-xs text-gray-600 space-y-0.5">
                        {rec.references.map((ref, i) => (
                          <div key={i}>{ref}</div>
                        ))}
                      </div>
                    )}

                    <button
                      onClick={() => handleAddCurated(rec)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-port-accent-2/20 text-port-accent-2 border border-port-accent-2/30 rounded text-sm hover:bg-port-accent-2/30"
                    >
                      <Plus size={14} />
                      Start Tracking
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {trackedList.length === 0 && untrackedRecs.length === 0 && (
        <div className="text-center py-6 text-gray-500 text-sm">
          <FlameKindling className="w-8 h-8 mx-auto mb-2 opacity-50" />
          <p>Upload genome data and scan markers to get personalized neuroprotective recommendations.</p>
        </div>
      )}

      <p className="text-xs text-gray-600">
        These recommendations are informational — consult a healthcare provider before starting any supplementation program.
      </p>
    </div>
  );
}
