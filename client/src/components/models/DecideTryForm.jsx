import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { DECISION_CLASSIFIER_ENGINES, DECISION_CLASSIFIERS_PATH } from '../../../../server/lib/decisionClassifiers.js';
import { decide } from '../../services/apiLocalLlm.js';
import { classifierControlsLink } from './decisionClassifierLinks.js';

const PREMISE_LIMIT = 32000;

const ENGINE_NAMES = Object.fromEntries(DECISION_CLASSIFIER_ENGINES.map(engine => [engine.id, engine.name]));
const ABUSE_GUARD_PATH = '/models/llms/abuse';
// Jev's Install and Repair live on its Setup view; Laya-MLX's are on its page.
const JEV_SETUP_PATH = classifierControlsLink(`${DECISION_CLASSIFIERS_PATH}/jev/setup`);
const LAYA_PATH = classifierControlsLink(`${DECISION_CLASSIFIERS_PATH}/laya-mlx`);
const FIELD_CLASS = 'w-full rounded border border-port-border bg-port-bg p-2 text-sm text-white disabled:opacity-50';

// What is missing when no engine can answer the chosen profile, named beside the Run button.
const MISSING = {
  'classifiers-disabled': 'Automated integrations are off, so no engine answers. Turn them on at the top of this page.',
  'classifiers-not-installed': 'No engine that may answer this profile is installed.',
  'classifiers-not-ready': 'The engine for this profile is installing or needs repair.',
};
const REFUSALS = {
  ...MISSING,
  'decide-content-blocked': 'The abuse guard flagged this text, so it was not scored.',
  'decide-screening-unavailable': 'The abuse guard could not screen this text, so it was not scored.',
  'decide-wording-too-long': 'The question and its longest option are too long for the engine that would answer. Shorten them.',
  'jev-premise-too-large': 'The text is too long for the engine that would answer.',
  'laya-context-too-long': 'The text, question and options together are too long for the engine that would answer.',
};
const refusalText = (code) => (Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : 'The engine could not answer. Check its status above, then try again.');

/**
 * The engine-neutral Try form: one question about one text, answered by whichever engine the profile and the
 * engine pin select, through the same call agents use. The answer is advisory and nothing is saved.
 *
 * `availability` is the overview's availability read: it names what is missing before the request is sent.
 */
