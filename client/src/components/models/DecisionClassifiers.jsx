import { useState } from 'react';
import { Link, Navigate, useNavigate } from '../../lib/router/index.js';
import { BadgeCheck, Gauge, Scale, Sigma } from '../icons';
import CollapsibleSection from '../ui/CollapsibleSection';
import Pill from '../ui/Pill';
import TabPills from '../ui/TabPills';
import DecideTryForm from './DecideTryForm';
import DecisionEngineControls from './DecisionEngineControls';
import EmbeddingHeadPanel from './EmbeddingHeadPanel';
import JevPanel from './JevPanel';
import LayaMlxPanel from './LayaMlxPanel';
import { DECISION_CLASSIFIERS_FEATURE_ID, DECISION_CLASSIFIERS_PATH } from '../../../../server/lib/decisionClassifiers.js';
import { getDecisionClassifiers } from '../../services/apiLocalLlm.js';
import { updateInstanceFeature } from '../../services/apiSystem.js';
import { publishInstanceFeatures, useInstanceFeatures } from '../../hooks/useInstanceFeatures';
import { useSocketResource } from '../../hooks/useSocketResource';

// Selection is route-backed and stays discoverable while integrations are off.
export const CLASSIFIERS = [
  { id: 'jev', label: 'Jev', icon: Scale },
  { id: 'laya-mlx', label: 'Laya-MLX', icon: Gauge },
  { id: 'embedding-head', label: 'Embedding head', icon: Sigma },
];
const isClassifier = (id) => CLASSIFIERS.some(item => item.id === id);

// `jev:policy` follows every settings write: the engine pin and the embeddings model change what each profile resolves to.
// `jev:heads` follows each embedding head adopted, discarded or trained.
const OVERVIEW_EVENTS = ['jev:status', 'laya:status', 'jev:policy', 'jev:heads'];
const readOverview = ({ signal }) => getDecisionClassifiers({ silent: true, signal });

const ROLES = { accurate: 'Accurate', fast: 'Fast', trained: 'Trained per decision' };
const SETUP_STATES = {
  ready: ['Installed', 'success'],
  incomplete: ['Needs repair', 'warning'],
  installing: ['Installing', 'accent'],
  'not-installed': ['Not installed', 'muted'],
  unsupported: ['Not on this machine', 'note'],
  unavailable: ['Unavailable on this server', 'muted'],
};
const UNKNOWN_SETUP = ['Status unknown', 'muted'];
// Jev's Install and Repair live on its Setup task view; Laya-MLX's are on its page.
const SETUP_PATHS = { jev: `${DECISION_CLASSIFIERS_PATH}/jev/setup` };
const LINK_CLASS = 'inline-flex min-h-[36px] items-center rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white';
const setupPath = (engine) => SETUP_PATHS[engine.id] || engine.managePath;

const engineNames = (ids) => ids.map(id => CLASSIFIERS.find(item => item.id === id)?.label || id).join(' and ');
// What it takes for Jev to answer the decisions Laya-MLX is only measured on, by Jev's state.
const JEV_TO_ANSWER = { ready: 'the engine setting pins Laya-MLX', 'needs-repair': 'repair Jev to answer them' };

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
    return `on, measuring only (Laya-MLX does not answer these decisions; ${JEV_TO_ANSWER[availability.engines?.jev] || 'install Jev to answer them'})`;
  }
  if (summary.state === 'installing') return `on, ${engineNames(summary.engines)} is installing`;
  if (summary.state === 'needs-repair') return `on, ${engineNames(summary.engines)} needs repair`;
  return 'on, no engine installed';
}

/** The engine to set up or repair beside a not-ready status: the broken one, or the one recommended for this machine. */
function engineToFix(overview, enabled) {
  const summary = overview?.availability?.summary;
  if (!enabled || !summary) return null;
  const id = summary.state === 'needs-repair' ? summary.engines[0] : summary.state === 'not-installed' ? overview.recommendation?.primary : null;
  const engine = overview.engines.find(item => item.id === id);
  return engine ? { engine, label: `${summary.state === 'needs-repair' ? 'Repair' : 'Set up'} ${engine.name}` } : null;
}

