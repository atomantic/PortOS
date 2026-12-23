import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from '../../lib/router/index.js';
import { BadgeCheck, Gauge, Scale, Sigma } from '../icons';
import CollapsibleSection from '../ui/CollapsibleSection';
import Pill from '../ui/Pill';
import TabPills, { tabButtonId } from '../ui/TabPills';
import DecideTryForm from './DecideTryForm';
import DecisionClassifierGuide from './DecisionClassifierGuide';
import DecisionEngineControls from './DecisionEngineControls';
import EmbeddingHeadPanel from './EmbeddingHeadPanel';
import { CLASSIFIER_CONTROLS_ID, classifierControlsLink } from './decisionClassifierLinks.js';
import JevPanel from './JevPanel';
import LayaMlxPanel from './LayaMlxPanel';
import { DECISION_CLASSIFIERS_FEATURE_ID, DECISION_CLASSIFIERS_PATH } from '../../../../server/lib/decisionClassifiers.js';
import { LOCAL_MODEL_ENGINES } from '../../../../server/lib/ui/copyGlossary.js';
import { getDecisionClassifiers } from '../../services/apiLocalLlm.js';
import { updateInstanceFeature } from '../../services/apiSystem.js';
import { publishInstanceFeatures, useInstanceFeatures } from '../../hooks/useInstanceFeatures';
import { useSocketResource } from '../../hooks/useSocketResource';

// Selection is route-backed and stays discoverable while integrations are off.
export const CLASSIFIERS = [
  { id: 'jev', label: LOCAL_MODEL_ENGINES.jev.name, icon: Scale },
  { id: 'laya-mlx', label: LOCAL_MODEL_ENGINES['laya-mlx'].name, icon: Gauge },
  { id: 'embedding-head', label: LOCAL_MODEL_ENGINES['embedding-head'].name, icon: Sigma },
];
const isClassifier = (id) => CLASSIFIERS.some(item => item.id === id);

// `jev:policy` follows every settings write: the engine pin and the embeddings model change what each profile resolves to.
// `jev:heads` follows each embedding head adopted, discarded or trained.
const OVERVIEW_EVENTS = ['jev:status', 'laya:status', 'jev:policy', 'jev:heads'];
const readOverview = ({ signal }) => getDecisionClassifiers({ silent: true, signal });

const PURPOSE = {
  jev: LOCAL_MODEL_ENGINES.jev.purpose,
  'laya-mlx': LOCAL_MODEL_ENGINES['laya-mlx'].purpose,
  'embedding-head': LOCAL_MODEL_ENGINES['embedding-head'].purpose,
};
const SETUP_STATES = {
  ready: ['Installed', 'success'],
  incomplete: ['Needs repair', 'warning'],
  installing: ['Installing', 'accent'],
  'not-installed': ['Not installed', 'muted'],
  unsupported: ['Unsupported', 'note'],
  unavailable: ['Unavailable on this server', 'muted'],
};
const EMBEDDINGS_PREREQUISITES = new Set([
  'embedding-head-no-provider', 'embedding-head-no-model', 'embedding-head-provider-not-local',
]);
const UNKNOWN_SETUP = ['Status unknown', 'muted'];
const LINK_CLASS = 'inline-flex min-h-11 items-center rounded border border-port-border px-3 text-sm text-port-accent hover:border-port-accent';
const EMBEDDINGS_PATH = '/models/embeddings';

function engineAction(engine, needsEmbeddings) {
  const state = engine.status?.setupState;
  if (needsEmbeddings) return { label: 'Configure local embeddings', path: EMBEDDINGS_PATH };
  if (engine.status?.supported === false || ['unavailable', 'unsupported'].includes(state) || !Object.hasOwn(SETUP_STATES, state)) return null;
  if (engine.id === 'embedding-head') return { label: 'Open training', path: engine.managePath };
  const label = state === 'installing' ? `View ${engine.name} progress`
    : state === 'incomplete' ? `Repair ${engine.name}`
      : state === 'ready' ? `Open ${engine.name}` : `Set up ${engine.name}`;
  return { label, path: engine.id === 'jev' ? `${engine.managePath}/${state === 'ready' ? 'try' : 'setup'}` : engine.managePath };
}

const engineNames = (ids) => ids.map(id => CLASSIFIERS.find(item => item.id === id)?.label || id).join(' and ');
// What it takes for Local Classifier to answer the decisions Fast Local Model is only measured on, by state.
const JEV_TO_ANSWER = {
  ready: `${LOCAL_MODEL_ENGINES['laya-mlx'].name} pinned`,
  'needs-repair': `repair ${LOCAL_MODEL_ENGINES.jev.name} to enable answers`,
};

