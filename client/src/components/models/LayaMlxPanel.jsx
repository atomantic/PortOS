import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { getLayaStatus, installLaya, scoreLaya } from '../../services/apiLocalLlm.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount, formatPercent } from '../../lib/formatters';
import { LOCAL_MODEL_ENGINES, LOCAL_MODEL_HELP } from '../../../../server/lib/ui/copyGlossary.js';

const PREMISE_LIMIT = 12000;

const STATUS_EVENTS = ['laya:status'];
const readStatus = () => getLayaStatus({ silent: true });

const FAST_MODEL = LOCAL_MODEL_ENGINES['laya-mlx'].name;
const LOCAL_CLASSIFIER = LOCAL_MODEL_ENGINES.jev.name;

const ERRORS = {
  'laya-unsupported': `${FAST_MODEL} requires Apple Silicon and macOS 14 or newer. ${LOCAL_CLASSIFIER} remains available on other platforms.`,
  'laya-not-ready': `Install or repair ${FAST_MODEL} before scoring.`,
  'laya-busy': `A ${FAST_MODEL} install is running. Wait for it to finish.`,
  'laya-start-failed': `The ${FAST_MODEL} worker could not load the model. Check available memory, then repair the installation.`,
  'laya-timeout': `${FAST_MODEL} did not answer in time and was restarted. Check machine load, then retry.`,
  'laya-unavailable': 'This server does not run the installation’s model workers. Score from the primary installation.',
  'laya-context-too-long': 'The input exceeds this model’s token budget. Shorten the premise, question or options; no truncated decision was returned.',
  'laya-install-python-failed': 'Setup requires a native Apple Silicon Python 3.11+ and macOS 14+. Install a compatible Python, then retry.',
  'laya-install-runtime-failed': 'Runtime setup failed. Check Python compatibility and internet access, then retry.',
  'laya-install-model-failed': 'The pinned model download failed. Check free disk space and internet access, then retry.',
  'laya-install-verify-failed': 'The installed runtime could not load the model. Repair the installation and check macOS/MLX compatibility.',
};
const errorLabel = code => Object.hasOwn(ERRORS, code) ? ERRORS[code] : `${FAST_MODEL} could not complete this request. Refresh status, then retry.`;

