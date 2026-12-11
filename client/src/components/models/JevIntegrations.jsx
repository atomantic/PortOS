import { Link } from '../../lib/router/index.js';
import { formatCount, formatDateTime } from '../../lib/formatters.js';
import { useState } from 'react';
import { DECISION_CLASSIFIERS_FEATURE_ID } from '../../../../server/lib/decisionClassifiers.js';
import { getJevPolicy, updateJevPolicy } from '../../services/apiLocalLlm.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures';

const POLICY_EVENTS = ['jev:policy'];
const loadPolicy = ({ signal }) => getJevPolicy({ silent: true, signal });

const SOURCES = [
  ['github-issue', 'Issue replies and forge maintenance'],
  ['github-notification', 'GitHub notification Assist sorting'],
  ['email', 'Message triage action and priority'],
  ['stacker-news', 'Stacker News classification and risk'],
];
const CONSEQUENCES = { disabled: 'No Jev scoring for this source.', off: 'Compare with chat without changing its answer.', prefer: 'Use local decisions; fall back to chat on abstention or failure.', only: 'Use local decisions; skip unresolved items.' };
const MODES = { disabled: 'Disabled', off: 'Shadow', prefer: 'Prefer local', only: 'Local only' };
// Decisions over the operator's own text have no source policy; each has a mode of its own.
// `prefer` is labelled by what the verdict does for that decision.
const OWN_TEXT_DECISIONS = [
  { id: 'brain-destination', label: 'Brain capture second opinion',
    modes: { disabled: 'Disabled', shadow: 'Shadow', prefer: 'Hold disputed captures for review' },
    consequences: {
      disabled: 'No scoring; the chat classifier files captures.',
      shadow: 'The chat classifier files captures; the classifier is compared afterwards and changes nothing.',
      prefer: 'When Jev chooses a different destination and the chat classifier is under 80% confident, the capture waits in Needs Review with both destinations named. Nothing is filed or moved by Jev.',
    } },
  { id: 'importer-content-type', label: 'Importer content-type auto-detect',
    modes: { disabled: 'Disabled', shadow: 'Shadow', prefer: 'Prefer local' },
    consequences: {
      disabled: 'No scoring; the chat model detects the content type.',
      shadow: 'The chat model detects the content type; the classifier is compared afterwards.',
      prefer: 'The classifier answers without a chat call; chat answers when it abstains or cannot run.',
    } },
  { id: 'memory-worth-extracting', label: 'Agent memory extraction gate',
    modes: { disabled: 'Disabled', shadow: 'Shadow', prefer: 'Skip extraction for routine reports' },
    consequences: {
      disabled: 'No scoring; every finished agent run is sent to the memory extraction model.',
      shadow: 'Extraction runs as before; the classifier is compared with whether it stored a memory.',
      prefer: 'When Jev is confident a run\'s task and report are routine, the extraction model is not called and the run stores no memory. A skipped run is never retried. Any other answer extracts.',
    } },
  { id: 'agent-failure-class', label: 'Unrecognized agent failures',
    modes: { disabled: 'Disabled', shadow: 'Shadow', prefer: 'Block instead of retrying' },
    consequences: {
      disabled: 'No scoring; a failure no rule recognizes is retried up to the usual limit.',
      shadow: 'A failure no rule recognizes is retried as before; the classifier is compared afterwards and changes nothing.',
      prefer: 'When Jev reads an unrecognized failure as waiting on a person, the task is blocked and an investigation is filed; as a task that cannot be done as written, it is blocked with no retry. Anything else is retried as before.',
    } },
  { id: 'post-item-validity', label: 'POST drill word scoring',
    modes: { disabled: 'Disabled', shadow: 'Shadow', prefer: 'Prefer local' },
    consequences: {
      disabled: 'No scoring; the chat model judges every fluency and compound-word answer.',
      shadow: 'The chat model judges every answer; after the score is shown, up to 16 answers per drill are compared with the classifier.',
      prefer: 'Jev judges up to 32 answers per drill before the chat model, about a third of a second each, and its decided answers count toward your score. Anything it does not decide goes to the chat model in one request, so a drill waits for both: worth it only when the chat model is slow or costly.',
    } },
];

const SKIP_LABELS = {
  'feature-off': 'automated integrations were off',
  'integration-off': 'this integration was disabled',
  'no-chat-answer': 'no chat answer',
  'input-over-limit': 'input exceeded the limit',
  'engine-unavailable': 'no engine was available',
};

