// One required event of an export review: where it plays, its evidence by kind, and the reviewer's verdict and timing forms.
import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';

const KIND_LABEL = { action: 'Action', cue: 'Cue', hold: 'Hold', join: 'Join', silence: 'Quiet', motion: 'Motion' };
const EVIDENCE_LABEL = { measurement: 'Measured', visual: 'Seen', listening: 'Heard' };
// What a reviewer must do to mark the item observed (server: OBSERVED_NEEDS).
const NEEDS = { action: 'visual', hold: 'visual', join: 'visual', motion: 'visual', cue: 'listening', silence: 'listening' };
const PLACEMENT = {
  mapped: 'Plays once', partial: 'Partly trimmed', repeated: 'Plays more than once', ambiguous: 'Take loops or reverses',
  manual: 'Timed by hand', edit: 'From the edit', 'trimmed-out': 'Trimmed out of the export', 'not-in-edit': 'Take not in the export',
  unmapped: 'No edit map recorded', measured: 'Found by the motion scan',
};
const UNPLACED = new Set(['trimmed-out', 'not-in-edit', 'unmapped']);
// A motion candidate is not an expected event: watching it either clears it or asks for a fix.
const VERDICT_LABEL = { observed: 'Observed', missing: 'Missing', unverified: 'Unverified' };
const MOTION_VERDICT_LABEL = { observed: 'Looks right', missing: 'Needs a fix', unverified: 'Unverified' };
const ROLE_LABEL = { before: 'Before', during: 'During', after: 'After' };
const sec = (value, digits = 2) => `${Number(value).toFixed(digits)} s`;
const round = (value) => Math.round(value * 1000) / 1000;