function EngineCard({ engine, advice, active }) {
  const Icon = CLASSIFIERS.find(item => item.id === engine.id)?.icon || Scale;
  const [setupLabel, setupTone] = Object.hasOwn(SETUP_STATES, engine.status?.setupState) ? SETUP_STATES[engine.status.setupState] : UNKNOWN_SETUP;
  const issue = engine.status?.issue;
  const offerSetup = engine.status?.supported !== false && engine.status?.ready !== true;
  return (
    <li className="min-w-0 space-y-2 rounded-lg border border-port-border bg-port-bg p-3" data-testid={`decision-engine-${engine.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon size={16} className="text-port-accent" aria-hidden="true" />
        <h3 className="font-medium text-white">{engine.name}</h3>
        <Pill tone="muted" size="xs">{ROLES[engine.role] || engine.role}</Pill>
        <Pill tone={setupTone} size="xs">{setupLabel}</Pill>
        {advice?.recommended && <Pill tone="accent" size="xs" icon={BadgeCheck}>Recommended for this machine</Pill>}
      </div>
      <p className="break-words text-xs text-gray-300">{engine.model}. {engine.summary}</p>
      <p className="break-words text-xs text-gray-400">{engine.footprint} Input limit: {engine.contextLimit}.</p>
      {advice?.reason && <p className="break-words text-xs text-gray-400">{advice.reason}</p>}
      {issue && <p className="break-words text-xs text-port-warning">{[issue.message, issue.action].filter(Boolean).join(' ')}</p>}
      {(offerSetup || !active) && (
        <Link to={offerSetup ? setupPath(engine) : engine.managePath} className={LINK_CLASS}>
          {offerSetup ? `Set up ${engine.name}` : `Open ${engine.name}`}
        </Link>
      )}
    </li>
  );
}

export default function DecisionClassifiers({ view }) {
  const navigate = useNavigate();
  const { features, error: featureError } = useInstanceFeatures();
  const feature = features?.find(item => item.id === DECISION_CLASSIFIERS_FEATURE_ID);
  const { data: overview, error: overviewError, refetch } = useSocketResource(readOverview, { events: OVERVIEW_EVENTS });
  const [saving, setSaving] = useState(false);
  const [toggleError, setToggleError] = useState('');

  if (!view) {
    // Land on the engine recommended for this machine. Jev is the fallback when none is recommended or the recommendation cannot be read.
    if (!overview && !overviewError) return <p role="status" className="text-sm text-gray-400">Checking this machine…</p>;
    const recommended = overview?.recommendation?.primary;
    return <Navigate to={`${DECISION_CLASSIFIERS_PATH}/${isClassifier(recommended) ? recommended : 'jev'}`} replace />;
  }
  if (!isClassifier(view)) return (
    <div role="alert">Unknown decision classifier. <button type="button" className="text-port-accent underline"
      onClick={() => navigate(`${DECISION_CLASSIFIERS_PATH}/jev`)}>Open Jev</button></div>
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
  const fix = engineToFix(overview, !featureError && feature?.enabled === true);

  return (
    <div className="space-y-4 min-w-0">
      <section aria-label="Decision classifier overview" className="@container min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm text-gray-300">Local models that choose between fixed answers in place of a chat call, and abstain when they cannot separate the options.</p>
            <p role="status" className="text-xs text-gray-400">
              Automated integrations: {integrationStatus({ feature, featureError, availability: overview?.availability })}.
              {fix && <>{' '}<Link to={setupPath(fix.engine)} className="text-port-accent underline">{fix.label}</Link>.</>}
              {' '}A classifier answers only when this is on and an engine is installed and ready. Installing an engine, scoring by hand and training are explicit actions and work either way.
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
        {recommendation && <p className="break-words text-sm text-gray-300">This machine: {recommendation.machine}. {recommendation.reason}</p>}
        {overview && (
          <ul className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
            {overview.engines.map(engine => (
              <EngineCard key={engine.id} engine={engine} active={engine.id === view}
                advice={recommendation?.engines?.find(item => item.id === engine.id)} />
            ))}
          </ul>
        )}
        {overview && <DecisionEngineControls availability={overview.availability} onPinChanged={refetch} />}
        <CollapsibleSection label="Try a decision on either engine" size="bar" id="decide-try-panel" keepMounted
          className="border-t border-port-border" bodyClassName="pb-2">
          <DecideTryForm availability={overview?.availability} />
        </CollapsibleSection>
      </section>
      <TabPills tabs={CLASSIFIERS} activeTab={view} onChange={id => navigate(`${DECISION_CLASSIFIERS_PATH}/${id}`)}
        ariaLabel="Decision classifiers" controlsIdPrefix="decision-classifier" mobileCompact />
      <div role="tabpanel" id={`decision-classifier-${view}`} aria-labelledby={`tab-${view}`}>
        {view === 'jev' ? <JevPanel />
          : view === 'laya-mlx' ? <LayaMlxPanel />
            : <EmbeddingHeadPanel status={overview?.engines.find(engine => engine.id === 'embedding-head')?.status} />}
      </div>
    </div>
  );
}
