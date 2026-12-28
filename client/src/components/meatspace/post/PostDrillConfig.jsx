import { useState, useEffect, useRef } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { ArrowLeft, Save, Settings, Calculator, Brain, Sparkles, Search, X } from '../../icons';
import {
  updatePostConfig,
  getPostAdaptivePreview,
  getPostMathProgress,
  getPostCognitiveProgress,
  getMemoryItems,
} from '../../../services/apiMeatspace.js';
import { getProviders } from '../../../services/apiProviders.js';
import toast from '../../ui/Toast';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import TabPills, { TabPanel } from '../../ui/TabPills';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import { filterSelectableModels } from '../../../lib/providers/providerModels';
import { enabledApiProviderFilter } from '../../../lib/providers/providerTypes';
import { GOAL_DEFS, EXECUTIVE_CONTROL_TYPES, composedSessionDrillTypes } from './constants';
import { validateCognitivePair } from '../../../../../server/lib/post/postCognitiveConfig.js';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { CognitiveDrillTutorialPreview } from './CognitiveDrillTutorial';
import {
  COGNITIVE_DRILL_META,
  COGNITIVE_STRING_FIELDS,
  COGNITIVE_TYPES,
  DRILL_META,
  isValidProgressInfo,
  LLM_TYPES,
  MATH_STRING_FIELDS,
  MATH_TYPES,
  PRESETS,
  seedCognitiveDrillTypes,
  seedLlmDrillTypes,
  setEnabledMap,
} from './PostDrillConfigMeta';
import PostDrillGeneralTab from './PostDrillGeneralTab';
import PostDrillMathTab from './PostDrillMathTab';
import PostDrillCognitiveTab from './PostDrillCognitiveTab';
import PostDrillAiTab from './PostDrillAiTab';
import PostDrillSearchResults from './PostDrillSearchResults';

const VALID_CONFIG_TABS = new Set(['general', 'mental-math', 'cognitive', 'ai-drills']);

function resolveConfigTab(searchParams) {
  const tab = searchParams.get('tab');
  return VALID_CONFIG_TABS.has(tab) ? tab : 'general';
}