export default function LayaMlxPanel() {
  const [busy, setBusy] = useState(false);
  const [startupFailed, setStartupFailed] = useState(false);
  const [error, setError] = useState('');
  const [premise, setPremise] = useState('');
  const [instructions, setInstructions] = useState('Which option best describes this text?');
  const [optionsText, setOptionsText] = useState('');
  const [margin, setMargin] = useState('0.15');
  const [result, setResult] = useState(null);
  const { data: status, error: statusError, refetch, updateData: setStatus } = useSocketResource(readStatus, { events: STATUS_EVENTS });
  const supported = status?.supported && status.available !== false;
  const needsRepair = supported && (status.ready ? startupFailed && !status.resident : status.incomplete || !!status.installError);
  const needsSetup = !statusError && supported && (status.installing || !status.ready || needsRepair);
  const runtimeLabel = statusError || status?.available === false ? 'unavailable' : !status ? 'loading…'
    : !status.supported ? 'unsupported platform' : status.installing ? `installing (${status.stage || 'starting'})`
      : needsRepair ? 'needs repair' : status.ready ? 'installed' : 'not installed';
  const options = optionsText.split('\n').map(value => value.trim()).filter(Boolean);
  const valid = !isTextOverLimit(premise, PREMISE_LIMIT) && premise.trim() && instructions.trim() && options.length >= 2 && options.length <= 12
    && new Set(options).size === options.length && options.every(option => option.length <= 200)
    && margin !== '' && Number(margin) >= 0 && Number(margin) <= 1;
  const run = (action) => {
    setBusy(true);
    setError('');
    return action().catch((err) => {
      setError(typeof err?.code === 'string' && err.code.startsWith('laya-')
        ? errorLabel(err.code)
        : 'The request failed. Check the connection and retry.');
      if (err?.code === 'laya-start-failed') setStartupFailed(true);
    }).finally(() => setBusy(false));
  };
  const install = () => run(() => installLaya({ silent: true }).then(value => {
    if (!value.ok) setError(errorLabel(value.code));
    else {
      setStartupFailed(false);
      setStatus(previous => ({ ...previous, installing: true, installError: null }));
      // Installation can finish before its acceptance response arrives.
      refetch();
    }
  }));
  const score = () => run(() => {
    setResult(null);
    return scoreLaya({ premise, instructions, options, minMargin: Number(margin) }, { silent: true }).then(value => {
      if (!value.ok) {
        setError(errorLabel(value.code));
        if (value.code === 'laya-start-failed') setStartupFailed(true);
      } else {
        setStartupFailed(false);
        setResult(value);
      }
    });
  });
  const edit = setter => event => { setter(event.target.value); setResult(null); };

  return (
    <section className="space-y-4 min-w-0" aria-label={FAST_MODEL}>
      <div>
        <h3 className="font-semibold text-white">{FAST_MODEL}</h3>
        <p role="status" className="text-sm text-gray-300">Runtime: {runtimeLabel}.</p>
      </div>
      {(error || statusError || status?.installError) && <p role="alert" className="text-sm text-port-warning">{error || (statusError ? 'Could not refresh runtime status.' : errorLabel(status.installError))}</p>}
      {status && !status.supported && <p className="text-sm text-port-warning">{ERRORS['laya-unsupported']}</p>}
      <div className="flex flex-wrap items-center gap-3">
        {needsSetup && (
          <button type="button" onClick={install} disabled={busy || status.installing || status.scoring}
            className="min-h-11 px-3 py-2 rounded border border-port-border text-port-accent disabled:opacity-50">
            {status.installing ? 'Installing…' : needsRepair ? `Repair ${FAST_MODEL}` : `Install ${FAST_MODEL}`}
          </button>
        )}
        <button type="button" onClick={refetch} className="text-sm text-port-accent underline">Refresh status</button>
        <a href="https://github.com/mizorewww/laya-mlx" target="_blank" rel="noreferrer" className="text-sm text-port-accent underline">Project and benchmarks</a>
      </div>
      {needsSetup && <p className="text-xs text-gray-400">Setup downloads about 650 MB of weights. Requires macOS 14+ and native Python 3.11+.</p>}
      {status?.ready && supported && !statusError && !status.installing && <>
        <button type="button" disabled={busy} onClick={() => {
          setInstructions('Which topic best describes this request?');
          setPremise('A customer was charged twice for the same invoice.');
          setOptionsText('Billing\nSales');
          setResult(null);
        }} className="min-h-11 rounded border border-port-border px-3 text-sm text-port-accent">Use a sample</button>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="space-y-3 min-w-0">
          <div><label htmlFor="laya-question" className="block text-sm text-gray-300 mb-1">Question</label>
            <input id="laya-question" value={instructions} maxLength={1000} onChange={edit(setInstructions)} disabled={busy} className="w-full bg-port-bg border border-port-border rounded p-2" /></div>
          <div><label htmlFor="laya-premise" className="block text-sm text-gray-300 mb-1">Premise</label>
            <LimitedTextarea id="laya-premise" value={premise} limit={PREMISE_LIMIT} rows={5} onChange={edit(setPremise)} disabled={busy} className="w-full bg-port-bg border border-port-border rounded p-2" /></div>
          <div><label htmlFor="laya-options" className="block text-sm text-gray-300 mb-1">Options (2–12 unique answers, one per line)</label>
            <textarea id="laya-options" value={optionsText} rows={4} onChange={edit(setOptionsText)} disabled={busy} className="w-full bg-port-bg border border-port-border rounded p-2" /></div>
          <details>
            <summary className="min-h-11 cursor-pointer py-2 text-sm text-port-text-muted">Advanced scoring options</summary>
            <label htmlFor="laya-margin" className="block text-sm text-gray-300 mb-1">Minimum margin (0–1)</label>
            <input id="laya-margin" type="number" min="0" max="1" step="0.01" value={margin} onChange={edit(setMargin)} disabled={busy} className="w-28 bg-port-bg border border-port-border rounded p-2" />
          </details>
          <button type="button" onClick={score} disabled={busy || !valid || !supported || !status?.ready || status.installing || status.scoring || !!statusError}
            className="px-3 py-2 rounded bg-port-accent/20 text-port-accent disabled:opacity-50">{busy ? 'Working…' : 'Run'}</button>
        </div>
        <div className="space-y-3 min-w-0 rounded border border-port-border p-4" role="status">
          <h4 className="font-medium text-white">Result</h4>
          {!result ? <p className="text-sm text-gray-400">Enter a short premise and options, then run it. Inputs and results are not saved.</p> : <>
            <p className="text-sm break-words">{result.abstained ? 'Abstained — options are too close to separate.' : `Choice: ${result.choice}`}</p>
            <p className="text-xs text-gray-400">Margin: {result.margin.toFixed(4)} · entropy confidence: {formatPercent(result.entropyConfidence * 100)}</p>
            <p className="text-xs text-gray-400">Total time: {formatCount(result.elapsedMs)} ms, including Python startup and model loading.</p>
            <ul className="space-y-2 text-sm">{result.scores.map(row => <li key={row.option} className="flex justify-between gap-4"><span className="break-words min-w-0">{row.option}</span><span>{formatPercent(row.probability * 100)}</span></li>)}</ul>
          </>}
          <details className="text-xs text-port-text-muted">
            <summary className="min-h-11 cursor-pointer py-2">How to read these scores</summary>
            <p>{LOCAL_MODEL_HELP.fastModelCaveat}</p>
          </details>
        </div>
      </div>
      </>}
    </section>
  );
}
