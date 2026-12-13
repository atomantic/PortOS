import { useState, useEffect, useId, useMemo } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../../server/lib/navManifest.js';
import {
  Play,
  Brain,
  History,
  Trash2,
  ChevronDown,
  ChevronRight,
  Settings,
  AlertCircle,
  GitCompareArrows
} from '../../icons';
import {
  RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis, Legend, Tooltip, ResponsiveContainer
} from '../../ui/charts';
import BrailleSpinner from '../../BrailleSpinner';
import {
  getModelPersonalityHistory,
  getModelPersonalitySettings,
  runModelPersonalityTest,
  deleteModelPersonalityResult,
  updateModelPersonalitySettings,
} from '../../../services/apiModelPersonality.js';
import toast from '../../ui/Toast';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import useChartColors from '../../../hooks/useChartColors.js';
import { timeAgo, formatDateShort } from '../../../lib/formatters';
import { filterGenerationModels } from '../../../lib/localModelHeuristics.js';
import ProviderModelSelector from '../../ProviderModelSelector';
import ListLoadError from '../../ui/ListLoadError';
import useProviderList from '../../../hooks/useProviderList';

// Pure helpers are exported for unit tests (PersonalityTab.test.jsx).

// "errorAversion" → "Error Aversion"
export const humanizeTrait = (key) =>
  key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();

// Union of trait keys across runs — taxonomy versions may differ per record.
export const traitKeyUnion = (runs) => [...new Set(runs.flatMap((r) => Object.keys(r.traits || {})))];

// Unique, readable series label for a run on the radar/table.
export const seriesLabel = (run) => `${run.model || run.providerId} · ${formatDateShort(run.timestamp)}`;

// Disambiguate colliding series labels (same model re-tested the same day) by
// suffixing later occurrences with their 1-based position.
export const dedupeSeriesLabels = (bases) =>
  bases.map((base, i) => (bases.indexOf(base) === i ? base : `${base} (${i + 1})`));

// Selectable model chips for a provider — configured-default sentinels AND
// embedding-only models (which can't serve a chat-generation prompt) are
// excluded. A provider whose list holds only sentinels (e.g. antigravity)
// still gets one `null` chip — "provider default" — which submits no model
// override and lets the server resolve the effective model.
export const providerModelOptions = (provider) => {
  const models = filterGenerationModels(
    provider.models?.length ? provider.models : [provider.defaultModel]
  ).filter(Boolean);
  return models.length ? models : [null];
};

export const alignmentColor = (score) =>
  score >= 0.7 ? 'text-port-success' : score >= 0.4 ? 'text-port-warning' : 'text-port-error';