export default function PostDrillConfig({ config, onSaved, onBack }) {
  const [searchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState(() => resolveConfigTab(searchParams));
  const prevSearchRef = useRef(searchParams.toString());
  useEffect(() => {
    const nextSearch = searchParams.toString();
    if (nextSearch === prevSearchRef.current) return;
    prevSearchRef.current = nextSearch;
    setActiveTab(resolveConfigTab(searchParams));
  }, [searchParams]);
  const [searchQuery, setSearchQuery] = useState('');
  const [drillTypes, setDrillTypes] = useState(
    () => config?.mentalMath?.drillTypes || {}
  );
  const [llmDrillTypes, setLlmDrillTypes] = useState(
    () => seedLlmDrillTypes(config?.llmDrills?.drillTypes)
  );
  const [llmEnabled, setLlmEnabled] = useState(
    () => config?.llmDrills?.enabled !== false
  );
  const [llmProviderId, setLlmProviderId] = useState(
    () => config?.llmDrills?.providerId || ''
  );
  const [llmModel, setLlmModel] = useState(
    () => config?.llmDrills?.model || ''
  );
  const [cognitiveDrillTypes, setCognitiveDrillTypes] = useState(
    () => seedCognitiveDrillTypes(config?.cognitive?.drillTypes)
  );
  const [cognitiveEnabled, setCognitiveEnabled] = useState(
    () => config?.cognitive?.enabled !== false
  );
  const [adaptiveEnabled, setAdaptiveEnabled] = useState(
    () => config?.adaptive?.enabled === true
  );
  const [adaptivePreview, setAdaptivePreview] = useState(null);
  const [mathProgressState, setMathProgressState] = useState({
    status: 'idle',
    data: null,
    error: null,
  });
  const [mathProgressAttempt, setMathProgressAttempt] = useState(0);
  const [cognitiveProgress, setCognitiveProgress] = useState(null);
  // Drill type whose how-to card is open in the preview modal (issue #4732), or
  // null. Held as the type alone — the drill payload is rebuilt from the CURRENT
  // draft config on render, so editing `n` and reopening shows the new lag.
  const [howItWorksType, setHowItWorksType] = useState(null);
  // Opt-in daily reminder — off by default; see server/services/meatspace/meatspacePostReminder.js.
  const [reminderEnabled, setReminderEnabled] = useState(
    () => config?.reminder?.enabled === true
  );
  const [reminderTime, setReminderTime] = useState(
    () => config?.reminder?.time || '09:00'
  );
  // Practice goals (issue #2100) — all optional; clearing a field clears that
  // goal. Seeded from saved config; the launcher/widget render progress vs these.
  const [goals, setGoals] = useState(() => ({ ...(config?.goals || {}) }));
  // Which modules a Full/Quick COMPOSED session draws from (issue #2100). The
  // default (mental-math + cognitive + learn) excludes Memory and LLM drills. Memory is
  // a deliberate composition opt-in; AI drills are never auto-run without
  // provider-cost consent — check "Wit & Memory" to opt them in.
  const [sessionModules, setSessionModules] = useState(
    () => Array.isArray(config?.sessionModules) ? config.sessionModules : ['mental-math', 'cognitive', 'learn']
  );
  const [providers, setProviders] = useState([]);
  const [memoryItemsState, setMemoryItemsState] = useState({ status: 'loading', items: [] });
  const [saving, setSaving] = useState(false);

  const setGoalField = (key, raw) => setGoals(prev => {
    const next = { ...prev };
    let n = parseInt(raw, 10);
    if (raw === '' || Number.isNaN(n)) { delete next[key]; return next; }
    // Clamp into the schema's range so Save can't 400 on an out-of-bounds value.
    const def = GOAL_DEFS.find(d => d.key === key);
    n = Math.max(1, Math.min(def?.max ?? n, n));
    next[key] = n;
    return next;
  });
  const toggleModule = (m) => setSessionModules(prev => (
    prev.includes(m) ? prev.filter(x => x !== m) : [...prev, m]
  ));

  useEffect(() => {
    getProviders({ silent: true }).then(p => setProviders((p?.providers || []).filter(enabledApiProviderFilter))).catch(err => console.warn('⚠️ Failed to load providers: ' + err.message));
    getMemoryItems({ silent: true })
      .then(items => setMemoryItemsState({ status: 'ready', items: Array.isArray(items) ? items : [] }))
      .catch(() => setMemoryItemsState({ status: 'error', items: [] }));
  }, []);

  // Force Memory through the same topic/module/drill/item compatibility chain
  // as the launcher while ignoring its current Session Composition membership:
  // this predicate decides whether that membership may be added in the first place.
  const hasRunnableMemoryDrill = memoryItemsState.status === 'ready'
    && !!composedSessionDrillTypes(
      { ...config, sessionModules: ['memory'] },
      memoryItemsState.items,
    ).memory?.length;

  useEffect(() => {
    if (!adaptiveEnabled) { setAdaptivePreview(null); return; }
    let cancelled = false;
    getPostAdaptivePreview({ silent: true })
      .then(p => { if (!cancelled) setAdaptivePreview(p?.drills || null); })
      .catch(err => console.warn('⚠️ Failed to load adaptive preview: ' + err.message));
    return () => { cancelled = true; };
  }, [adaptiveEnabled]);

  const anyMathProgressive = MATH_TYPES.some(
    type => DRILL_META[type].progressive && drillTypes[type]?.progressive !== false
  );
  useEffect(() => {
    if (!anyMathProgressive || mathProgressAttempt < 0) {
      setMathProgressState({ status: 'idle', data: null, error: null });
      return;
    }
    let cancelled = false;
    setMathProgressState(prev => ({ status: 'loading', data: null, error: prev.error }));
    getPostMathProgress({ silent: true })
      .then(p => {
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          throw new Error('Unexpected math progress response');
        }
        if (!MATH_TYPES.some(type => isValidProgressInfo(p[type]))) {
          throw new Error('Math ladder progress response was empty');
        }
        if (!cancelled) setMathProgressState({ status: 'ready', data: p, error: null });
      })
      .catch(err => {
        const error = err instanceof Error ? err : new Error(String(err || 'Request failed'));
        console.warn('⚠️ Failed to load math progress: ' + error.message);
        if (!cancelled) setMathProgressState({ status: 'error', data: null, error });
      });
    return () => { cancelled = true; };
  }, [anyMathProgressive, mathProgressAttempt]);

  const retryMathProgress = () => setMathProgressAttempt(n => n + 1);

  const anyCognitiveProgressive = cognitiveEnabled && COGNITIVE_TYPES.some(
    type => COGNITIVE_DRILL_META[type].progressive && cognitiveDrillTypes[type]?.progressive !== false
  );
  useEffect(() => {
    if (!anyCognitiveProgressive) { setCognitiveProgress(null); return; }
    let cancelled = false;
    getPostCognitiveProgress({ silent: true })
      .then(p => { if (!cancelled) setCognitiveProgress(p || {}); })
      // `{}` on failure, not null: null means "not fetched yet", which would
      // leave the how-to preview waiting on a rung that is never coming.
      .catch(err => {
        console.warn('⚠️ Failed to load cognitive progress: ' + err.message);
        if (!cancelled) setCognitiveProgress({});
      });
    return () => { cancelled = true; };
  }, [anyCognitiveProgressive]);

  function toggleDrill(type) {
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) },
    }));
  }

  function toggleProgressive(type) {
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], progressive: !(prev[type]?.progressive !== false) },
    }));
  }

  function updateField(type, key, value) {
    const coerced = value === '' || value === null || value === undefined
      ? undefined
      : MATH_STRING_FIELDS.has(key) ? value : Number(value);
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced },
    }));
  }

  function toggleLlmDrill(type) {
    setLlmDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) },
    }));
  }

  function updateLlmField(type, key, value) {
    const coerced = value === '' || value === null || value === undefined
      ? undefined
      : Number(value);
    setLlmDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced },
    }));
  }

  function toggleCognitiveDrill(type) {
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) },
    }));
  }

  function toggleCognitiveProgressive(type) {
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], progressive: !(prev[type]?.progressive !== false) },
    }));
  }

  function updateCognitiveField(type, key, value) {
    let coerced;
    if (COGNITIVE_STRING_FIELDS.has(key)) {
      coerced = value || undefined;
    } else {
      coerced = value === '' || value === null || value === undefined ? undefined : Number(value);
    }
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced },
    }));
  }

  function applyPreset(id) {
    const preset = PRESETS.find(p => p.id === id);
    if (!preset) return;
    preset.apply({ setDrillTypes, setCognitiveDrillTypes, setCognitiveEnabled, setLlmEnabled });
    toast.success(`Preset "${preset.label}" applied — click Save to persist`);
  }

  function setAllMathEnabled(enabled) {
    setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, enabled ? new Set(MATH_TYPES) : new Set()));
  }

  function setAllCognitiveEnabled(enabled) {
    setCognitiveDrillTypes(prev => setEnabledMap(prev, COGNITIVE_TYPES, enabled ? new Set(COGNITIVE_TYPES) : new Set()));
    if (enabled) setCognitiveEnabled(true);
  }

  const executiveControlEnabled = EXECUTIVE_CONTROL_TYPES.every(
    type => cognitiveDrillTypes[type]?.enabled !== false
  );

  function toggleExecutiveControlPack() {
    const nextEnabled = !executiveControlEnabled;
    setCognitiveDrillTypes(prev => {
      const out = { ...prev };
      for (const type of EXECUTIVE_CONTROL_TYPES) {
        out[type] = { ...out[type], enabled: nextEnabled };
      }
      return out;
    });
  }

  // Never bulk-enable LLM drills without a chosen provider — respects the
  // AI-provider consent posture (no silent expansion into a provider the
  // user hasn't picked; issue #2101 explicitly requires a non-empty provider
  // selection here, so the "System Default" sentinel does not satisfy the
  // gate). Disabling never calls a provider, so it's unguarded.
  function setAllLlmEnabled(enabled) {
    if (enabled && !llmProviderId) {
      setSearchQuery('');
      setActiveTab('ai-drills');
      setLlmEnabled(true);
      toast.error('Pick an AI provider above before enabling all LLM drills');
      return;
    }
    setLlmDrillTypes(prev => setEnabledMap(prev, LLM_TYPES, enabled ? new Set(LLM_TYPES) : new Set()));
    if (enabled) setLlmEnabled(true);
  }

  // Baseline = the payload the form would save as first rendered (re-based after each successful save), so dirty means "Save would change something".
  const savedSnapshotRef = useRef(null);
  if (savedSnapshotRef.current === null) savedSnapshotRef.current = JSON.stringify(buildConfigPayload());
  const isDirty = JSON.stringify(buildConfigPayload()) !== savedSnapshotRef.current;
  const guard = useUnsavedChangesGuard(isDirty && !saving);
  const [confirmingBack, setConfirmingBack] = useState(false);
  const handleBack = () => (isDirty ? setConfirmingBack(true) : onBack());

  const selectedProvider = providers.find(p => p.id === llmProviderId);
  const availableModels = filterSelectableModels(selectedProvider?.models);

  const enabledMathCount = MATH_TYPES.filter(type => drillTypes[type]?.enabled !== false).length;
  const enabledCognitiveCount = cognitiveEnabled
    ? COGNITIVE_TYPES.filter(type => cognitiveDrillTypes[type]?.enabled !== false).length
    : 0;
  const enabledLlmCount = llmEnabled
    ? LLM_TYPES.filter(type => llmDrillTypes[type]?.enabled !== false).length
    : 0;

  const tabs = [
    { id: 'general', label: 'General', icon: Settings },
    { id: 'mental-math', label: 'Mental Math', icon: Calculator, count: enabledMathCount },
    { id: 'cognitive', label: 'Cognitive', icon: Brain, count: enabledCognitiveCount },
    { id: 'ai-drills', label: 'AI Drills', icon: Sparkles, count: enabledLlmCount },
  ];

  function handleTabChange(tabId) {
    setActiveTab(tabId);
    if (searchQuery) setSearchQuery('');
  }

  function buildConfigPayload() {
    return {
      mentalMath: { drillTypes },
      adaptive: { enabled: adaptiveEnabled },
      reminder: { enabled: reminderEnabled, time: reminderTime },
      sessionModules,
      // Drop empty/invalid entries; `{}` is a valid patch that clears all goals.
      goals: Object.fromEntries(Object.entries(goals).filter(([, v]) => typeof v === 'number' && v > 0)),
      cognitive: {
        enabled: cognitiveEnabled,
        drillTypes: cognitiveDrillTypes,
      },
      llmDrills: {
        enabled: llmEnabled,
        providerId: llmProviderId || null,
        model: llmModel || null,
        drillTypes: llmDrillTypes,
      },
    };
  }

  async function handleSave() {
    const pairError = Object.entries(cognitiveDrillTypes).flatMap(([type, cfg]) => validateCognitivePair(type, cfg))[0];
    if (pairError) {
      setSearchQuery('');
      setActiveTab('cognitive');
      toast.error(pairError.message);
      return;
    }
    setSaving(true);
    const payload = buildConfigPayload();
    const updated = await updatePostConfig(payload).catch(() => {
      setSaving(false);
      return null;
    });
    if (!updated) return;
    toast.success(`${WORKSPACES.brainTraining.label} config saved`);
    savedSnapshotRef.current = JSON.stringify(payload);
    setSaving(false);
    onSaved(updated);
  }

  const isSearching = searchQuery.trim().length > 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button type="button" aria-label="Back" onClick={handleBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-port-text-muted hover:text-port-text hover:bg-port-card transition-colors">
            <ArrowLeft size={20} />
          </button>
          <h2 className="text-xl font-bold text-port-text">Drill Configuration</h2>
        </div>
        <div className="flex items-center gap-3">
          {isDirty && <span className="text-xs text-port-warning">Unsaved changes</span>}
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="port-btn port-btn-primary flex gap-1.5"
          >
            <Save size={14} />
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>

      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved drill configuration changes?"
        label="Discard unsaved drill configuration changes"
        onDiscard={guard.proceed}
      />
      {confirmingBack && isDirty && (
        <InlineConfirmRow
          variant="separator"
          tone="warning"
          question="Discard your unsaved drill configuration changes?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={onBack}
          onCancel={() => setConfirmingBack(false)}
          aria-label="Discard unsaved drill configuration changes"
        />
      )}

      {/* Tab navigation */}
      <TabPills
        tabs={tabs}
        activeTab={activeTab}
        onChange={handleTabChange}
        ariaLabel="Drill configuration sections"
        controlsIdPrefix="post-drill-config"
      />

      {/* Cross-tab drill search */}
      <div className="relative">
        <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-port-text-muted" />
        <input
          type="search"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          aria-label="Search drills"
          placeholder="Search drills by name or description..."
          className="w-full min-h-[44px] rounded-lg border border-port-border bg-port-card pl-9 pr-11 py-2 text-sm text-port-text placeholder-port-text-muted focus:border-port-accent focus:outline-hidden [&::-webkit-search-cancel-button]:hidden"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            aria-label="Clear drill search"
            className="absolute right-0 top-1/2 -translate-y-1/2 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-port-text-muted hover:text-port-text transition-colors"
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Tab panel or live search results */}
      <TabPanel
        prefix="post-drill-config"
        tabId={activeTab}
        errorLabel="Drill configuration section"
      >
        {isSearching ? (
          <PostDrillSearchResults
            query={searchQuery}
            onClearSearch={() => setSearchQuery('')}
            drillTypes={drillTypes}
            adaptiveEnabled={adaptiveEnabled}
            adaptivePreview={adaptivePreview}
            mathProgressState={mathProgressState}
            onRetryMathProgress={retryMathProgress}
            onToggleMathDrill={toggleDrill}
            onToggleMathProgressive={toggleProgressive}
            onUpdateMathField={updateField}
            cognitiveEnabled={cognitiveEnabled}
            cognitiveDrillTypes={cognitiveDrillTypes}
            cognitiveProgress={cognitiveProgress}
            onToggleCognitiveDrill={toggleCognitiveDrill}
            onToggleCognitiveProgressive={toggleCognitiveProgressive}
            onUpdateCognitiveField={updateCognitiveField}
            onPreviewHowItWorks={setHowItWorksType}
            llmEnabled={llmEnabled}
            llmDrillTypes={llmDrillTypes}
            onToggleLlmDrill={toggleLlmDrill}
            onUpdateLlmField={updateLlmField}
          />
        ) : activeTab === 'general' ? (
          <PostDrillGeneralTab
            onApplyPreset={applyPreset}
            reminderEnabled={reminderEnabled}
            onToggleReminder={() => setReminderEnabled(v => !v)}
            reminderTime={reminderTime}
            onChangeReminderTime={setReminderTime}
            goals={goals}
            onSetGoalField={setGoalField}
            sessionModules={sessionModules}
            onToggleModule={toggleModule}
            hasRunnableMemoryDrill={hasRunnableMemoryDrill}
            memoryItemsState={memoryItemsState}
          />
        ) : activeTab === 'mental-math' ? (
          <PostDrillMathTab
            drillTypes={drillTypes}
            adaptiveEnabled={adaptiveEnabled}
            onToggleAdaptive={() => setAdaptiveEnabled(v => !v)}
            adaptivePreview={adaptivePreview}
            mathProgressState={mathProgressState}
            onRetryMathProgress={retryMathProgress}
            onToggleDrill={toggleDrill}
            onToggleProgressive={toggleProgressive}
            onUpdateField={updateField}
            onSetAllEnabled={setAllMathEnabled}
          />
        ) : activeTab === 'cognitive' ? (
          <PostDrillCognitiveTab
            cognitiveEnabled={cognitiveEnabled}
            onToggleCognitiveEnabled={() => setCognitiveEnabled(v => !v)}
            executiveControlEnabled={executiveControlEnabled}
            onToggleExecutiveControlPack={toggleExecutiveControlPack}
            cognitiveDrillTypes={cognitiveDrillTypes}
            cognitiveProgress={cognitiveProgress}
            onToggleDrill={toggleCognitiveDrill}
            onToggleProgressive={toggleCognitiveProgressive}
            onUpdateField={updateCognitiveField}
            onSetAllEnabled={setAllCognitiveEnabled}
            onPreviewHowItWorks={setHowItWorksType}
          />
        ) : (
          <PostDrillAiTab
            llmEnabled={llmEnabled}
            onToggleLlmEnabled={() => setLlmEnabled(v => !v)}
            providers={providers}
            llmProviderId={llmProviderId}
            llmModel={llmModel}
            availableModels={availableModels}
            onProviderChange={(id) => { setLlmProviderId(id); setLlmModel(''); }}
            onModelChange={setLlmModel}
            llmDrillTypes={llmDrillTypes}
            onToggleDrill={toggleLlmDrill}
            onUpdateField={updateLlmField}
            onSetAllEnabled={setAllLlmEnabled}
          />
        )}
      </TabPanel>

      {/* The card must teach the rules of the drill that will ACTUALLY run: while
          a laddered drill is progressive (the default), the server overrides the
          manual knobs with the rung's config, so a stored `n: 2` would otherwise
          describe a 3-back run — and digit-span would say "in order" for a rung
          that is backward recall. Built at render, not at click, so editing a
          knob and reopening shows the new value. */}
      <CognitiveDrillTutorialPreview
        type={howItWorksType}
        drillConfig={howItWorksType ? cognitiveDrillTypes[howItWorksType] : null}
        cognitiveProgress={cognitiveProgress}
        onClose={() => setHowItWorksType(null)}
      />
    </div>
  );
}
