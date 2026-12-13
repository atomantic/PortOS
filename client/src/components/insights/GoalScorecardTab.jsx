import ProgressBar from '../ui/ProgressBar.jsx';
import { useState, useEffect, useCallback } from 'react';
import { useInsightGeneration } from './useInsightGeneration.js';
import { ChevronLeft, ChevronRight, RefreshCw, Target, TrendingUp, TrendingDown, Minus, Sparkles, SlidersHorizontal, Users } from '../icons';
import {
  getGoalScorecard,
  computeGoalScorecard,
  refreshGoalScorecardNarrative,
  getGoalScorecardRules,
  saveGoalScorecardRules,
  getGoalScorecardSettings,
  updateGoalScorecardSettings,
} from '../../services/apiSystem.js';
import { getProviders } from '../../services/apiProviders.js';
import { formatCount, timeAgo } from '../../lib/formatters';
import ProviderModelSelector from '../ProviderModelSelector';
import ListLoadError from '../ui/ListLoadError';

const fmtHours = (h) => `${Number(h ?? 0).toFixed(1)}h`;

function TrendIcon({ direction }) {
  if (direction === 'up') return <TrendingUp size={16} className="text-port-success" />;
  if (direction === 'down') return <TrendingDown size={16} className="text-port-error" />;
  return <Minus size={16} className="text-gray-500" />;
}

// A tiny aligned-share sparkline over the trend weeks.
function TrendSparkline({ trend }) {
  const weeks = Array.isArray(trend) ? trend : [];
  if (weeks.length === 0) return null;
  return (
    <div className="flex items-end gap-1 h-12" aria-hidden="true">
      {weeks.map((w) => {
        const pct = Math.round((w.alignedShare ?? 0) * 100);
        return (
          <div key={w.weekStart} className="flex flex-col items-center gap-1 flex-1">
            <div
              className="w-full bg-port-accent/70 rounded-t"
              style={{ height: `${Math.max(4, pct)}%` }}
              title={`${w.weekStart}: ${pct}% aligned`}
            />
          </div>
        );
      })}
    </div>
  );
}

function RulesEditor({ onClose }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [drafts, setDrafts] = useState({});

  const [loadError, setLoadError] = useState(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    getGoalScorecardRules({ silent: true })
      .then((res) => {
        const overrides = res?.overrides;
        if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || !Array.isArray(res.rules)) {
          throw new Error('Invalid mapping rules response');
        }
        setData(res);
      })
      .catch((error) => setLoadError(error))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleSave = () => {
    if (data === null || saving) return;
    setSaving(true);
    const overrides = { ...data.overrides };
    for (const [id, csv] of Object.entries(drafts)) {
      const keywords = csv.split(',').map((k) => k.trim()).filter(Boolean);
      overrides[id] = { ...(overrides[id] ?? {}), keywords };
    }
    saveGoalScorecardRules(overrides)
      .then(() => onClose?.())
      .catch(() => { /* The request reports the error. Keep the draft for retry. */ })
      .finally(() => setSaving(false));
  };

  if (loading) return <div className="text-sm text-gray-500 p-4">Loading mapping rules…</div>;

  if (data === null) return <ListLoadError what="goal mapping rules" error={loadError} onRetry={load} />;

  const { rules } = data;
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-white">Goal → activity mapping</h3>
        <button onClick={onClose} className="text-xs text-gray-500 hover:text-white">Close</button>
      </div>
      <p className="text-xs text-gray-500">
        Activities map to a goal when a keyword appears in the event, a linked person participates, or a linked calendar matches.
        Add extra keywords (comma-separated) to catch more of a goal's activity.
      </p>
      <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
        {rules.length === 0 && <p className="text-xs text-gray-500">No active goals found.</p>}
        {rules.map((rule) => (
          <div key={rule.id} className="border-b border-port-border/60 pb-2 last:border-0">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-sm text-white">{rule.title}</span>
              {rule.category && <span className="text-[10px] text-gray-600 bg-gray-800 px-1.5 py-0.5 rounded">{rule.category}</span>}
            </div>
            <div className="text-[11px] text-gray-500 mb-1">
              Auto keywords: {rule.keywords.length ? rule.keywords.join(', ') : '(none)'}
            </div>
            <input
              type="text"
              value={drafts[rule.id] ?? (data.overrides[rule.id]?.keywords ?? []).join(', ')}
              onChange={(e) => setDrafts((prev) => ({ ...prev, [rule.id]: e.target.value }))}
              placeholder="extra keywords, comma-separated"
              aria-label={`Extra keywords for ${rule.title}`}
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200 focus:border-port-accent/60 focus:outline-none"
            />
          </div>
        ))}
      </div>
      <button
        onClick={handleSave}
        disabled={saving}
        className="px-3 py-1.5 bg-port-accent text-white rounded-lg text-sm font-medium hover:bg-port-accent/80 disabled:opacity-50 transition-colors"
      >
        {saving ? 'Saving…' : 'Save keywords'}
      </button>
    </div>
  );
}