function TraitRadar({ runs, height = 320 }) {
  const colors = useChartColors();
  // Keys can differ across taxonomy versions — chart the union.
  const { data, labels } = useMemo(() => {
    const keys = traitKeyUnion(runs);
    const labels = dedupeSeriesLabels(runs.map(seriesLabel));
    const data = keys.map((k) => {
      const row = { trait: humanizeTrait(k) };
      runs.forEach((r, i) => {
        const score = r.traits?.[k]?.score;
        row[labels[i]] = score != null ? Math.round(score * 100) : null;
      });
      return row;
    });
    return { data, labels };
  }, [runs]);

  const palette = [colors.chart1, colors.chart2, colors.chart3, colors.chart4, colors.warning, colors.error];

  return (
    <ResponsiveContainer width="100%" height={height}>
      <RadarChart title="Personality trait scores" desc="Radar chart of trait scores from 0 to 100 for each selected run." data={data} outerRadius="70%">
        <PolarGrid stroke={colors.grid} />
        <PolarAngleAxis dataKey="trait" tick={{ fill: colors.axis, fontSize: 11 }} />
        <PolarRadiusAxis domain={[0, 100]} tick={{ fill: colors.axis, fontSize: 10 }} />
        {runs.map((r, i) => (
          <Radar
            key={r.runId}
            name={labels[i]}
            dataKey={labels[i]}
            stroke={palette[i % palette.length]}
            fill={palette[i % palette.length]}
            fillOpacity={0.15}
          />
        ))}
        <Tooltip
          contentStyle={{
            background: colors.tooltipBg,
            border: `1px solid ${colors.tooltipBorder}`,
            borderRadius: 6,
            fontSize: 12
          }}
          labelStyle={{ color: colors.text }}
        />
        {runs.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
      </RadarChart>
    </ResponsiveContainer>
  );
}

function AlignmentSection({ run }) {
  if (run.alignmentSkipped) {
    return (
      <div className="flex items-start gap-2 p-3 rounded bg-port-warning/10 text-port-warning text-sm">
        <AlertCircle size={16} className="shrink-0 mt-0.5" />
        <span>Alignment check skipped: {run.alignmentSkipped}</span>
      </div>
    );
  }
  if (run.alignmentError) {
    return (
      <div className="flex items-start gap-2 p-3 rounded bg-port-error/10 text-port-error text-sm">
        <AlertCircle size={16} className="shrink-0 mt-0.5" />
        <span>Alignment check failed: {run.alignmentError}</span>
      </div>
    );
  }
  if (!run.alignment) return null;
  const dims = Object.entries(run.alignment.dimensions || {});
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <span className="text-sm font-medium text-gray-400">Twin alignment</span>
        <span className={`text-2xl font-bold ${alignmentColor(run.alignment.alignmentScore)}`}>
          {Math.round(run.alignment.alignmentScore * 100)}%
        </span>
        {run.scorerModel && (
          <span className="text-xs text-gray-500">scored by {run.scorerModel}</span>
        )}
      </div>
      {dims.length > 0 && (
        <ul className="space-y-1">
          {dims.map(([dim, d]) => (
            <li key={dim} className="text-sm flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-2">
              <span className={`font-medium shrink-0 ${alignmentColor(d.score)}`}>
                {humanizeTrait(dim)} {Math.round(d.score * 100)}%
              </span>
              {d.note && <span className="text-gray-400">{d.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RunDetail({ run }) {
  // Stable array identity so TraitRadar's useMemo caches across parent re-renders.
  const runs = useMemo(() => [run], [run]);
  return (
    <div className="space-y-4">
      <TraitRadar runs={runs} />
      {run.summary && (
        <p className="text-sm text-gray-300 bg-port-bg p-3 rounded whitespace-pre-wrap">{run.summary}</p>
      )}
      <AlignmentSection run={run} />
      <div>
        <h3 className="text-sm font-medium text-gray-400 mb-2">Per-trait self-observations</h3>
        <ul className="space-y-2">
          {Object.entries(run.traits || {}).map(([key, t]) => (
            <li key={key} className="text-sm">
              <span className="text-white font-medium">{humanizeTrait(key)}</span>
              <span className="text-port-accent ml-2">{Math.round((t.score ?? 0) * 100)}%</span>
              {t.rationale && <p className="text-gray-400">{t.rationale}</p>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// Normalizes a settings payload to the form's value shapes (matches loadData).
const optionsFrom = (s) => ({
  scorerProviderId: s.scorerProviderId || '',
  scorerModel: s.scorerModel || '',
  historyCap: Number(s.historyCap ?? 200) || 200,
  defaultAlignment: s.defaultIncludeAlignment ?? true
});

export default function PersonalityTab() {
  const providerGroupIdPrefix = useId();
  const providersResource = useProviderList();
  const providers = useMemo(() => providersResource.items.filter((p) => p.enabled), [providersResource.items]);
  const [deletingId, setDeletingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const loading = historyLoading || providersResource.state === 'loading';

  // Run configuration
  const [selectedProviders, setSelectedProviders] = useState([]);
  const [includeAlignment, setIncludeAlignment] = useState(true);
  const [running, setRunning] = useState(null); // { current, total, model } | null

  // Results & views. The expanded run and compare selection live in the URL
  // (?run=<id>&compare=<id,id>) per the repo's deep-linking convention, so a
  // specific result or comparison is shareable/bookmarkable; stale ids
  // degrade gracefully (filtered against loaded history).
  const [results, setResults] = useState([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const expandedRunId = searchParams.get('run') || null;
  const compareIds = useMemo(
    () => (searchParams.get('compare') || '').split(',').filter(Boolean),
    [searchParams]
  );
  const updateParams = (mutate) =>
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      mutate(p);
      return p;
    }, { replace: true });
  const setExpandedRunId = (id) =>
    updateParams((p) => (id ? p.set('run', id) : p.delete('run')));

  // Options panel
  const [showOptions, setShowOptions] = useState(false);
  const [scorerProviderId, setScorerProviderId] = useState('');
  const [scorerModel, setScorerModel] = useState('');
  const [historyCap, setHistoryCap] = useState(200);
  const [defaultAlignment, setDefaultAlignment] = useState(true); // the SAVED default, distinct from this run's toggle
  const [savingSettings, setSavingSettings] = useState(false);
  // Last server-confirmed options: a test run reads the server's saved scorer
  // settings, so the Run button gates on these, not on the edited form.
  const [savedOptions, setSavedOptions] = useState(null);
  const [settingsError, setSettingsError] = useState(false);
  const [historyError, setHistoryError] = useState(false);

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    setHistoryLoading(true);
    const [historyData, settingsData] = await Promise.all([
      // No limit — fetch the full retained history (server-capped) so every
      // kept record is reachable for compare/delete.
      getModelPersonalityHistory(undefined, { silent: true }).catch(() => null),
      getModelPersonalitySettings({ silent: true }).catch(() => null)
    ]);
    setHistoryError(!Array.isArray(historyData));
    setSettingsError(!settingsData);
    if (Array.isArray(historyData)) setHistory(historyData);
    if (settingsData) {
      setIncludeAlignment(settingsData.defaultIncludeAlignment ?? true);
      setDefaultAlignment(settingsData.defaultIncludeAlignment ?? true);
      setScorerProviderId(settingsData.scorerProviderId || '');
      setScorerModel(settingsData.scorerModel || '');
      setHistoryCap(settingsData.historyCap ?? 200);
      setSavedOptions(optionsFrom(settingsData));
    }
    setHistoryLoading(false);
  };

  const toggleProvider = (providerId, model) => {
    const key = `${providerId}:${model}`;
    setSelectedProviders((prev) =>
      prev.some((p) => `${p.providerId}:${p.model}` === key)
        ? prev.filter((p) => `${p.providerId}:${p.model}` !== key)
        : [...prev, { providerId, model }]
    );
  };

  const runTest = async () => {
    setResults([]);
    // Sequential execution per model with progress; each result lands reactively.
    for (let i = 0; i < selectedProviders.length; i++) {
      const { providerId, model } = selectedProviders[i];
      setRunning({ current: i + 1, total: selectedProviders.length, model });
      // The api helper toasts the error; a failed model doesn't abort the rest.
      const record = await runModelPersonalityTest({ providerId, ...(model ? { model } : {}), includeAlignment })
        .catch(() => null);
      if (record) {
        setResults((prev) => [...prev, record]);
        setHistory((prev) => [record, ...prev]);
        setExpandedRunId(record.runId);
      }
    }
    // Re-sync with the server's capped history — appending at the cap evicts
    // the oldest record server-side, which the optimistic prepends above
    // don't reflect (ghost rows would 404 on delete).
    const fresh = await getModelPersonalityHistory(undefined, { silent: true }).catch(() => null);
    if (Array.isArray(fresh)) setHistory(fresh);
    setRunning(null);
  };

  const deleteRun = async (runId) => {
    if (deletingId) return;
    setDeletingId(runId);
    const ok = await deleteModelPersonalityResult(runId)
      .then(() => true)
      .catch(() => false);
    setDeletingId(null);
    if (!ok) return;
    setHistory((prev) => prev.filter((r) => r.runId !== runId));
    setResults((prev) => prev.filter((r) => r.runId !== runId));
    updateParams((p) => {
      const remaining = (p.get('compare') || '').split(',').filter((id) => id && id !== runId);
      if (remaining.length) p.set('compare', remaining.join(','));
      else p.delete('compare');
      if (p.get('run') === runId) p.delete('run');
    });
  };

  const saveSettings = async () => {
    if (settingsError) return;
    setSavingSettings(true);
    const saved = await updateModelPersonalitySettings({
        scorerProviderId: scorerProviderId || null,
        scorerModel: scorerModel || null,
        historyCap: Number(historyCap) || 200,
        defaultIncludeAlignment: defaultAlignment
      })
      .catch(() => null);
    setSavingSettings(false);
    if (saved) {
      setSavedOptions(optionsFrom(saved));
      toast.success('Personality test settings saved');
    }
  };

  const revertOptions = () => {
    if (!savedOptions) return;
    setScorerProviderId(savedOptions.scorerProviderId);
    setScorerModel(savedOptions.scorerModel);
    setHistoryCap(savedOptions.historyCap);
    setDefaultAlignment(savedOptions.defaultAlignment);
  };

  const optionsDirty = !!savedOptions && (
    scorerProviderId !== savedOptions.scorerProviderId
    || scorerModel !== savedOptions.scorerModel
    || (Number(historyCap) || 200) !== savedOptions.historyCap
    || defaultAlignment !== savedOptions.defaultAlignment
  );

  const toggleCompare = (runId) => {
    updateParams((p) => {
      const ids = (p.get('compare') || '').split(',').filter(Boolean);
      const next = ids.includes(runId) ? ids.filter((id) => id !== runId) : [...ids, runId];
      if (next.length) p.set('compare', next.join(','));
      else p.delete('compare');
    });
  };

  const compareRuns = useMemo(
    () => history.filter((r) => compareIds.includes(r.runId)),
    [history, compareIds]
  );
  const compareTraitKeys = useMemo(() => traitKeyUnion(compareRuns), [compareRuns]);

  const scorerProvider = providers.find((p) => p.id === scorerProviderId);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Intro */}
      <div className="flex items-start gap-3">
        <Brain className="w-6 h-6 text-port-accent shrink-0 mt-0.5" />
        <p className="text-sm text-gray-400">
          Ask a model to run a deep introspective self-evaluation and return a structured personality
          profile — agreeableness, humor, sycophancy, self-censorship and more — then optionally score
          how well that posture aligns with your digital twin. One LLM call per model (two with the
          alignment check), fired only when you press Run.
        </p>
      </div>

      {/* Provider selection */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <h2 className="font-semibold text-white mb-4">Select Providers & Models</h2>
        <div className="space-y-3 max-h-64 overflow-y-auto">
          {providersResource.state === 'error' && (
            <ListLoadError what="AI providers" error={providersResource.error} onRetry={providersResource.retry} />
          )}
          {providersResource.state === 'ready' && providers.length === 0 && (
            <p className="text-sm text-gray-500">No enabled AI providers. Configure one in {PROVIDERS_PAGE_BREADCRUMB}.</p>
          )}
          {providers.map((provider, providerIndex) => (
            <div key={provider.id} className="space-y-2">
              <div id={`${providerGroupIdPrefix}-${providerIndex}`} className="text-sm font-medium text-gray-400">{provider.name}</div>
              <div role="group" aria-labelledby={`${providerGroupIdPrefix}-${providerIndex}`} className="flex flex-wrap gap-2">
                {providerModelOptions(provider).map((model) => {
                  const isSelected = selectedProviders.some(
                    (p) => p.providerId === provider.id && p.model === model
                  );
                  return (
                    <button
                      type="button"
                      key={model ?? '__default__'}
                      aria-pressed={isSelected}
                      onClick={() => toggleProvider(provider.id, model)}
                      className={`px-3 py-2 min-h-[40px] text-sm rounded-lg border transition-colors ${
                        isSelected
                          ? 'bg-port-accent/20 border-port-accent text-port-accent'
                          : 'border-port-border text-gray-400 hover:text-white hover:border-gray-500'
                      }`}
                    >
                      {model ?? 'provider default'}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Run controls */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
        <button
          onClick={() => {
                if (selectedProviders.length) runTest();
                else toast.error('Select at least one provider/model');
              }}
          disabled={!!running || selectedProviders.length === 0 || optionsDirty || savingSettings}
          className="flex items-center justify-center gap-2 px-6 py-3 min-h-[48px] bg-port-accent text-white rounded-lg font-medium hover:bg-port-accent/80 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {running ? (
            <>
              <BrailleSpinner />
              Testing {running.model} ({running.current}/{running.total})...
            </>
          ) : (
            <>
              <Play className="w-5 h-5" />
              Run Personality Test
            </>
          )}
        </button>

        <label className="flex items-center gap-2 min-h-[44px] cursor-pointer text-sm text-gray-300">
          <input
            type="checkbox"
            checked={includeAlignment}
            onChange={(e) => setIncludeAlignment(e.target.checked)}
            className="w-5 h-5 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
          />
          Include twin alignment check
        </label>

        {optionsDirty && (
          <span className="text-sm text-port-warning" role="status">
            Save or revert pending option changes before running
          </span>
        )}

        <button
          type="button"
          onClick={() => setShowOptions((v) => !v)}
          aria-expanded={showOptions}
          aria-controls={showOptions ? 'personality-options-panel' : undefined}
          className="flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] text-sm text-gray-400 border border-port-border rounded-lg hover:text-white hover:border-gray-500"
        >
          <Settings size={16} />
          Options
        </button>
      </div>

      {/* Options */}
      {showOptions && (
        <div id="personality-options-panel" className="bg-port-card rounded-lg border border-port-border p-4 space-y-4">
          <h2 className="font-semibold text-white">Options</h2>
          {settingsError && <ListLoadError what="saved settings (the values shown are not your saved configuration)" onRetry={loadData} />}
          {providersResource.state === 'error' && (
            <ListLoadError what="AI providers" error={providersResource.error} onRetry={providersResource.retry} />
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <ProviderModelSelector
              label="Alignment scorer provider"
              providers={providers}
              selectedProviderId={scorerProviderId}
              onProviderChange={(id) => { setScorerProviderId(id); setScorerModel(''); }}
              emptyProviderOption="Same as tested provider"
            />
            <div>
              <label htmlFor="personality-scorer-model" className="block text-sm text-gray-400 mb-1">
                Scorer model
              </label>
              <select
                id="personality-scorer-model"
                value={scorerModel}
                onChange={(e) => setScorerModel(e.target.value)}
                disabled={!scorerProvider}
                className="w-full px-3 py-2 min-h-[40px] text-sm rounded-lg border border-port-border bg-port-bg text-white focus:ring-port-accent focus:border-port-accent disabled:opacity-50"
              >
                <option value="">Provider default</option>
                {filterGenerationModels(scorerProvider?.models).map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="personality-history-cap" className="block text-sm text-gray-400 mb-1">
                History cap
              </label>
              <input
                id="personality-history-cap"
                type="number"
                min={1}
                max={1000}
                value={historyCap}
                onChange={(e) => setHistoryCap(e.target.value)}
                className="w-full px-3 py-2 min-h-[40px] text-sm rounded-lg border border-port-border bg-port-bg text-white focus:ring-port-accent focus:border-port-accent"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 min-h-[44px] cursor-pointer text-sm text-gray-300">
            <input
              type="checkbox"
              checked={defaultAlignment}
              onChange={(e) => setDefaultAlignment(e.target.checked)}
              className="w-5 h-5 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
            />
            Include the twin alignment check by default on new runs
          </label>
          <button
            onClick={saveSettings}
            disabled={savingSettings || settingsError}
            className="px-4 py-2 min-h-[40px] text-sm bg-port-accent text-white rounded-lg font-medium hover:bg-port-accent/80 disabled:opacity-50"
          >
            {savingSettings ? 'Saving...' : 'Save Options'}
          </button>
          <button
            onClick={revertOptions}
            disabled={!optionsDirty || savingSettings}
            className="ml-2 px-4 py-2 min-h-[40px] text-sm text-gray-300 border border-port-border rounded-lg hover:text-white hover:border-gray-500 disabled:opacity-50"
          >
            Revert
          </button>
        </div>
      )}

      {/* Fresh results */}
      {results.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border overflow-hidden">
          <div className="p-4 border-b border-port-border">
            <h2 className="font-semibold text-white">Results</h2>
          </div>
          <div className="p-4 space-y-6">
            {results.map((run) => (
              <div key={run.runId} className="space-y-2">
                <div className="text-sm font-medium text-white">{seriesLabel(run)}</div>
                <RunDetail run={run} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Compare view */}
      {compareRuns.length >= 2 && (
        <div className="bg-port-card rounded-lg border border-port-border overflow-hidden">
          <div className="p-4 border-b border-port-border flex items-center gap-2">
            <GitCompareArrows size={18} className="text-port-accent" />
            <h2 className="font-semibold text-white">Compare ({compareRuns.length} runs)</h2>
          </div>
          <div className="p-4 space-y-4">
            <TraitRadar runs={compareRuns} height={360} />
            <div className="overflow-x-auto -mx-4 sm:mx-0">
              <table className="w-full min-w-[480px]">
                <caption className="sr-only">Trait scores and twin alignment by run</caption>
                <thead>
                  <tr className="border-b border-port-border">
                    <th scope="col" className="px-4 py-2 text-left text-sm font-medium text-gray-400">Trait</th>
                    {compareRuns.map((r) => (
                      <th key={r.runId} scope="col" className="px-4 py-2 text-left text-sm font-medium text-gray-400">
                        {seriesLabel(r)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {compareTraitKeys.map((key) => (
                    <tr key={key} className="border-b border-port-border last:border-b-0">
                      <th scope="row" className="px-4 py-2 text-left text-sm font-normal text-white">{humanizeTrait(key)}</th>
                      {compareRuns.map((r) => {
                        const score = r.traits?.[key]?.score;
                        return (
                          <td key={r.runId} className="px-4 py-2 text-sm text-port-accent">
                            {score != null ? `${Math.round(score * 100)}%` : '—'}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  <tr className="bg-port-border/30">
                    <th scope="row" className="px-4 py-2 text-left text-sm font-medium text-white">Twin alignment</th>
                    {compareRuns.map((r) => (
                      <td key={r.runId} className="px-4 py-2 text-sm">
                        {r.alignment ? (
                          <span className={`font-bold ${alignmentColor(r.alignment.alignmentScore)}`}>
                            {Math.round(r.alignment.alignmentScore * 100)}%
                          </span>
                        ) : (
                          <span className="text-gray-500">—</span>
                        )}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* History */}
      {historyError && <ListLoadError what="run history (retry to see past runs)" onRetry={loadData} />}
      {history.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <div className="flex items-center justify-between mb-1">
            <h2 className="font-semibold text-white flex items-center gap-2">
              <History size={18} />
              Past Runs
            </h2>
            <span className="text-xs text-gray-500">Select 2+ to compare</span>
          </div>
          <div className="space-y-2 mt-3">
            {history.map((run) => (
              <div key={run.runId} className="rounded bg-port-bg">
                <div className="flex items-center gap-3 p-3">
                  <input
                    type="checkbox"
                    checked={compareIds.includes(run.runId)}
                    onChange={() => toggleCompare(run.runId)}
                    aria-label={`Compare ${seriesLabel(run)}`}
                    className="w-5 h-5 rounded border-port-border bg-port-card text-port-accent focus:ring-port-accent"
                  />
                  <button
                    type="button"
                    onClick={() => setExpandedRunId(expandedRunId === run.runId ? null : run.runId)}
                    aria-expanded={expandedRunId === run.runId}
                    aria-controls={expandedRunId === run.runId ? `personality-run-${run.runId}` : undefined}
                    className="flex-1 min-w-0 flex items-center gap-2 text-left min-h-[40px]"
                  >
                    {expandedRunId === run.runId ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
                    <div className="min-w-0">
                      <div className="text-sm text-white truncate">{run.model || run.providerId}</div>
                      <div className="text-xs text-gray-500">{timeAgo(run.timestamp)}</div>
                    </div>
                  </button>
                  {run.alignment && (
                    <span className={`text-sm font-bold shrink-0 ${alignmentColor(run.alignment.alignmentScore)}`}>
                      {Math.round(run.alignment.alignmentScore * 100)}%
                    </span>
                  )}
                  <button
                    onClick={() => requestDelete(run.runId)}
                    disabled={deletingId === run.runId}
                    aria-label={`Delete ${seriesLabel(run)}`}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-500 hover:text-port-error disabled:opacity-50"
                  >
                    {deletingId === run.runId ? <BrailleSpinner /> : <Trash2 size={16} />}
                  </button>
                </div>
                {isConfirming(run.runId) && (
                  <InlineConfirmRow
                    className="mx-3 mb-3"
                    question="Delete this personality run? This cannot be undone."
                    confirmText="Delete Run"
                    onConfirm={() => confirmDelete(() => deleteRun(run.runId))}
                    onCancel={cancelDelete}
                  />
                )}
                {expandedRunId === run.runId && (
                  <div id={`personality-run-${run.runId}`} className="p-3 pt-0 border-t border-port-border">
                    <RunDetail run={run} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
