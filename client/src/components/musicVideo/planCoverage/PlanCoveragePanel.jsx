import { useId, useState } from 'react';
import useMounted from '../../../hooks/useMounted.js';
import { Download, Lock, Unlock } from '../../icons';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import { checkCoveragePlan, previewCoveragePlan } from '../../../services/apiPlanCoverage.js';
import {
  coveragePlanCsv, coveragePlanDocument, coveragePlanLocks, moveCoverageCut, setCoverageException, setCoverageLock, setCoverageTake,
} from '../../../../../server/lib/video/coveragePlanCheck.js';
import { coveragePlanApplyRefusal } from '../../../../../server/lib/video/coveragePlanApply.js';
import PlanCoverageEvidence from './PlanCoverageEvidence.jsx';

const MARK_KINDS = [['glance', 'Glance'], ['reaction', 'Held reaction'], ['action', 'Action']];
const SPEECH_FRAMINGS = [['close', 'Close'], ['medium-close', 'Medium close'], ['medium', 'Medium'], ['extreme-close', 'Extreme close']];
const fieldClass = 'min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 text-sm pointer-fine:sm:min-h-0';
const smallButton = 'port-btn port-btn-secondary min-h-[44px] px-2 py-1 text-xs pointer-fine:sm:min-h-0';
const round = (n) => Math.round(n * 1000) / 1000;

function SegmentRow({ segment, issues, takes, current, busy, onJump, onEdit }) {
  const cut = segment.index > 0 && !segment.locked;
  const id = useId();
  return (
    <li className={`space-y-1 rounded border p-2 text-xs ${current ? 'border-port-accent' : 'border-port-border'}`} aria-current={current ? 'true' : undefined}>
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="font-mono text-port-accent underline-offset-2 hover:underline" onClick={() => onJump(segment.startSec)}
          aria-label={`Jump to ${segment.startTc}`}>{segment.startTc}–{segment.endTc}</button>
        <span className="text-port-text-muted">{segment.frames} fr</span>
        <span className={segment.coverage === 'missing' ? 'text-port-warning' : ''}>{segment.coverage === 'missing' ? 'Missing coverage' : segment.takeId}</span>
        {segment.sourceInTc && <span className="font-mono text-port-text-muted">src {segment.sourceInTc}–{segment.sourceOutTc}</span>}
        <span className="text-port-text-muted">{[segment.cameraId, segment.framing, segment.move, segment.endPose].filter(Boolean).join(' · ')}</span>
        {segment.cue && <span className="rounded border border-port-border px-1">{segment.cue.kind} · {segment.cue.source}</span>}
      </div>
      <p>{segment.reason}</p>
      {issues.map((issue) => (
        <p key={`${issue.code}-${issue.message}`} className={issue.kind === 'error' ? 'text-port-error' : issue.kind === 'exception' ? 'text-port-text-muted' : 'text-port-warning'}>
          {issue.kind === 'exception' ? `Intended (${issue.note}): ` : ''}{issue.message}
          {issue.kind === 'warning' && (
            <button type="button" className="ml-1 underline" disabled={busy}
              onClick={() => onEdit((plan) => setCoverageException(plan, segment.index, [...(segment.exception?.codes || []), issue.code], 'Intended by the director'))}>Mark intended</button>
          )}
        </p>
      ))}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className={smallButton} disabled={busy} aria-pressed={Boolean(segment.locked)}
          onClick={() => onEdit((plan) => setCoverageLock(plan, segment.index, !segment.locked))}>
          {segment.locked ? <Lock size={13} aria-hidden="true" /> : <Unlock size={13} aria-hidden="true" />} {segment.locked ? 'Locked' : 'Lock'}
        </button>
        {cut && <>
          <button type="button" className={smallButton} disabled={busy} onClick={() => onEdit((plan, input) => moveCoverageCut(plan, input, segment.index, -1))} aria-label={`Move the cut at ${segment.startTc} one frame earlier`}>−1 fr</button>
          <button type="button" className={smallButton} disabled={busy} onClick={() => onEdit((plan, input) => moveCoverageCut(plan, input, segment.index, 1))} aria-label={`Move the cut at ${segment.startTc} one frame later`}>+1 fr</button>
        </>}
        {!segment.locked && (
          <>
            <label htmlFor={id} className="sr-only">Take for {segment.startTc}</label>
            <select id={id} className={fieldClass} disabled={busy} value={segment.takeId || ''}
              onChange={(e) => onEdit((plan, input) => setCoverageTake(plan, input, segment.index, e.target.value || null))}>
              <option value="">Missing coverage (new angle)</option>
              {takes.map((take) => <option key={take.id} value={take.id}>{take.label || take.id}{(segment.available || []).includes(take.id) ? '' : ' (does not cover)'}</option>)}
            </select>
          </>
        )}
      </div>
    </li>
  );
}