/**
 * Which of the three conditions holds: the feature is on, an engine is installed, that engine is ready.
 * The toggle comes from the feature list, which this page updates on its own toggle; the engines come from
 * the overview's availability (`summary` ignores the toggle), which follows the engine status events.
 */
function integrationStatus({ feature, featureError, availability }) {
  if (featureError || !feature) return 'unknown';
  if (!feature.enabled) return 'off';
  const summary = availability?.summary;
  if (!summary) return 'on';
  if (summary.state === 'ready') return `on and ready (${engineNames(summary.engines)})`;
  if (summary.state === 'measure-only') {
    return `on, measuring only (${JEV_TO_ANSWER[availability.engines?.jev] || `set up ${LOCAL_MODEL_ENGINES.jev.name} to enable answers`})`;
  }
  if (summary.state === 'installing') return `on, ${engineNames(summary.engines)} is installing`;
  if (summary.state === 'needs-repair') return `on, ${engineNames(summary.engines)} needs repair`;
  return 'on, no engine installed';
}

function EngineCard({ engine, advice, primary }) {
  const Icon = CLASSIFIERS.find(item => item.id === engine.id)?.icon || Scale;
  const { setupState, issue } = engine.status || {};
  const embedding = engine.id === 'embedding-head';
  const needsEmbeddings = embedding && EMBEDDINGS_PREREQUISITES.has(issue?.code);
  const [setupLabel, setupTone] = needsEmbeddings ? ['Needs local embeddings', 'warning']
    : embedding && setupState === 'not-installed' ? ['Not trained', 'muted']
      : embedding && setupState === 'ready' ? ['Adopted', 'success']
        : embedding && setupState === 'incomplete' ? ['Needs retraining', 'warning']
          : Object.hasOwn(SETUP_STATES, setupState) ? SETUP_STATES[setupState] : UNKNOWN_SETUP;
  const action = engineAction(engine, needsEmbeddings);
  const showIssue = setupState === 'incomplete' || setupState === 'unsupported' || setupState === 'unavailable';
  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-lg border border-port-border bg-port-bg p-3" data-testid={`decision-engine-${engine.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon size={16} className="text-port-accent" aria-hidden="true" />
        <h3 className="font-medium text-white">{engine.name}</h3>
        <Pill tone={setupTone} size="xs">{setupLabel}</Pill>
        {primary && <Pill tone="accent" size="xs" icon={BadgeCheck}>Recommended</Pill>}
      </div>
      <p className="text-sm text-gray-300">{PURPOSE[engine.id]}</p>
      <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1">
        {action && (
          <Link to={needsEmbeddings ? action.path : classifierControlsLink(action.path)} className={LINK_CLASS}>{action.label}</Link>
        )}
        <details className="w-full min-w-0">
          <summary className="min-h-8 cursor-pointer py-2 text-xs text-gray-400 hover:text-white">Model details</summary>
          <div className="space-y-1 break-words text-xs text-gray-400">
            <p>{engine.model}. {engine.summary}</p>
            <p>{engine.footprint} Input limit: {engine.contextLimit}.</p>
            <p>{engine.platform}</p>
            {advice?.reason && <p>{advice.reason}</p>}
            {issue?.action && <p>{issue.action}</p>}
          </div>
        </details>
      </div>
      {showIssue && issue?.message && !needsEmbeddings && <p className="text-xs text-port-warning">{issue.message}</p>}
    </li>
  );
}

