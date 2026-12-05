import { useState } from 'react';
import CollapsibleSection from '../ui/CollapsibleSection';
import Pill from '../ui/Pill';
import { DECISION_CLASSIFIER_ENGINES } from '../../../../server/lib/decisionClassifiers.js';
import { getDecisionEngine, getJevDecisionStats, getLayaStatus, unloadLaya, updateDecisionEngine } from '../../services/apiLocalLlm.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount, formatPercent } from '../../utils/formatters';

// Every settings write announces `jev:policy`, the engine pin included.
const PIN_EVENTS = ['jev:policy'];
const LAYA_EVENTS = ['laya:status'];
const STATS_EVENTS = ['jev:stats'];
const readPin = ({ signal }) => getDecisionEngine({ silent: true, signal });
const readLaya = ({ signal }) => getLayaStatus({ silent: true, signal });
const readStats = ({ signal }) => getJevDecisionStats({ silent: true, signal });

const ENGINE_NAMES = Object.fromEntries(DECISION_CLASSIFIER_ENGINES.map(engine => [engine.id, engine.name]));
const engineName = (id) => ENGINE_NAMES[id] || id;
const PIN_LABELS = { auto: 'Auto: each decision’s own engine order' };
const PROFILES = [['accurate', 'Accurate decisions'], ['fast', 'Fast decisions']];
const NO_ANSWER = {
  'classifiers-disabled': 'no engine answers while automated integrations are off',
  'classifiers-not-installed': 'no engine that may answer is installed; the chat model answers',
  'classifiers-not-ready': 'the engine is installing or needs repair; the chat model answers',
};

/** What a decision of one profile gets on this machine, from the server's availability read. */
function profileOutcome(profile) {
  if (!profile) return 'unknown';
  // A head answers only the decision it was trained for.
  if (profile.available && profile.engine === 'embedding-head') return 'an adopted embedding head answers its decision; the chat model answers the rest';
  if (profile.available) return `${engineName(profile.engine)} answers`;
  if (profile.measureOnly) return `${engineName(profile.engine)} is measured and does not answer; the chat model answers`;
  return NO_ANSWER[profile.code] || 'no engine answers';
}

// An unmeasured rate reads as "—", never as 0%.
const formatRate = (rate) => formatPercent(rate === null || rate === undefined ? null : rate * 100);
// Laya-MLX answers only `fast` decisions. On every other decision its row is a comparison with the chat model.
const answers = (engineId, profile) => engineId !== 'laya-mlx' || profile === 'fast';

/**
 * One row per decision and engine: every fixed decision, then any counted decision that is not one. An embedding head
 * answers only the decision it was trained for, so its row appears only where it has counted something.
 */
function agreementRows(stats) {
  const counted = new Map((stats?.decisions || []).map(row => [row.decisionId, row]));
  const fixed = Object.entries(stats?.registry || {}).map(([id, definition]) => ({ id, label: definition.label, profile: definition.profile, source: definition.source ?? null }));
  const others = [...counted.values()].filter(row => !Object.hasOwn(stats?.registry || {}, row.decisionId))
    .map(row => ({ id: row.decisionId, label: row.label, profile: row.profile, source: null }));
  return [...fixed, ...others].flatMap(decision => DECISION_CLASSIFIER_ENGINES.map(engine => ({
    key: `${decision.id}:${engine.id}`, decision, engine, counters: counted.get(decision.id)?.engines?.[engine.id] || null,
  })).filter(row => row.engine.id !== 'embedding-head' || row.counters));
}

const formatMargin = (margin) => margin.toFixed(2);
const binLabel = (index, count) => `${formatMargin(index / count)}–${formatMargin((index + 1) / count)}`;

/**
 * Where a suggested floor could be applied. Only Jev's floor on a decision that has a source can be raised, by that
 * source's minimum decision margin; Laya-MLX is measured everywhere, so its suggestion is information only.
 */
function suggestionNote(engineId, decision) {
  if (engineId === 'laya-mlx') return 'information only';
  return decision.source ? 'the source’s minimum decision margin can raise it' : 'no setting applies it';
}