/**
 * Plan coverage (#25122): a frame-accurate cut suggestion for a selected range, shared by Film and Music Video.
 * `buildInput({ window, marks, preferences, locks, transcript })` turns the editor's state into the API input.
 * Every adjustment stays in this panel until the director applies it: `prepareApply(plan)` lists the editor's
 * own edits (`{ edits, skipped, run }`) after a fresh check, and only the confirm button runs them.
 * `media` (`{ id, label, filename, syncSec }`) are the takes a contact sheet or, with `transcribe`, local Whisper can read.
 */
export default function PlanCoveragePanel({ buildInput, ranges, position = null, onJump, disabled = false, prepareApply = null, media = [], transcribe = false }) {
  const [range, setRange] = useState(() => ({ startSec: ranges[0]?.startSec ?? 0, endSec: ranges[0]?.endSec ?? 0 }));
  const [prefs, setPrefs] = useState({ singleShot: false, speechFraming: 'close', maxShotSec: '', maxLargeMoves: 2 });
  const [marks, setMarks] = useState([]);
  const [mark, setMark] = useState({ kind: 'glance', at: '', holdSec: 2, text: '' });
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [transcript, setTranscript] = useState([]);
  const [applying, setApplying] = useState(null);
  const [notice, setNotice] = useState(null);
  const active = useMounted();
  const ids = useId();
  const preferences = {
    singleShot: prefs.singleShot, speechFraming: prefs.speechFraming, maxLargeMoves: Number(prefs.maxLargeMoves) || 0,
    ...(Number(prefs.maxShotSec) > 0 ? { maxShotSec: Number(prefs.maxShotSec) } : {}),
  };
  const currentInput = (locks = []) => buildInput({ window: range, marks, preferences, locks, transcript });
  const validRange = range.endSec > range.startSec;

  const plan = async (locks = []) => {
    setBusy(true);
    setError(null);
    const input = currentInput(locks);
    const next = await previewCoveragePlan(input, { silent: true }).catch((err) => { setError(err.message); return null; });
    if (!active.current) return;
    setBusy(false);
    if (next) { setResult({ input, plan: next.plan, check: next.check }); setApplying(null); setNotice(null); }
  };
  // Checks run against the editor's state now, so an edit made since planning reads as stale.
  const recheck = async (nextPlan) => {
    setResult((prev) => ({ ...prev, plan: nextPlan }));
    const check = await checkCoveragePlan(currentInput(), nextPlan, { silent: true }).catch((err) => { setError(err.message); return null; });
    if (!active.current || !check) return null;
    setResult((prev) => (prev?.plan === nextPlan ? { ...prev, check } : prev));
    return check;
  };
  const edit = (fn) => { if (result) { setApplying(null); void recheck(fn(result.plan, result.input)); } };
  // Apply reads the editor as it is now: a plan made before any change, or one with a problem, is refused.
  const reviewApply = async () => {
    setError(null);
    const check = await recheck(result.plan);
    if (!check) return;
    const refusal = coveragePlanApplyRefusal(check);
    if (refusal) { setError(refusal); return; }
    setApplying(prepareApply(result.plan));
  };
  const confirmApply = async () => {
    setBusy(true);
    // `run` may refuse synchronously (the script changed) or reject (a board edit failed); both land in the error line.
    const done = await Promise.resolve().then(() => applying.run()).then(() => true, (err) => { if (active.current) setError(err.message); return false; });
    if (!active.current) return;
    setBusy(false);
    setApplying(null);
    if (!done) return;
    setResult(null);
    setNotice(`Applied ${applying.edits.length} edit${applying.edits.length === 1 ? '' : 's'}. Plan coverage again to keep refining.`);
  };
  const exportPlan = async (format) => {
    setError(null);
    const check = await recheck(result.plan);
    if (!check) return;
    if (check.errors.some((item) => item.code === 'STALE_REVISION')) {
      setError('The project changed since this plan was made. Recalculate before exporting.');
      return;
    }
    const name = `coverage-plan-${round(range.startSec)}-${round(range.endSec)}s`;
    if (format === 'csv') downloadBlob(coveragePlanCsv(result.plan, check), `${name}.csv`, 'text/csv');
    else downloadBlob(JSON.stringify(coveragePlanDocument(result.plan, check), null, 2), `${name}.json`, 'application/json');
  };
  const addMark = () => {
    const at = mark.at === '' ? position : Number(mark.at);
    if (!Number.isFinite(at)) return;
    const text = mark.text.trim();
    setMarks((prev) => [...prev, {
      kind: mark.kind, startSec: round(at), ...(mark.kind === 'reaction' ? { endSec: round(at + (Number(mark.holdSec) || 1)) } : {}), ...(text ? { text } : {}),
    }].sort((a, b) => a.startSec - b.startSec));
  };

  const check = result?.check;
  const issuesFor = (index) => [
    ...(check?.errors || []).filter((item) => item.segmentIndex === index).map((item) => ({ ...item, kind: 'error' })),
    ...(check?.warnings || []).filter((item) => item.segmentIndex === index).map((item) => ({ ...item, kind: 'warning' })),
    ...(check?.exceptions || []).filter((item) => item.segmentIndex === index).map((item) => ({ ...item, kind: 'exception' })),
  ];
  const planErrors = (check?.errors || []).filter((item) => item.segmentIndex == null);

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-port-text-muted">Suggests where the camera changes and why, frame by frame. Nothing is saved or generated until you apply a plan, which uses the editor's own split, cut and take actions.</p>
      <fieldset disabled={disabled || busy} className="space-y-2">
        <legend className="text-xs font-semibold">Range</legend>
        <div className="flex flex-wrap items-end gap-2">
          {ranges.map((preset) => (
            <button key={preset.label} type="button" className={smallButton} onClick={() => setRange({ startSec: preset.startSec, endSec: preset.endSec })}>{preset.label}</button>
          ))}
          {[['startSec', 'Start (s)'], ['endSec', 'End (s)']].map(([key, label]) => (
            <label key={key} htmlFor={`${ids}-${key}`} className="flex flex-col text-xs">{label}
              <input id={`${ids}-${key}`} type="number" min="0" step="0.01" className={`${fieldClass} w-24`} value={range[key]}
                onChange={(e) => setRange((prev) => ({ ...prev, [key]: Number(e.target.value) }))} />
            </label>
          ))}
          {position != null && (
            <>
              <button type="button" className={smallButton} onClick={() => setRange((prev) => ({ ...prev, startSec: round(position) }))}>Start at playhead</button>
              <button type="button" className={smallButton} onClick={() => setRange((prev) => ({ ...prev, endSec: round(position) }))}>End at playhead</button>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <label htmlFor={`${ids}-single`} className="flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
            <input id={`${ids}-single`} type="checkbox" checked={prefs.singleShot} onChange={(e) => setPrefs((prev) => ({ ...prev, singleShot: e.target.checked }))} /> One continuous shot
          </label>
          <label htmlFor={`${ids}-framing`} className="flex flex-col">Framing on speech
            <select id={`${ids}-framing`} className={fieldClass} value={prefs.speechFraming} onChange={(e) => setPrefs((prev) => ({ ...prev, speechFraming: e.target.value }))}>
              {SPEECH_FRAMINGS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label htmlFor={`${ids}-max`} className="flex flex-col">Longest shot (s)
            <input id={`${ids}-max`} type="number" min="0.5" step="0.5" placeholder="none" className={`${fieldClass} w-20`} value={prefs.maxShotSec}
              onChange={(e) => setPrefs((prev) => ({ ...prev, maxShotSec: e.target.value }))} />
          </label>
          <label htmlFor={`${ids}-moves`} className="flex flex-col">Moving shots in a row
            <input id={`${ids}-moves`} type="number" min="0" step="1" className={`${fieldClass} w-16`} value={prefs.maxLargeMoves}
              onChange={(e) => setPrefs((prev) => ({ ...prev, maxLargeMoves: e.target.value }))} />
          </label>
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <label htmlFor={`${ids}-mark`} className="flex flex-col">Mark observed
            <select id={`${ids}-mark`} className={fieldClass} value={mark.kind} onChange={(e) => setMark((prev) => ({ ...prev, kind: e.target.value }))}>
              {MARK_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label htmlFor={`${ids}-at`} className="flex flex-col">At (s)
            <input id={`${ids}-at`} type="number" min="0" step="0.01" placeholder={position != null ? 'playhead' : ''} className={`${fieldClass} w-20`} value={mark.at}
              onChange={(e) => setMark((prev) => ({ ...prev, at: e.target.value }))} />
          </label>
          {mark.kind === 'reaction' && (
            <label htmlFor={`${ids}-hold`} className="flex flex-col">Hold (s)
              <input id={`${ids}-hold`} type="number" min="0.1" step="0.1" className={`${fieldClass} w-16`} value={mark.holdSec}
                onChange={(e) => setMark((prev) => ({ ...prev, holdSec: e.target.value }))} />
            </label>
          )}
          <label htmlFor={`${ids}-note`} className="flex flex-col">Note
            <input id={`${ids}-note`} type="text" maxLength={200} className={`${fieldClass} w-32`} value={mark.text}
              onChange={(e) => setMark((prev) => ({ ...prev, text: e.target.value }))} />
          </label>
          <button type="button" className={smallButton} disabled={mark.at === '' && position == null} onClick={addMark}>Add mark</button>
        </div>
        {marks.length > 0 && (
          <ul aria-label="Observed marks" className="flex flex-wrap gap-1 text-xs">
            {marks.map((item, i) => (
              <li key={`${item.kind}-${item.startSec}-${i}`} className="flex items-center gap-1 rounded border border-port-border px-1">
                {item.kind} {item.startSec}s{item.endSec ? `–${item.endSec}s` : ''}{item.text ? ` · ${item.text}` : ''}
                <button type="button" className="min-h-[44px] px-1 pointer-fine:sm:min-h-0" aria-label={`Remove the ${item.kind} mark at ${item.startSec}s`}
                  onClick={() => setMarks((prev) => prev.filter((_, j) => j !== i))}>×</button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="port-btn port-btn-primary" disabled={!validRange} onClick={() => plan()}>Plan coverage</button>
          {result && <button type="button" className="port-btn port-btn-secondary" disabled={!validRange} onClick={() => plan(coveragePlanLocks(result.plan))}>Recalculate (keep locks)</button>}
        </div>
      </fieldset>
      {media.length > 0 && (
        <PlanCoverageEvidence media={media} range={range} transcribe={transcribe} disabled={disabled || busy}
          onMarkAt={(at) => setMark((prev) => ({ ...prev, at: String(at) }))}
          onTranscript={(takeId, words) => setTranscript((prev) => [...prev.filter((word) => word.takeId !== takeId), ...words.map((word) => ({ ...word, takeId }))])} />
      )}
      {busy && <p role="status" className="text-xs">{applying ? 'Applying…' : 'Planning coverage…'}</p>}
      {notice && <p role="status" className="text-xs text-port-success">{notice}</p>}
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      {result && check && (
        <section aria-label="Coverage plan" className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span>{result.plan.segments.length} shots · {check.totalFrames}/{check.expectedFrames} frames at {result.plan.fps} fps</span>
            <span className={check.ok ? 'text-port-success' : 'text-port-error'}>{check.ok ? 'Plays as planned' : `${check.errors.length} problem${check.errors.length === 1 ? '' : 's'}`}</span>
            <button type="button" className={smallButton} disabled={busy} onClick={() => exportPlan('csv')}><Download size={13} aria-hidden="true" /> CSV</button>
            <button type="button" className={smallButton} disabled={busy} onClick={() => exportPlan('json')}><Download size={13} aria-hidden="true" /> JSON</button>
            {prepareApply && <button type="button" className={smallButton} disabled={busy || disabled} onClick={reviewApply}>Apply to timeline…</button>}
          </div>
          {applying && (
            <div role="group" aria-label="Apply plan" className="space-y-1 rounded border border-port-accent p-2 text-xs">
              <p className="font-semibold">{applying.edits.length ? 'These edits use the editor\'s own actions and can be undone:' : 'The timeline already matches this plan.'}</p>
              {applying.edits.length > 0 && <ol className="list-decimal pl-4">{applying.edits.map((item) => <li key={item}>{item}</li>)}</ol>}
              {applying.skipped.length > 0 && <ul className="list-disc pl-4 text-port-warning">{applying.skipped.map((item) => <li key={item}>{item}</li>)}</ul>}
              <div className="flex gap-2">
                {applying.edits.length > 0 && <button type="button" className={smallButton} disabled={busy || disabled} onClick={confirmApply}>Apply {applying.edits.length} edit{applying.edits.length === 1 ? '' : 's'}</button>}
                <button type="button" className={smallButton} onClick={() => setApplying(null)}>Cancel</button>
              </div>
            </div>
          )}
          {result.plan.leftOut?.length > 0 && (
            <div className="text-xs text-port-warning">
              <p className="font-semibold">Takes left out</p>
              <ul className="list-disc pl-4">{result.plan.leftOut.map((item) => <li key={item.id}>{item.label || item.id}: {item.reason}</li>)}</ul>
            </div>
          )}
          {planErrors.map((item) => <p key={item.code + item.message} role="alert" className="text-xs text-port-error">{item.message}</p>)}
          <ol className="space-y-2">
            {result.plan.segments.map((segment) => (
              <SegmentRow key={`${segment.index}-${segment.startFrame}`} segment={segment} issues={issuesFor(segment.index)} takes={result.input.takes || []} busy={busy || disabled}
                current={position != null && position >= segment.startSec && position < segment.endSec} onJump={onJump} onEdit={edit} />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