export default function DecisionClassifiers({ view }) {
  const navigate = useNavigate();
  const location = useLocation();
  const panel = useRef(null);
  // Models scrolls inside its shell. Explicit action links move focus to the
  // selected controls even for same-engine clicks.
  useEffect(() => {
    if (location.hash !== `#${CLASSIFIER_CONTROLS_ID}` || !panel.current) return;
    panel.current.focus({ preventScroll: true });
    panel.current.scrollIntoView?.({ block: 'start' });
  }, [location]);
  const { features, error: featureError } = useInstanceFeatures();
  const feature = features?.find(item => item.id === DECISION_CLASSIFIERS_FEATURE_ID);
  const { data: overview, error: overviewError, refetch } = useSocketResource(readOverview, { events: OVERVIEW_EVENTS });
  const [saving, setSaving] = useState(false);
  const [toggleError, setToggleError] = useState('');

  if (view && !isClassifier(view)) return (
    <div role="alert">Unknown decision classifier. <button type="button" className="text-port-accent underline"
      onClick={() => navigate(`${DECISION_CLASSIFIERS_PATH}/jev`)}>Open {LOCAL_MODEL_ENGINES.jev.name}</button></div>
  );

  const toggleFeature = () => {
    setSaving(true);
    setToggleError('');
    return updateInstanceFeature(DECISION_CLASSIFIERS_FEATURE_ID, !feature.enabled, { silent: true })
      .then(result => publishInstanceFeatures(result.features, { groups: result.groups }))
      .catch(() => setToggleError('Could not change automated integrations. The previous setting still applies.'))
      .finally(() => setSaving(false));
  };
  const recommendation = overview?.recommendation;
  const candidate = overview?.engines.find(engine => isClassifier(engine.id) && engine.id === recommendation?.primary);
  const recommendationUnverified = Boolean(overviewError || (recommendation?.primary
    && (!candidate || candidate.status?.supported == null || !Object.hasOwn(SETUP_STATES, candidate.status?.setupState))));
  const recommended = !recommendationUnverified && candidate && candidate.status.supported
    && !['unavailable', 'unsupported'].includes(candidate.status.setupState) ? candidate : null;
  const recommendedAction = recommended ? engineAction(recommended,
    recommended.id === 'embedding-head' && EMBEDDINGS_PREREQUISITES.has(recommended.status?.issue?.code)) : null;
  const selectedEngine = CLASSIFIERS.find(item => item.id === view);

  return (
    <div className="space-y-4 min-w-0">
      {!view && overview && (
        <DecisionClassifierGuide engine={recommended} action={recommendedAction} machine={recommendation?.machine}
          onRetry={recommendationUnverified ? refetch : undefined} />
      )}
      {view && <Link to={DECISION_CLASSIFIERS_PATH} className="inline-flex min-h-11 items-center text-sm text-port-accent underline">Setup guide</Link>}
      <section aria-label="Decision classifier overview" className="@container min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p role="status" className="text-xs text-gray-400">
              Automated integrations: {integrationStatus({ feature, featureError, availability: overview?.availability })}.
            </p>
          </div>
          <button type="button" onClick={toggleFeature} disabled={!feature || !!featureError || saving}
            className="min-h-[40px] rounded border border-port-border px-3 py-2 text-sm text-port-accent hover:border-port-accent disabled:opacity-50">
            {saving ? 'Saving…' : feature?.enabled ? 'Disable automated integrations' : 'Enable automated integrations'}
          </button>
        </div>
        {toggleError && <p role="alert" className="text-xs text-port-warning">{toggleError}</p>}
        {overviewError && !overview && (
          <p role="alert" className="text-xs text-port-warning">Could not read this machine’s engine recommendation.{' '}
            <button type="button" onClick={refetch} className="underline">Retry</button></p>
        )}
        {!overview && !overviewError && <p className="text-xs text-gray-400">Checking this machine…</p>}
        {overview && (
          <details className="min-w-0 rounded-md border border-port-border">
            <summary className="min-h-11 cursor-pointer p-3 text-sm font-medium text-port-accent">Compare engines</summary>
            <ul className="grid grid-cols-1 gap-3 p-3 pt-0 @2xl:grid-cols-2 @4xl:grid-cols-3">
              {overview.engines.map(engine => (
                <EngineCard key={engine.id} engine={engine} primary={engine.id === recommended?.id}
                  advice={recommendation?.engines?.find(item => item.id === engine.id)} />
              ))}
            </ul>
          </details>
        )}
      </section>
      {view && <TabPills tabs={CLASSIFIERS} activeTab={view} onChange={id => navigate(`${DECISION_CLASSIFIERS_PATH}/${id}`)}
        ariaLabel="Decision classifiers" controlsIdPrefix="decision-classifier" mobileCompact />}
      {selectedEngine && (
        <div role="tabpanel" id={`decision-classifier-${view}`} aria-labelledby={tabButtonId('decision-classifier', view)}>
          <div id={CLASSIFIER_CONTROLS_ID} ref={panel} tabIndex={-1} role="group"
            aria-label={`${selectedEngine.label} controls`} className="min-w-0 scroll-mt-4 rounded-lg">
            {view === 'jev' ? <JevPanel />
              : view === 'laya-mlx' ? <LayaMlxPanel />
                : <EmbeddingHeadPanel status={overview?.engines.find(engine => engine.id === 'embedding-head')?.status} />}
          </div>
        </div>
      )}
      {overview && (
        <CollapsibleSection label="Automated engine settings" size="bar" id="decision-engine-settings" keepMounted
          className="rounded-lg border border-port-border bg-port-card px-3" bodyClassName="pb-2">
          <p className="mb-2 text-xs text-gray-400">Install, test, or train a classifier regardless of the automated integration setting.</p>
          <DecisionEngineControls availability={overview.availability} onPinChanged={refetch} />
        </CollapsibleSection>
      )}
      <CollapsibleSection label="Try a decision on either engine" size="bar" id="decide-try-panel" keepMounted
        className="rounded-lg border border-port-border bg-port-card px-3" bodyClassName="pb-2">
        <DecideTryForm availability={overview?.availability} />
      </CollapsibleSection>
    </div>
  );
}