const WEEKDAYS = [
  [1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'], [4, 'Thursday'], [5, 'Friday'], [6, 'Saturday'], [7, 'Sunday'],
];

// Calendar-date arithmetic on YYYY-MM-DD (UTC math: a calendar day is not an instant).
const shiftWeek = (isoDate, days) => {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
};

// Today's calendar date in the scorecard's timezone (the server buckets weeks in
// the user's configured zone); an unknown zone falls back to the browser's.
const todayIn = (timeZone) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
};

// Start of the week containing `isoDate` (weekStartsOn: 1 = Monday ... 7 = Sunday).
const weekStartOf = (isoDate, weekStartsOn) => {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay() || 7;
  return shiftWeek(isoDate, -((dow - weekStartsOn + 7) % 7));
};

const isIsoDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

const isSettingsObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export default function GoalScorecardTab() {
  const [data, setData] = useState(null);
  // null means "not read": settingsError says whether that is a failure. Never
  // render a missing settings read as "narrative off".
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState(null);
  const [providers, setProviders] = useState([]);
  const [providersError, setProvidersError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [computing, setComputing] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [showRules, setShowRules] = useState(false);

  const loadSettings = useCallback(() => getGoalScorecardSettings({ silent: true })
    .then((res) => {
      if (!isSettingsObject(res)) throw new Error('Invalid scorecard settings response');
      setSettings(res);
      setSettingsError(null);
    })
    .catch((error) => {
      setSettings(null);
      setSettingsError(error);
    }), []);

  const loadProviders = useCallback(() => getProviders({ silent: true })
    .then((res) => {
      const list = res?.providers ?? res;
      if (!Array.isArray(list)) throw new Error('Invalid provider list response');
      setProviders(list);
      setProvidersError(null);
    })
    .catch((error) => {
      setProviders([]);
      setProvidersError(error);
    }), []);

  const load = useCallback(() => {
    Promise.allSettled([getGoalScorecard({ silent: true }), loadSettings(), loadProviders()])
      .then(([sc]) => {
        setData(sc.status === 'fulfilled' ? sc.value : null);
        setLoadError(sc.status === 'rejected' ? (sc.reason ?? new Error('Request failed')) : null);
      })
      .finally(() => setLoading(false));
  }, [loadSettings, loadProviders]);

  useEffect(() => { load(); }, [load]);

  // Persist a scorecard settings change. Optimistic local update; a failed save
  // re-reads the stored settings (the request reports the error itself).
  const saveSettings = (partial) => {
    setSavingSettings(true);
    setSettings((prev) => ({ ...prev, ...partial }));
    updateGoalScorecardSettings(partial)
      .then((res) => (isSettingsObject(res) ? setSettings(res) : loadSettings()))
      .catch(() => loadSettings())
      .finally(() => setSavingSettings(false));
  };

  // Compute the scorecard for `weekStart` (any date in the wanted week), or the
  // current week when omitted. Persists server-side and replaces the shown week.
  const handleCompute = (weekStart) => {
    setComputing(true);
    computeGoalScorecard(weekStart)
      .then((res) => setData(res))
      .catch(() => { /* The request reports the error. */ })
      .finally(() => setComputing(false));
  };

  const [handleNarrative, generating] = useInsightGeneration(
    refreshGoalScorecardNarrative,
    setData,
    'Failed to generate the scorecard narrative'
  );

  if (loading) {
    return (
      <div className="animate-pulse space-y-3">
        <div className="h-5 bg-gray-800 rounded w-1/3 mb-4" />
        <div className="h-24 bg-gray-800 rounded w-full" />
        <div className="h-4 bg-gray-700 rounded w-full" />
        <div className="h-4 bg-gray-700 rounded w-5/6" />
      </div>
    );
  }

  if (loadError) {
    return <ListLoadError what="the goal scorecard" error={loadError} onRetry={() => { setLoading(true); load(); }} />;
  }

  if (!data?.available) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <Target size={28} className="text-gray-600 mb-3" />
        <p className="text-gray-400 text-sm max-w-sm mb-2">No goal scorecard computed yet.</p>
        <p className="text-gray-500 text-xs max-w-sm mb-6">
          Compute a weekly scorecard correlating where your tracked time actually went — conversations, meetings, media —
          against your stated goals. Deterministic and fully local; no AI required.
        </p>
        <button
          onClick={() => handleCompute()}
          disabled={computing}
          className="flex items-center gap-2 px-4 py-2 bg-port-accent text-white rounded-lg text-sm font-medium hover:bg-port-accent/80 disabled:opacity-50 transition-colors"
        >
          <RefreshCw size={16} className={computing ? 'animate-spin' : ''} />
          {computing ? 'Computing…' : 'Compute this week'}
        </button>
      </div>
    );
  }

  const { totals, goals = [], trend = [], trendDirection } = data;
  const alignedPct = Math.round((totals?.alignedShare ?? 0) * 100);
  // Enabling is the opt-in; a specific provider is optional (server falls back
  // to the active provider), matching the cross-domain narrative.
  const narrativeEnabled = Boolean(settings?.enabled);
  const prevWeek = isIsoDate(data.weekStart) ? shiftWeek(data.weekStart, -7) : null;
  const nextWeek = isIsoDate(data.weekStart) ? shiftWeek(data.weekStart, 7) : null;
  const weekEnd = isIsoDate(data.weekStart) ? shiftWeek(data.weekStart, 6) : '';
  const weekStartsOn = Number.isInteger(settings?.weekStartsOn) ? settings.weekStartsOn : 1;
  const today = todayIn(data.timezone);
  const currentWeek = weekStartOf(today, weekStartsOn);
  const isCurrentWeek = data.weekStart === currentWeek;
  const busy = computing || generating;
  const selectedProvider = providers.find((p) => p.id === settings?.provider) ?? null;
  const topGoalHours = goals.find((g) => g.alignedSeconds > 0)?.alignedHours ?? 0;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => handleCompute(prevWeek)}
            disabled={busy || !prevWeek}
            aria-label="Previous week"
            title="Compute the previous week"
            className="p-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 bg-port-card border border-port-border rounded-lg text-gray-400 hover:text-white hover:border-port-accent/50 disabled:opacity-50 transition-colors"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="text-sm text-white font-semibold">Week of {data.weekStart} – {weekEnd}</span>
          <button
            onClick={() => handleCompute(nextWeek)}
            disabled={busy || !nextWeek || nextWeek > today}
            aria-label="Next week"
            title="Compute the next week"
            className="p-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 bg-port-card border border-port-border rounded-lg text-gray-400 hover:text-white hover:border-port-accent/50 disabled:opacity-50 transition-colors"
          >
            <ChevronRight size={14} />
          </button>
          {!isCurrentWeek && (
            <button
              onClick={() => handleCompute()}
              disabled={busy}
              className="px-3 py-1.5 bg-port-card border border-port-border rounded-lg text-sm text-gray-400 hover:text-white hover:border-port-accent/50 disabled:opacity-50 transition-colors"
            >
              This week
            </button>
          )}
          {data.generatedAt && <span className="text-xs text-gray-500">computed {timeAgo(data.generatedAt)}</span>}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowRules((v) => !v)}
            className="flex items-center gap-2 px-3 py-1.5 bg-port-card border border-port-border rounded-lg text-sm text-gray-400 hover:text-white hover:border-port-accent/50 transition-colors"
          >
            <SlidersHorizontal size={14} />
            Mapping
          </button>
          <button
            onClick={() => handleCompute(data.weekStart)}
            disabled={busy}
            className="flex items-center gap-2 px-3 py-1.5 bg-port-card border border-port-border rounded-lg text-sm text-gray-400 hover:text-white hover:border-port-accent/50 disabled:opacity-50 transition-colors"
          >
            <RefreshCw size={14} className={computing ? 'animate-spin' : ''} />
            {computing ? 'Computing…' : 'Recompute'}
          </button>
        </div>
      </div>

      {showRules && <RulesEditor onClose={() => setShowRules(false)} />}

      {/* Scorecard settings */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        {settings === null ? (
          <ListLoadError what="the scorecard settings" error={settingsError} onRetry={loadSettings} />
        ) : (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <label className="flex items-center gap-2 text-xs text-gray-400" htmlFor="scorecard-week-starts-on">
              Week starts on
              <select
                id="scorecard-week-starts-on"
                value={weekStartsOn}
                disabled={savingSettings}
                onChange={(e) => saveSettings({ weekStartsOn: Number(e.target.value) })}
                className="bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200"
              >
                {WEEKDAYS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label
              className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer"
              htmlFor="scorecard-feed-brain"
              title="Takes effect when AI narrative is enabled"
            >
              <input
                id="scorecard-feed-brain"
                type="checkbox"
                checked={settings.feedBrainDigest === true}
                disabled={savingSettings}
                onChange={(e) => saveSettings({ feedBrainDigest: e.target.checked })}
                className="accent-port-accent"
              />
              Add weekly line to Brain daily log
            </label>
            <span className="text-[11px] text-gray-600">Recompute after changing the week start to re-bucket the scorecard.</span>
          </div>
        )}
      </div>

      {/* Totals cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="text-xs text-gray-500 mb-1">Goal-aligned time</div>
          <div className="text-2xl font-bold text-port-success">{fmtHours(totals?.alignedHours)}</div>
          <div className="text-xs text-gray-600 mt-1">{alignedPct}% of tracked time</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="text-xs text-gray-500 mb-1">Unaligned time</div>
          <div className="text-2xl font-bold text-port-warning">{fmtHours(totals?.unalignedHours)}</div>
          <div className="text-xs text-gray-600 mt-1">{formatCount(totals?.eventCount, { fallback: '0' })} events tracked</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs text-gray-500">Trend vs prior weeks</span>
            <TrendIcon direction={trendDirection} />
          </div>
          <TrendSparkline trend={trend} />
        </div>
      </div>

      {/* Aligned vs unaligned bar */}
      {totals?.totalSeconds > 0 && (
        <ProgressBar
          percent={alignedPct}
          label="Goal-aligned time"
          role="meter"
          valueText={`${alignedPct}% aligned`}
          title={`${alignedPct}% aligned`}
          tone="success"
          track="border"
          size="md"
        />
      )}

      {/* Per-goal breakdown */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <h3 className="text-sm font-semibold text-white mb-3">Time by goal</h3>
        {goals.filter((g) => g.alignedSeconds > 0).length === 0 ? (
          <p className="text-xs text-gray-500">No tracked activity mapped to a goal this week. Add keywords under “Mapping” to catch more.</p>
        ) : (
          <div className="space-y-3">
            {goals.filter((g) => g.alignedSeconds > 0).map((g) => (
              <div key={g.id}>
                <div className="flex items-center justify-between text-sm mb-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-gray-200 truncate">{g.title}</span>
                    {g.category && <span className="text-[10px] text-gray-600 bg-gray-800 px-1.5 py-0.5 rounded shrink-0">{g.category}</span>}
                  </div>
                  <div className="flex items-center gap-3 shrink-0 text-xs">
                    {g.contactCount > 0 && (
                      <span className="flex items-center gap-1 text-gray-500" title={`${g.contactCount} distinct contacts`}>
                        <Users size={12} />{g.contactCount}
                      </span>
                    )}
                    <span className="text-gray-300 tabular-nums">{fmtHours(g.alignedHours)}</span>
                  </div>
                </div>
                <ProgressBar
                  percent={topGoalHours > 0 ? Math.round((g.alignedHours / topGoalHours) * 100) : 0}
                  label={`${g.title} hours relative to top goal`}
                  role="meter"
                  valueText={fmtHours(g.alignedHours)}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Optional LLM narrative */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2"><Sparkles size={14} className="text-port-accent" /> Narrative</h3>
          <div className="flex items-center gap-3">
            {settings !== null && (
              <label className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer" htmlFor="scorecard-narrative-enabled">
                <input
                  id="scorecard-narrative-enabled"
                  type="checkbox"
                  checked={narrativeEnabled}
                  disabled={savingSettings}
                  onChange={(e) => saveSettings({ enabled: e.target.checked })}
                  className="accent-port-accent"
                />
                AI narrative
              </label>
            )}
            {narrativeEnabled && providersError && (
              <ListLoadError what="the AI provider list" error={providersError} onRetry={loadProviders} />
            )}
            {narrativeEnabled && !providersError && (
              <ProviderModelSelector
                compact
                compose={false}
                label="Narrative provider"
                modelLabel="Narrative model"
                providers={providers}
                selectedProviderId={settings.provider || ''}
                selectedModel={settings.model || ''}
                availableModels={selectedProvider?.models}
                disabled={savingSettings}
                onProviderChange={(id) => saveSettings({ provider: id || null, model: null })}
                onModelChange={(model) => saveSettings({ model: model || null })}
                emptyProviderOption="Active provider"
                emptyModelOption="Provider default"
              />
            )}
            <button
              onClick={handleNarrative}
              disabled={generating || !isCurrentWeek || !narrativeEnabled || settings === null || totals?.totalSeconds === 0}
              title={narrativeEnabled ? '' : 'Enable AI narrative to generate a summary'}
              className="flex items-center gap-2 px-3 py-1.5 bg-port-accent text-white rounded-lg text-sm font-medium hover:bg-port-accent/80 disabled:opacity-50 transition-colors"
            >
              <RefreshCw size={14} className={generating ? 'animate-spin' : ''} />
              {generating ? 'Generating…' : data.narrative ? 'Regenerate' : 'Generate'}
            </button>
          </div>
        </div>
        {data.narrative ? (
          <div className="prose prose-sm prose-invert max-w-none">
            {data.narrative.split('\n').filter(Boolean).map((p, i) => (
              <p key={i} className="text-gray-300 leading-relaxed mb-2 last:mb-0">{p}</p>
            ))}
            {data.narrativeGeneratedAt && (
              <p className="text-[11px] text-gray-600 mt-2">Generated {timeAgo(data.narrativeGeneratedAt)}{data.narrativeModel ? ` · ${data.narrativeModel}` : ''}</p>
            )}
          </div>
        ) : (
          <p className="text-xs text-gray-500">
            {!isCurrentWeek
              ? 'The narrative is written for the current week. Return to this week to generate it.'
              : settings === null
              ? 'Narrative settings could not be read. Retry above to enable or generate a narrative.'
              : narrativeEnabled
              ? 'Generate an optional plain-language summary of this week’s goal alignment. The numeric scorecard above is always AI-free.'
              : 'Optional AI narrative is off. Toggle “AI narrative” above to summarize the week in plain language. The numeric scorecard is always AI-free.'}
          </p>
        )}
      </div>
    </div>
  );
}
