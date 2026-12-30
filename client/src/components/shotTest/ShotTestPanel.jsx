// "Test this shot first" (#25125): one panel for the Film and Music Video editors. The editor passes its shots and
// a small `api` adapter; the server owns the plan, the price and the pass/fail/inconclusive verdict. Previewing
// queues nothing: a test renders only when **Run test** is pressed. A finished render proves nothing, so the
// result is filed from what the director watched.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatUsd } from '../../lib/formatters.js';
import LimitedTextarea from '../ui/LimitedTextarea.jsx';
import toast from '../ui/Toast';

const CONDITION_LIMIT = 400;

const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11';
const COVERAGE = [['clip', 'Watched the whole clip'], ['still', 'Looked at a still'], ['final-pose', 'Saw only the final pose']];
const RESULTS = [['unseen', 'Not visible'], ['met', 'Met'], ['violated', 'Not as described']];
const OUTCOME_TONE = { pass: 'text-port-success', fail: 'text-port-error', inconclusive: 'text-port-warning', refused: 'text-port-warning' };

function RecordForm({ test, takes, onRecord }) {
  const [coverage, setCoverage] = useState(test.route === 'clip' ? 'clip' : 'still');
  const [media, setMedia] = useState('');
  const [refused, setRefused] = useState(false);
  const [results, setResults] = useState({});
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const ok = await onRecord(test.id, {
      coverage, refused, ...(media ? { media } : {}),
      observations: refused ? [] : test.spec.requirements.map((req) => ({ requirementId: req.id, result: results[req.id] || 'unseen' })),
    });
    if (!ok) setBusy(false);
  };
  return (
    <div className="space-y-1.5 border-t border-port-border/60 pt-1.5">
      <label className="flex items-center gap-1.5 text-[11px]">
        <input type="checkbox" checked={refused} onChange={(event) => setRefused(event.target.checked)} />
        The provider refused this render
      </label>
      {!refused && (
        <>
          <ul className="space-y-1">
            {test.spec.requirements.map((req) => (
              <li key={req.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="min-w-0 flex-1">{req.text}</span>
                <select aria-label={`Result for ${req.text}`} className={FIELD} value={results[req.id] || 'unseen'}
                  onChange={(event) => setResults((previous) => ({ ...previous, [req.id]: event.target.value }))}>
                  {RESULTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <label className="flex items-center gap-1">What you saw
              <select className={FIELD} value={coverage} onChange={(event) => setCoverage(event.target.value)}>
                {COVERAGE.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1">Take watched
              <select className={FIELD} value={media} onChange={(event) => setMedia(event.target.value)}>
                <option value="">Choose a take…</option>
                {takes.map((take) => <option key={take.value} value={take.value}>{take.label}</option>)}
              </select>
            </label>
          </div>
        </>
      )}
      <button type="button" className="port-btn port-btn-secondary" disabled={busy || (!refused && !media)} onClick={submit}>Record result</button>
    </div>
  );
}

/**
 * `shots` is `[{ id, label, takes: [{ value, label }] }]`. `api` is `{ list, suggest, preview, submit, record }`, each
 * already bound to the work or project and taking the request body (`record(testId, body)`); `shotField` names the
 * shot id in a request body ('shotId' or 'sceneId'). `base` is the editor's own fields for the request (a draft
 * revision, a renderer); `blocked` names why testing is unavailable; `controls` is the editor's renderer pickers.
 * `acceptUnpriced` marks a request an unpriced render needs (Film).
 */
export default function ShotTestPanel({ shots, api, shotField, base, blocked = null, controls = null, onOpen = null, acceptUnpriced = false, batchField, batchIds }) {
  const [state, setState] = useState({ status: 'loading', tests: [] });
  const [shotId, setShotId] = useState('');
  const [condition, setCondition] = useState('');
  const [why, setWhy] = useState(null);
  const [planned, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [accepted, setAccepted] = useState(false);
  const [alternatives, setAlternatives] = useState([]);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => api.list().then((data) => setState({ status: 'ready', tests: data.tests }))
    .catch((err) => setState({ status: 'error', tests: [], error: err.message || 'Could not read the shot tests' })), [api]);
  // Read once, when the director first opens the panel; mutations below apply their own responses.
  useEffect(() => { if (open && !blocked) load(); }, [open, blocked, load]);

  const body = useMemo(() => (shotId && condition.trim() && condition.trim().length <= CONDITION_LIMIT ? {
    ...base, [shotField]: shotId, condition: condition.trim(), ...(batchIds?.length ? { [batchField]: batchIds } : {}),
  } : null), [base, shotField, shotId, condition, batchField, batchIds]);
  // A plan belongs to the request that made it; once the editor's fields change, it no longer says what would run.
  const request = JSON.stringify(body);
  const preview = planned?.request === request ? planned.plan : null;
  const edit = (setter) => (value) => { setter(value); setPreview(null); setAccepted(false); setError(null); };

  const run = async (work) => {
    setBusy(true);
    setError(null);
    try { return await work(); } catch (err) { setError(err.message || 'That did not work'); return null; } finally { setBusy(false); }
  };
  const suggest = () => run(async () => {
    const { suggestion } = await api.suggest(base);
    if (!suggestion) { setError('No shot stands out as risky. Choose one yourself and say what must be visible.'); return; }
    setShotId(suggestion.shotId);
    setCondition(suggestion.condition);
    setWhy(suggestion.reasons);
    setAlternatives(suggestion.alternatives || []);
    setPreview(null);
  });
  const doPreview = () => run(async () => setPreview({ plan: await api.preview(body), request }));
  const doRun = () => run(async () => {
    const test = await api.submit({ ...body, ...(acceptUnpriced && preview?.unpriced ? { acceptUnpriced: true } : {}), ...(preview?.reusable ? { rerun: true } : {}) });
    setState((previous) => ({ ...previous, tests: [...previous.tests.map((item) => (item.shotId === test.shotId && item.status === 'queued' ? { ...item, status: 'superseded' } : item)), { ...test, current: true }] }));
    setPreview(null);
    toast.success('Test queued');
  });
  const record = async (testId, input) => {
    const result = await run(() => api.record(testId, input));
    if (!result) return false;
    setState((previous) => ({ ...previous, tests: previous.tests.map((item) => (item.id === testId ? { ...result, current: true } : item)) }));
    return true;
  };

  const takesOf = (id) => shots.find((shot) => shot.id === id)?.takes || [];
  const priceKnown = preview && preview.estimateUsd !== null && preview.estimateUsd !== undefined;
  const needsTick = acceptUnpriced && preview?.unpriced > 0;
  const canRun = Boolean(preview && !busy && !preview.blockers.length && (!needsTick || accepted));
  return (
    <div className="shrink-0 border-b border-port-border/60 px-2 py-1" data-testid="shot-test-panel">
      <button type="button" className="port-studio-btn" aria-expanded={open} onClick={() => {
        if (!open) onOpen?.();
        setOpen(!open);
      }}>Test this shot first</button>
      {open && <div className="mt-1.5 space-y-2 text-xs">
        <p className="text-port-text-muted">Before a batch, render the riskiest beat once and say what must be visible. Nothing renders until you press Run test.</p>
        {blocked && <p role="status" className="text-port-warning">{blocked}</p>}
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className="port-btn port-btn-tint" disabled={busy || Boolean(blocked) || !shots.length} onClick={suggest}>Suggest a shot</button>
          <label className="flex items-center gap-1">Shot
            <select className={FIELD} value={shotId} onChange={(event) => { edit(setShotId)(event.target.value); setWhy(null); }} disabled={Boolean(blocked)}>
              <option value="">Choose a shot…</option>
              {shots.map((shot) => <option key={shot.id} value={shot.id}>{shot.label}</option>)}
            </select>
          </label>
          {controls}
        </div>
        {why && <p className="text-port-text-muted">Suggested for: {why.join(', ')}.{alternatives.length ? ` Also risky: ${alternatives.map((item) => item.shotId).join(', ')}.` : ''} Choose another shot or skip the test.</p>}
        <label className="block">What must be visible or audible
          <LimitedTextarea className={`${FIELD} mt-0.5 block w-full`} rows={2} limit={CONDITION_LIMIT} value={condition} disabled={Boolean(blocked)}
            onChange={(event) => edit(setCondition)(event.target.value)} />
        </label>
        <div>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy || Boolean(blocked) || !body} onClick={doPreview}>Preview plan</button>
        </div>
        {error && <p role="alert" className="text-port-error">{error}</p>}
        {preview && (
          <div className="space-y-1 rounded border border-port-border/60 p-2">
            <p><strong>{preview.route === 'clip' ? 'A clip' : 'A still'}</strong> · {preview.seconds} s · {priceKnown ? formatUsd(preview.estimateUsd) : 'price unknown'}
              {preview.evidenceFor === 'rehearsal' ? ' · rehearsal on a different model: not evidence for the production model' : ''}</p>
            <p className="text-port-text-muted">{preview.routeWhy}</p>
            <ul className="list-disc pl-4">{preview.spec.requirements.map((req) => <li key={req.id}>{req.text}</li>)}</ul>
            {preview.dependents.length > 0 && <p className="text-port-text-muted">Shots that follow: {preview.dependents.join(', ')}</p>}
            <p className="text-port-text-muted">{preview.fallback}</p>
            {preview.blockers.map((text) => <p key={text} role="alert" className="text-port-warning">{text}</p>)}
            {preview.reusable && <p className="text-port-success">A current result exists ({preview.reusable.outcome || (preview.reusable.accepted ? 'accepted by a director' : 'passed review')}). Running again replaces it.</p>}
            {needsTick && (
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
                Run it although its price is unknown</label>
            )}
            <button type="button" className="port-btn port-btn-primary" disabled={!canRun} onClick={doRun}>Run test</button>
          </div>
        )}
        {state.status === 'error' && <p role="alert" className="text-port-error">{state.error}</p>}
        {state.tests.length > 0 && (
          <ul className="space-y-2" aria-label="Shot tests">
            {state.tests.filter((test) => test.status !== 'superseded').map((test) => (
              <li key={test.id} className="space-y-1 rounded border border-port-border/60 p-2">
                <p><strong>{test.shotId}</strong> · {test.spec.condition}</p>
                {test.status === 'queued' ? <p className="text-port-text-muted">Rendering or ready to watch. Record what you saw below.</p> : (
                  <>
                    <p className={OUTCOME_TONE[test.outcome]}>{test.outcome}{test.current === false ? ' · out of date: its camera, references, prompt, model or length changed' : ''}</p>
                    <p className="text-port-text-muted">{test.remedy}</p>
                  </>
                )}
                {test.pilot && <p className="text-port-text-muted">Pilot review on file for this shot.</p>}
                {test.status === 'queued' && <RecordForm test={test} takes={takesOf(test.shotId)} onRecord={record} />}
              </li>
            ))}
          </ul>
        )}
      </div>}
    </div>
  );
}