function DecisionActivity({ id, source, row, policy, enabled }) {
  const last = row?.lastAskedAt;
  const sourceMode = policy?.sources?.[source]?.jevMode;
  const active = enabled && policy && (source ? sourceMode && sourceMode !== 'disabled'
    : id === 'scope-adherence' ? policy.scopeAdherenceEnabled !== false : policy.decisionModes?.[id] !== 'disabled');
  const stale = !last || Date.now() - Date.parse(last) >= 48 * 60 * 60 * 1000;
  const top = active && stale && Object.entries(row?.notAsked ?? {}).sort((a, b) => b[1] - a[1])[0];
  return (
    <p className="text-xs text-gray-300">
      Last asked: {last ? formatDateTime(last) : row?.observed ? 'time unknown' : 'never'}
      {top && (
        <span className="block text-port-warning">
          Most common skip: {SKIP_LABELS[top[0]] ?? top[0]} ({formatCount(top[1])}).
          {top[0] === 'no-chat-answer' && row.lastChatSkip === 'classifier-unassigned' && (
            <> No memory classifier was assigned at the last missed comparison.{' '}
              <Link className="text-port-accent underline" to="/settings/ai-assignments?q=Memory+extraction+model">Choose an extraction model</Link>
            </>
          )}
        </span>
      )}
    </p>
  );
}