export default function ExportReviewItem({ item, durationSec, writable, playheadSec, onPlay, onSeek, onListen, onFrames, onVerdict, onTiming, compact = false, filmSource = false }) {
  const formId = useId();
  const range = item.verdict ?? item.mapping.ranges[0] ?? null;
  const seekRanges = item.verdict ? [item.verdict, ...item.mapping.ranges.filter(span => span.startSec !== item.verdict.startSec || span.endSec !== item.verdict.endSec)] : item.mapping.ranges;
  const playWindow = item.window ?? item.verdict;
  const [form, setForm] = useState(() => ({
    verdict: 'observed', evidenceKind: NEEDS[item.kind], observation: '', deliberate: false,
    startSec: range?.startSec ?? 0, endSec: range?.endSec ?? Math.min(durationSec, 1),
  }));
  const [saving, setSaving] = useState(false);
  // The export's own audio over this item, cut on request: `{ status, clips }` or `{ error }`.
  const [sample, setSample] = useState(null);
  // Stills around a motion candidate, cut on request: `{ status, frames }` or `{ error }`.
  const [stills, setStills] = useState(null);
  const verdictLabel = item.kind === 'motion' ? MOTION_VERDICT_LABEL : VERDICT_LABEL;
  // A single frame lasts about 0.04 s, so motion times keep their milliseconds.
  const digits = item.kind === 'motion' ? 3 : 2;
  const unplaced = UNPLACED.has(item.mapping.status);
  const set = (patch) => setForm((previous) => ({ ...previous, ...patch }));
  const number = (key) => (event) => set({ [key]: Number(event.target.value) });
  const submit = async (event, action) => {
    event.preventDefault();
    setSaving(true);
    try { await action(); } finally { setSaving(false); }
  };
  const verdictTone = item.verdict?.value === 'observed' ? 'text-port-success' : item.verdict?.value === 'missing' ? 'text-port-error' : 'text-port-text-muted';

  const reviewControls = <>
    {item.evidence.length > 0 && (
      <ul className="space-y-0.5">
        {item.evidence.map((evidence, n) => (
          <li key={`${evidence.kind}-${evidence.at}-${n}`}>
            <span className="font-medium">{EVIDENCE_LABEL[evidence.kind]}</span>
            {evidence.startSec != null && <span className="text-port-text-muted"> {sec(evidence.startSec, digits)}–{sec(evidence.endSec, digits)}</span>}: {evidence.note}
          </li>
        ))}
      </ul>
    )}
    {writable && unplaced && (
      <form className="flex flex-wrap items-end gap-1" aria-label={`Set timing for ${item.label}`}
        onSubmit={(event) => submit(event, () => onTiming(item.id, { startSec: round(form.startSec), endSec: round(form.endSec) }))}>
        <p className="w-full text-port-text-muted">Not placed in the export. Find it, then set its timing before judging it.</p>
        <TimeFields formId={`${formId}-timing`} form={form} number={number} durationSec={durationSec} playheadSec={playheadSec} set={set} />
        <button type="submit" className="port-btn port-btn-secondary" disabled={saving}>Set timing</button>
      </form>
    )}
    {writable && (
      <form className="flex flex-wrap items-end gap-1" aria-label={`Verdict for ${item.label}`}
        onSubmit={(event) => submit(event, () => onVerdict(item.id, { ...form, startSec: round(form.startSec), endSec: round(form.endSec), observation: form.observation.trim(), ...(item.kind === 'join' ? { deliberate: form.deliberate } : {}) }))}>
        <label htmlFor={`${formId}-verdict`} className="sr-only">Verdict</label>
        <select id={`${formId}-verdict`} value={form.verdict} onChange={(event) => set({ verdict: event.target.value })} className="rounded border border-port-border bg-port-bg p-1">
          {Object.entries(verdictLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <label htmlFor={`${formId}-kind`} className="sr-only">Evidence</label>
        <select id={`${formId}-kind`} value={form.evidenceKind} onChange={(event) => set({ evidenceKind: event.target.value })} className="rounded border border-port-border bg-port-bg p-1">
          <option value="visual">Seen</option>
          <option value="listening">Heard</option>
        </select>
        <TimeFields formId={`${formId}-verdict-range`} form={form} number={number} durationSec={durationSec} playheadSec={playheadSec} set={set} />
        <label htmlFor={`${formId}-note`} className="sr-only">Observation</label>
        <input id={`${formId}-note`} value={form.observation} maxLength={2000} placeholder="What you saw or heard"
          onChange={(event) => set({ observation: event.target.value })} className="min-w-0 flex-1 rounded border border-port-border bg-port-bg p-1" />
        {item.kind === 'join' && (
          <label className="flex items-center gap-1"><input type="checkbox" checked={form.deliberate} onChange={(event) => set({ deliberate: event.target.checked })} /> Deliberate repeat</label>
        )}
        <button type="submit" className="port-btn port-btn-secondary" disabled={saving || !form.observation.trim()}>Record</button>
      </form>
    )}
  </>;

  return (
    <li className="space-y-2 border-b border-port-border/60 pb-3 text-xs" data-item-id={item.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 break-words">
          <p className="font-semibold">{KIND_LABEL[item.kind]}{item.shotId ? ` · ${item.shotId}` : ''}: {item.label}</p>
          <p className="text-port-text-muted">
            {PLACEMENT[item.mapping.status] ?? item.mapping.status}
            {item.mapping.ranges.map((r) => ` · ${sec(r.startSec, digits)}–${sec(r.endSec, digits)}`).join('')}
            {item.window?.cutBeforeSec != null && ` · cuts at ${sec(item.window.cutBeforeSec)} and ${sec(item.window.cutAfterSec)}`}
          </p>
        </div>
        <span className={verdictTone}>{item.verdict ? `${item.kind === 'motion' ? verdictLabel[item.verdict.value] : item.verdict.value}${item.verdict.deliberate ? ' (deliberate)' : ''}` : 'Not checked'}</span>
      </div>
      {compact && item.verdict?.observation && <p className="break-words text-port-text-muted">{item.verdict.observation}</p>}
      <div className="flex flex-wrap gap-1">
        {seekRanges.map((span, index) => onSeek && <button key={`${span.startSec}:${span.endSec}:${index}`} type="button" className="port-btn port-btn-secondary text-xs" onClick={() => onSeek(span.startSec)}
          aria-label={`Seek to ${sec(span.startSec, digits)} for ${item.label}`}>{sec(span.startSec, digits)}</button>)}
        {playWindow && <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => onPlay(playWindow)}>Loop window</button>}
        {item.window && (item.kind === 'cue' || item.kind === 'silence') && onListen && (
          <button type="button" className="port-btn port-btn-secondary" onClick={() => onListen(item.id).then(setSample, (failure) => setSample({ error: failure.message }))}>Listening sample</button>
        )}
        {item.motion && onFrames && (
          <button type="button" className="port-btn port-btn-secondary" onClick={() => onFrames(item.id).then(setStills, (failure) => setStills({ error: failure.message }))}>Show frames</button>
        )}
        {item.links?.shot && <Link className="text-port-accent" to={item.links.shot}>Shot</Link>}
        {item.links?.take && <Link className="text-port-accent" to={item.links.take}>Take</Link>}
        {item.links?.edit && <Link className="text-port-accent" to={item.links.edit}>{filmSource && item.links.edit.startsWith('/media/timeline/') ? 'Separate timeline' : 'Edit'}</Link>}
      </div>
      {sample?.clips?.[0] && <audio controls src={sample.clips[0].url} aria-label={`Exported audio ${sec(sample.clips[0].startSec)}–${sec(sample.clips[0].endSec)}`} className="w-full" />}
      {sample && !sample.clips?.[0] && (
        <p role="alert" className="text-port-warning">{sample.error || (sample.status === 'absent' ? 'The export has no audio stream.' : 'A listening sample is unavailable for this export.')}</p>
      )}
      {item.motion?.recurs && <p className="break-words text-port-text-muted">At {item.motion.recurs.times.map((at) => sec(at, digits)).join(', ')}{item.motion.recurs.count > item.motion.recurs.times.length && ` and ${item.motion.recurs.count - item.motion.recurs.times.length} more`}</p>}
      {stills?.frames?.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label={`Frames around ${sec(item.mapping.ranges[0].startSec, digits)}`}>
          {stills.frames.map((frame) => (
            <li key={frame.atSec} className="w-40 max-w-full">
              <img src={frame.url} alt={`${ROLE_LABEL[frame.role]}, ${sec(frame.atSec, digits)}`} className="w-full rounded border border-port-border" />
              <span className={frame.role === 'during' ? 'text-port-warning' : 'text-port-text-muted'}>{ROLE_LABEL[frame.role]} · {sec(frame.atSec, digits)}</span>
            </li>
          ))}
        </ul>
      )}
      {stills && !stills.frames?.length && <p role="alert" className="text-port-warning">{stills.error || 'The frames could not be read from this export.'}</p>}
      {compact ? (
        <details className="space-y-2">
          <summary className="cursor-pointer font-medium text-port-accent">{writable ? 'Evidence and verdict' : 'Evidence and recorded verdict'}</summary>
          <div className="space-y-2 pt-1">{reviewControls}</div>
        </details>
      ) : reviewControls}
    </li>
  );
}

function TimeFields({ formId, form, number, durationSec, playheadSec, set }) {
  return (
    <>
      <label htmlFor={`${formId}-start`} className="sr-only">From (seconds)</label>
      <input id={`${formId}-start`} type="number" step="0.001" min="0" max={durationSec} value={form.startSec} onChange={number('startSec')} className="w-20 rounded border border-port-border bg-port-bg p-1" />
      <label htmlFor={`${formId}-end`} className="sr-only">To (seconds)</label>
      <input id={`${formId}-end`} type="number" step="0.001" min="0" max={durationSec} value={form.endSec} onChange={number('endSec')} className="w-20 rounded border border-port-border bg-port-bg p-1" />
      <button type="button" className="port-btn port-btn-secondary" onClick={() => set({ startSec: round(playheadSec) })}>Start at playhead</button>
      <button type="button" className="port-btn port-btn-secondary" onClick={() => set({ endSec: round(playheadSec) })}>End at playhead</button>
    </>
  );
}