export default function DecideTryForm({ availability }) {
  const [question, setQuestion] = useState('Which option best describes this text?');
  const [premise, setPremise] = useState('');
  const [optionsText, setOptionsText] = useState('');
  const [profile, setProfile] = useState('accurate');
  const [untrusted, setUntrusted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const options = optionsText.split('\n').map(value => value.trim()).filter(Boolean);
  const valid = !isTextOverLimit(premise, PREMISE_LIMIT) && premise.trim() && question.trim() && options.length >= 2 && options.length <= 12
    && new Set(options).size === options.length && options.every(option => option.length <= 200);
  const answering = availability?.profiles?.[profile];
  const missing = answering && !answering.available ? MISSING[answering.code] || MISSING['classifiers-not-installed'] : null;
  // Laya-MLX can answer only a fast request, and only on a machine that runs it.
  const offerLaya = profile === 'fast' && availability?.engines?.['laya-mlx'] !== 'unsupported';
  const edit = setter => event => { setter(event.target.value); setResult(null); };

  const run = () => {
    setBusy(true);
    setResult(null);
    return decide({ premise, question, options, profile, untrusted }, { silent: true })
      .then(setResult)
      // Shown in the result box beside the form: the operator is iterating on this input right here.
      .catch(error => setResult({ ok: false, code: error?.code || null }))
      .finally(() => setBusy(false));
  };

  return (
    <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <p className="text-xs text-gray-400">Ask one question about one text. Whichever engine the profile and the engine setting select answers it, through the same call agents use. The answer is advisory: never a permission or a safety check. Nothing is saved or counted.</p>
        <div>
          <label htmlFor="decide-question" className="mb-1 block text-xs text-gray-300">Question</label>
          <input id="decide-question" value={question} maxLength={1000} onChange={edit(setQuestion)} disabled={busy} className={FIELD_CLASS} />
        </div>
        <div>
          <label htmlFor="decide-premise" className="mb-1 block text-xs text-gray-300">Text</label>
          <LimitedTextarea id="decide-premise" value={premise} limit={PREMISE_LIMIT} rows={4} onChange={edit(setPremise)} disabled={busy} className={FIELD_CLASS} />
        </div>
        <div>
          <label htmlFor="decide-options" className="mb-1 block text-xs text-gray-300">Options (2–12 unique answers, one per line)</label>
          <textarea id="decide-options" value={optionsText} rows={3} onChange={edit(setOptionsText)} disabled={busy} className={FIELD_CLASS} />
        </div>
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          <div>
            <label htmlFor="decide-profile" className="mb-1 block text-xs text-gray-300">Profile</label>
            <select id="decide-profile" value={profile} onChange={edit(setProfile)} disabled={busy}
              className="min-h-[40px] rounded border border-port-border bg-port-bg px-2 text-sm text-white disabled:opacity-50">
              <option value="accurate">Accurate: Jev only</option>
              <option value="fast">Fast: Laya-MLX first, quicker and less accurate</option>
            </select>
          </div>
          <label htmlFor="decide-untrusted" className="flex min-h-[40px] items-center gap-2 text-xs text-gray-300">
            <input id="decide-untrusted" type="checkbox" checked={untrusted} disabled={busy}
              onChange={event => { setUntrusted(event.target.checked); setResult(null); }} />
            This text came from outside this install: screen it with the abuse guard first
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={run} disabled={busy || !valid || !!missing}
            className="min-h-[40px] rounded border border-port-accent/40 bg-port-accent/20 px-3 text-sm text-port-accent hover:bg-port-accent/30 disabled:opacity-50">
            {busy ? 'Deciding…' : 'Decide'}
          </button>
          {missing && (
            <p className="min-w-0 break-words text-xs text-port-warning">{missing}
              {answering.code !== 'classifiers-disabled' && <>
                {' '}<Link to={JEV_SETUP_PATH} className="underline">Set up or repair Jev</Link>
                {offerLaya && <> or <Link to={LAYA_PATH} className="underline">Laya-MLX</Link></>}.
              </>}
            </p>
          )}
        </div>
      </div>
      <div className="min-w-0 space-y-2 self-start rounded border border-port-border p-3" role="status" data-testid="decide-result">
        <h4 className="text-sm font-medium text-white">Result</h4>
        {!result && <p className="text-sm text-gray-400">{busy ? 'Asking the engine. The first question loads the model, which can take a minute.' : 'Enter a text and at least two options, then decide.'}</p>}
        {result?.ok === false && (
          <p className="break-words text-sm text-port-warning">{refusalText(result.code)}
            {result.code === 'decide-screening-unavailable' && <>{' '}<Link to={ABUSE_GUARD_PATH} className="underline">Open Abuse Guard</Link>.</>}
          </p>
        )}
        {result?.kind === 'abstained' && (
          <>
            <p className="text-sm text-port-warning">Abstained: the options were too close to separate.</p>
            <p className="text-xs text-gray-400">Asked {ENGINE_NAMES[result.engine] || result.engine} · margin {result.margin?.toFixed(3)}. Treat this as no answer, never as “take the top one anyway”.</p>
          </>
        )}
        {result?.kind === 'decided' && (
          <>
            <p className="break-words text-sm text-port-success">Chose: {result.choice}</p>
            <p className="text-xs text-gray-400">Answered by {ENGINE_NAMES[result.engine] || result.engine} · margin {result.margin?.toFixed(3)} · confidence {result.confidence?.toFixed(3)}</p>
          </>
        )}
        <p className="text-xs text-gray-500">Confidence is Jev’s entailment probability or Laya-MLX’s uncalibrated choice probability; the two are not comparable. Laya-MLX’s answer to a question nobody has evaluated is a weaker signal than Jev’s.</p>
      </div>
    </div>
  );
}