export default function JevIntegrations({ registry, decisions, status }) {
  const { features, error: featureError } = useInstanceFeatures();
  const feature = features?.find(item => item.id === DECISION_CLASSIFIERS_FEATURE_ID);
  const { data: policy, updateData: setPolicy, error, refetch } = useSocketResource(loadPolicy, { events: POLICY_EVENTS });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const save = (patch) => {
    setSaving(true);
    setSaveError('');
    return updateJevPolicy(patch, { silent: true }).then(setPolicy)
      .catch(() => setSaveError('Could not save Jev settings. The previous settings remain displayed.'))
      .finally(() => setSaving(false));
  };

  return (
    <div className="space-y-4 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-white">Runtime and integrations</h3>
      <p className="text-sm text-gray-300" role="status">
        Integrations: {featureError || !feature ? 'unknown' : feature.enabled ? 'enabled' : 'disabled'}.
        {' '}Runtime: {!status ? 'unknown' : status.resident ? 'model loaded' : status.ready ? 'installed, idle' : 'not ready'}.
      </p>
      <p className="text-xs text-gray-400">The model starts on the first scoring request and unloads after ten idle minutes. Automated integrations are turned on and off at the top of this page; turning them off prevents new automatic scoring, while manual scoring and training remain explicit actions. Use Unload now to release a resident model.</p>
      <p className="text-xs text-gray-400">Shadow compares with the chat provider without changing its answer. Prefer local falls back to chat on abstention or failure. Local only skips unresolved items. Disabled runs no Jev scoring for that source. All sources also require automated integrations to be on and an engine that is installed and ready; a Local only source with no ready engine keeps skipping.</p>
      {(error || saveError) && <p role="alert" className="text-xs text-port-warning">{saveError || 'Could not refresh integration settings; displayed settings may be stale.'} <button type="button" onClick={refetch} className="underline">Retry</button></p>}
      {!policy && !error && <p className="text-xs text-gray-400">Loading integration settings…</p>}
      <fieldset disabled={saving || !!error || !policy} className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {SOURCES.map(([source, label]) => (
          <div key={source} className="min-w-0">
            <label htmlFor={`jev-source-${source}`} className="block text-xs text-gray-300 mb-1">{label}</label>
            <select id={`jev-source-${source}`} value={policy?.sources?.[source]?.jevMode || 'off'}
              disabled={!policy?.sources?.[source]}
              onChange={event => save({ sources: { [source]: { jevMode: event.target.value } } })}
              className="w-full bg-port-bg border border-port-border rounded p-2 text-sm text-white">
              {Object.entries(MODES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
            <p className="text-xs text-gray-300 mt-1">{CONSEQUENCES[policy?.sources?.[source]?.jevMode] || 'Awaiting saved policy.'}</p>
            {policy && !policy.sources?.[source] && <p className="text-xs text-port-warning">Invalid policy; repair content safety settings.</p>}
            <p className="text-xs text-gray-500 mt-1">Additional margin floor: {policy?.sources?.[source]?.jevMinMargin ?? 'per-decision default'}</p>
          </div>
        ))}
        <div>
          <label htmlFor="jev-scope-enabled" className="block text-xs text-gray-300 mb-1">Issue / PR scope adherence</label>
          <select id="jev-scope-enabled" value={policy?.scopeAdherenceEnabled === false ? 'disabled' : 'enabled'}
            onChange={event => save({ scopeAdherenceEnabled: event.target.value === 'enabled' })}
            className="w-full bg-port-bg border border-port-border rounded p-2 text-sm text-white">
            <option value="enabled">Enabled — on-demand advisory</option><option value="disabled">Disabled</option>
          </select>
        </div>
        {OWN_TEXT_DECISIONS.map(({ id, label, modes, consequences }) => {
          const mode = policy?.decisionModes?.[id] || 'shadow';
          return (
            <div key={id} className="min-w-0">
              <label htmlFor={`jev-decision-${id}`} className="block text-xs text-gray-300 mb-1">{label}</label>
              <select id={`jev-decision-${id}`} value={mode}
                onChange={event => save({ decisionModes: { [id]: event.target.value } })}
                className="w-full bg-port-bg border border-port-border rounded p-2 text-sm text-white">
                {Object.entries(modes).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
              </select>
              <p className="text-xs text-gray-300 mt-1">{consequences[mode]}</p>
            </div>
          );
        })}
      </fieldset>
      <p className="text-xs text-gray-400">Scope adherence runs when you click Check scope on an issue or PR: retrieve up to three relevant PRD.md / GOALS.md clauses, then score each change against a clause. It does not block completion. Stacker News uses Jev only to escalate; an allowed / low-risk answer still requires the existing analysis. GitHub notification sorting runs only for accounts in Assist or Autopilot.</p>
      <p className="text-xs text-gray-400">The failure classifier reads only the end of a failed run&apos;s output, and only after Prompt Guard clears it. Generated tasks that the approval keywords pass are also scored for acting in public as you. That signal is counted in the statistics and has no setting: it never holds or releases a task.</p>
      <p className="text-xs text-gray-400">Agent-completion goal fidelity uses a separate chat-model reviewer, with forge verification for merge objectives. Jev does not grade those completions. <Link to="/models/code-reviewers" className="text-port-accent underline">Manage completion reviews</Link></p>
      <Link to="/models/llms/abuse" className="text-xs text-port-accent underline">Advanced source policies and margin overrides</Link>
      <details className="text-xs text-gray-300 border border-port-border rounded p-3">
        <summary className="cursor-pointer text-port-accent">Questions, answer options, and decision formula · Last asked and skips</summary>
        <p className="my-3">Each option receives an entailment probability. Winner = highest entailment; margin = winner minus runner-up. Accept only when margin ≥ max(decision floor, winning option floor, source override); otherwise abstain. Agreement with chat measures consistency, not correctness. Scope adherence has no chat comparison.</p>
        <p className="my-3">Laya-MLX reads one question and a short choice per option instead of a sentence per option. Its margin is the gap between the top two choice probabilities, and its floor is never below 0.5. On the decisions below it is compared with the chat model and never answers in its place.</p>
        {!registry && <p>Decision definitions unavailable. Refresh the page to retry.</p>}
        {Object.entries(registry || {}).map(([id, definition]) => (
          <div key={id} className="border-t border-port-border py-3 space-y-2">
            <h4 className="font-medium text-white">{definition.label}</h4>
            <DecisionActivity id={id} source={definition.source} row={decisions?.find(row => row.decisionId === id)}
              policy={error ? null : policy} enabled={!featureError && feature?.enabled} />
            <p>Decision margin floor: {definition.minMargin}</p>
            {definition.question && <p>Laya-MLX question: {definition.question}</p>}
            {definition.question && definition.profile !== 'fast' && <p className="text-gray-400">Laya-MLX is measured on this decision and does not answer it.</p>}
            <ul className="space-y-2">{definition.options.map(option => (
              <li key={option.value}>
                <strong>{option.value}</strong>: {option.hypothesis} <span className="text-gray-500">(floor {Math.max(definition.minMargin, option.minMargin || 0)})</span>
                {option.choice && <span className="block text-gray-400">Laya-MLX choice: {option.choice}</span>}
              </li>
            ))}</ul>
          </div>
        ))}
      </details>
    </div>
  );
}