/** The shipped floor, the floor the margin bins support, and the bins themselves on request. */
function FloorCell({ counters, engineId, decision }) {
  if (!counters?.bins || typeof counters.minMargin !== 'number') return '—';
  const { bins, minMargin, suggestedMinMargin } = counters;
  return (
    <div className="space-y-0.5">
      <div>{formatMargin(minMargin)}</div>
      {suggestedMinMargin !== null && (
        <div className="text-gray-400">
          {suggestedMinMargin > minMargin ? `suggested ${formatMargin(suggestedMinMargin)}` : 'bins support it'}
          <span className="text-gray-500"> · {suggestionNote(engineId, decision)}</span>
        </div>
      )}
      {bins.some(bin => bin.compared > 0) && (
        <details>
          <summary className="cursor-pointer text-gray-400 hover:text-white">Margin bins</summary>
          <table className="mt-1 text-xs" aria-label={`${decision.label}, ${engineName(engineId)}: agreement by margin`}>
            <thead>
              <tr className="text-left text-gray-500">
                <th scope="col" className="pr-3 font-medium">Margin</th>
                <th scope="col" className="font-medium">Agreed</th>
              </tr>
            </thead>
            <tbody>
              {bins.map((bin, index) => (
                <tr key={binLabel(index, bins.length)}>
                  <th scope="row" className="pr-3 text-left font-normal">{binLabel(index, bins.length)}</th>
                  <td>{formatRate(bin.agreementRate)}<span className="text-gray-500"> of {formatCount(bin.compared, { fallback: '0' })}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

function AgreementTable() {
  const { data: stats, error } = useSocketResource(readStats, { events: STATS_EVENTS });
  const rows = agreementRows(stats);
  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-400">Each engine’s verdicts compared with the chat model’s answer, per decision. Counts only: no text is recorded. Agreement measures consistency with the chat model, not correctness. Decisions made through Try a decision or the agent tool are not counted.</p>
      <p className="text-xs text-gray-400">Floor is the margin a verdict must clear on that engine; a decision’s per-option floors stay above it. Margin bins also compare the leading option of a shadow run that fell under the floor. A floor is suggested from the lowest bin where at least 95% of 50 or more comparisons from there up agreed, and never below the floor shipped. Nothing changes a floor on its own, and nothing lowers one.</p>
      {error && <p role="alert" className="text-xs text-port-warning">Agreement counts could not be read; any displayed counts may be stale.</p>}
      {!stats && !error && <p className="text-xs text-gray-400">Loading agreement counts…</p>}
      {stats && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="decision-engine-agreement">
            <thead>
              <tr className="text-left text-gray-400">
                <th scope="col" className="py-1 pr-3 font-medium">Decision</th>
                <th scope="col" className="py-1 pr-3 font-medium">Engine</th>
                <th scope="col" className="py-1 pr-3 font-medium">Role</th>
                <th scope="col" className="py-1 pr-3 font-medium">Observed</th>
                <th scope="col" className="py-1 pr-3 font-medium">Abstained</th>
                <th scope="col" className="py-1 pr-3 font-medium">Unavailable</th>
                <th scope="col" className="py-1 pr-3 font-medium">Agreed</th>
                <th scope="col" className="py-1 pr-3 font-medium">Floor</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, decision, engine, counters }) => (
                <tr key={key} className="border-t border-port-border/60 text-gray-300">
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal text-white">{decision.label}</th>
                  <td className="py-1.5 pr-3">{engine.name}</td>
                  <td className="py-1.5 pr-3">
                    {answers(engine.id, decision.profile)
                      ? <Pill tone="success" size="xs">Answers</Pill>
                      : <Pill tone="muted" size="xs">Measured, does not answer</Pill>}
                  </td>
                  <td className="py-1.5 pr-3">{formatCount(counters?.observed, { fallback: '0' })}</td>
                  <td className="py-1.5 pr-3">{formatRate(counters?.abstentionRate)}</td>
                  <td className="py-1.5 pr-3">{formatCount(counters?.unavailable, { fallback: '0' })}</td>
                  <td className="py-1.5 pr-3">
                    {formatRate(counters?.agreementRate)}
                    <span className="text-gray-500"> of {formatCount(counters?.compared, { fallback: '0' })}</span>
                  </td>
                  <td className="py-1.5 pr-3 align-top"><FloorCell counters={counters} engineId={engine.id} decision={decision} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Engine controls for the Decision Classifiers overview: the engine pin with what each profile resolves to on this
 * machine, the Laya-MLX worker with Unload now, and agreement per decision and engine.
 *
 * `availability` is the overview's availability read; `onPinChanged` re-reads it after this page saves a pin.
 */
export default function DecisionEngineControls({ availability, onPinChanged }) {
  const { data: pin, error: pinError, refetch: refetchPin, updateData: setPin } = useSocketResource(readPin, { events: PIN_EVENTS });
  const { data: laya, updateData: setLaya } = useSocketResource(readLaya, { events: LAYA_EVENTS });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [unloading, setUnloading] = useState(false);
  const [unloadError, setUnloadError] = useState('');

  const savePin = (engine) => {
    setSaving(true);
    setSaveError('');
    return updateDecisionEngine(engine, { silent: true })
      .then((saved) => { setPin(saved); onPinChanged?.(); })
      .catch(() => setSaveError('Could not change the engine. The previous setting still applies.'))
      .finally(() => setSaving(false));
  };
  const unload = () => {
    setUnloading(true);
    setUnloadError('');
    return unloadLaya({ silent: true })
      .then(() => setLaya(current => (current ? { ...current, resident: false } : current)))
      .catch(() => setUnloadError('Could not unload the Laya-MLX worker.'))
      .finally(() => setUnloading(false));
  };

  return (
    <div className="min-w-0 space-y-3 border-t border-port-border pt-3" data-testid="decision-engine-controls">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0">
          <label htmlFor="decision-engine-pin" className="mb-1 block text-xs text-gray-300">Engine</label>
          <select id="decision-engine-pin" value={pin?.engine || 'auto'} disabled={!pin || !!pinError || saving}
            onChange={event => savePin(event.target.value)}
            className="min-h-[40px] max-w-full rounded border border-port-border bg-port-bg px-2 text-sm text-white disabled:opacity-50">
            {(pin?.choices || ['auto']).map(choice => (
              <option key={choice} value={choice}>{PIN_LABELS[choice] || `${engineName(choice)} only`}</option>
            ))}
          </select>
        </div>
        {laya?.supported && (
          <div className="flex min-h-[40px] min-w-0 flex-wrap items-center gap-2 text-xs text-gray-300">
            <span role="status">Laya-MLX worker: {laya.resident ? 'model loaded' : 'not loaded'}.</span>
            {laya.resident && (
              <button type="button" onClick={unload} disabled={unloading}
                className="min-h-[40px] rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50">
                {unloading ? 'Unloading…' : 'Unload now'}
              </button>
            )}
          </div>
        )}
      </div>
      {(pinError || saveError) && (
        <p role="alert" className="text-xs text-port-warning">{saveError || 'Could not read the engine setting.'}{' '}
          <button type="button" onClick={refetchPin} className="underline">Retry</button></p>
      )}
      {unloadError && <p role="alert" className="text-xs text-port-warning">{unloadError}</p>}
      <ul className="space-y-1 text-xs text-gray-300" aria-label="What each decision profile resolves to on this machine">
        {PROFILES.map(([id, label]) => (
          <li key={id} className="break-words">{label}: {profileOutcome(availability?.profiles?.[id])}.</li>
        ))}
      </ul>
      <p className="text-xs text-gray-400">Auto asks an adopted embedding head first for its decision, then Jev for accurate decisions and Laya-MLX first for fast ones. Pinning Jev or Laya-MLX makes it the only one asked, so no embedding head answers. Laya-MLX never answers an accurate decision, pinned or not: it is compared with the chat model there.</p>
      <CollapsibleSection label="Agreement by decision and engine" size="bar" id="decision-engine-agreement-panel"
        className="border-t border-port-border" bodyClassName="pb-2">
        <AgreementTable />
      </CollapsibleSection>
    </div>
  );
}
