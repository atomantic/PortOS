import { useId, useMemo, useState } from 'react';
import { formatDateTime, formatTimecode } from '../../lib/formatters.js';
import {
  TAKE_REPAIR_DETAIL_RESULTS, TAKE_REPAIR_FAULT_RESULTS, TAKE_REPAIR_FULL_IMAGE_RESULTS, TAKE_REPAIR_PRESERVE_MAX,
  latestTakeRepairCheck, summarizeTakeRepairCheck, takeRepairCheckTimes, takeRepairRequestDiff,
} from '../../../../server/lib/film/takeRepair/takeRepairPin.js';

const FIELD = 'min-h-9 w-full min-w-0 rounded border border-port-border bg-port-bg px-2 text-sm';
const RESULT_LABELS = {
  kept: 'Kept', lost: 'Lost', unchecked: 'Not checked', fixed: 'Fixed', 'not-fixed': 'Not fixed', ok: 'No new problem', problem: 'New problem',
};
const STATUS_LABELS = { same: 'Same', changed: 'Changed', unknown: 'Unknown (not recorded)' };
const WORDING_LABELS = {
  kept: 'kept', lost: 'removed', reduced: 'fewer times', absent: 'not in the baseline prompt', unknown: 'unknown',
};

function DiffRow({ label, status, children }) {
  return (
    <li className="min-w-0">
      <span className="font-medium">{label}</span>
      {' · '}
      <span className={status === 'changed' ? 'text-port-warning' : 'text-port-text-muted'}>{STATUS_LABELS[status]}</span>
      {children}
    </li>
  );
}

const listText = (items) => items.map((item) => (typeof item === 'string' ? item : `${item.id}${item.role ? ` (${item.role})` : ''}`)).join('; ');

/** What the next edit, extension or rerender would send, against the pinned take's recorded request. */
function RequestDiff({ pin, proposed }) {
  const diff = useMemo(() => takeRepairRequestDiff(pin.request, proposed ?? {}, pin.preserve), [pin, proposed]);
  const { prompt, promptAdditions, references } = diff;
  return (
    <section aria-label="Next request against the baseline" className="space-y-1">
      <h4 className="text-xs font-semibold uppercase text-port-text-muted">Next request vs baseline</h4>
      {diff.flagged > 0 && <p role="alert" className="text-sm text-port-warning">Protected wording changed in {diff.flagged} {diff.flagged === 1 ? 'place' : 'places'}.</p>}
      <ul className="space-y-1 text-sm">
        <DiffRow label="Prompt" status={prompt.status}>
          {prompt.removed.length > 0 && <p className="break-words text-xs">Removed: {listText(prompt.removed)}</p>}
          {prompt.added.length > 0 && <p className="break-words text-xs">Added: {listText(prompt.added)}</p>}
        </DiffRow>
        <DiffRow label="Prompt additions" status={promptAdditions.status}>
          {(promptAdditions.removed.length > 0 || promptAdditions.added.length > 0) && (
            <p className="break-words text-xs">{promptAdditions.removed.length > 0 && `Removed: ${listText(promptAdditions.removed)}. `}{promptAdditions.added.length > 0 && `Added: ${listText(promptAdditions.added)}.`}</p>
          )}
        </DiffRow>
        <DiffRow label="References" status={references.status}>
          {references.removed.length > 0 && <p className="break-words text-xs">Removed: {listText(references.removed)}</p>}
          {references.added.length > 0 && <p className="break-words text-xs">Added: {listText(references.added)}</p>}
          {references.roleChanged.map((item) => <p key={item.id} className="break-words text-xs">{item.id}: {item.from ?? 'no role'} → {item.to ?? 'no role'}</p>)}
          {references.reordered && <p className="text-xs">Order changed</p>}
        </DiffRow>
        {[...diff.fields, ...diff.settings].map((field) => (
          <DiffRow key={field.key} label={field.label} status={field.status}>
            {field.status === 'changed' && <p className="break-words text-xs">{String(field.before ?? 'none')} → {String(field.after ?? 'none')}</p>}
          </DiffRow>
        ))}
        {diff.protectedWording.map((item) => (
          <li key={item.phrase} className={item.status === 'lost' || item.status === 'reduced' ? 'text-port-warning' : 'text-port-text-muted'}>
            “{item.phrase}” · {WORDING_LABELS[item.status]}
            {item.status === 'reduced' && ` (${item.before} → ${item.after})`}
          </li>
        ))}
      </ul>
      <p className="text-xs text-port-text-muted">Wording is text evidence only. Matching wording never approves a take; check the picture.</p>
    </section>
  );
}

function PinNotes({ pin, busy, onSave }) {
  const ids = useId();
  const [preserve, setPreserve] = useState(pin.preserve.join('\n'));
  const [fault, setFault] = useState(pin.fault);
  const [inSec, setInSec] = useState(pin.range?.inSec ?? '');
  const [outSec, setOutSec] = useState(pin.range?.outSec ?? '');
  const details = preserve.split('\n').map((line) => line.trim()).filter(Boolean);
  const unique = new Set(details.map((detail) => detail.toLowerCase())).size === details.length;
  const range = inSec === '' && outSec === '' ? null : { inSec: Number(inSec) || 0, outSec: Number(outSec) };
  const rangeOk = !range || (Number.isFinite(range.outSec) && range.outSec > range.inSec);
  const valid = details.length <= TAKE_REPAIR_PRESERVE_MAX && unique && rangeOk;
  return (
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (valid) onSave({ preserve: details, fault: fault.trim(), range }); }}>
      <label htmlFor={`${ids}-keep`} className="block text-xs font-medium">Keep from this take (one per line, up to {TAKE_REPAIR_PRESERVE_MAX})</label>
      <textarea id={`${ids}-keep`} className={`${FIELD} min-h-16 py-1`} value={preserve} onChange={(event) => setPreserve(event.currentTarget.value)} />
      <label htmlFor={`${ids}-fault`} className="block text-xs font-medium">The one fault to change</label>
      <input id={`${ids}-fault`} className={FIELD} value={fault} maxLength={500} onChange={(event) => setFault(event.currentTarget.value)} />
      {pin.media.kind === 'clip' && (
        <div className="flex flex-wrap items-end gap-2">
          <label htmlFor={`${ids}-in`} className="text-xs">Usable from (s)
            <input id={`${ids}-in`} type="number" min="0" step="0.01" className={`${FIELD} w-24`} value={inSec} onChange={(event) => setInSec(event.currentTarget.value)} />
          </label>
          <label htmlFor={`${ids}-out`} className="text-xs">to (s)
            <input id={`${ids}-out`} type="number" min="0" step="0.01" className={`${FIELD} w-24`} value={outSec} onChange={(event) => setOutSec(event.currentTarget.value)} />
          </label>
        </div>
      )}
      {!valid && <p className="text-xs text-port-warning">{!rangeOk ? 'The usable range must end after it starts.' : 'List each detail once, up to the limit.'}</p>}
      <button type="submit" className="port-btn port-btn-secondary" disabled={busy || !valid}>Save pin notes</button>
    </form>
  );
}

// One check result: a labelled choice of `options`.
function ResultRow({ id, label, value, onChange, options }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_9rem] items-center gap-2">
      <label htmlFor={id} className="min-w-0 break-words text-sm">{label}</label>
      <select id={id} className={FIELD} value={value} onChange={(event) => onChange(event.currentTarget.value)}>
        {options.map((option) => <option key={option} value={option}>{RESULT_LABELS[option]}</option>)}
      </select>
    </div>
  );
}

function CheckForm({ pin, candidate, busy, onRecord }) {
  const ids = useId();
  const prior = latestTakeRepairCheck(pin, candidate.id);
  const [details, setDetails] = useState(() => Object.fromEntries(pin.preserve.map((detail) => [detail, prior?.details?.[detail] ?? 'unchecked'])));
  const [fault, setFault] = useState(prior?.fault ?? 'unchecked');
  const [fullImage, setFullImage] = useState(prior?.fullImage ?? 'unchecked');
  const [note, setNote] = useState(prior?.note ?? '');
  const still = pin.media.kind === 'still';
  const submit = (event) => {
    event.preventDefault();
    onRecord({ candidateId: candidate.id, candidateLabel: candidate.label, details, fault, ...(still ? { fullImage } : {}), note: note.trim() });
  };
  return (
    <form className="space-y-2" onSubmit={submit} aria-label={`Check ${candidate.label} against the baseline`}>
      <h4 className="text-xs font-semibold uppercase text-port-text-muted">Check {candidate.label}</h4>
      {pin.preserve.length === 0 && <p className="text-xs text-port-text-muted">Add what to keep from the baseline to check each detail.</p>}
      {pin.preserve.map((detail, index) => (
        <ResultRow key={detail} id={`${ids}-d${index}`} label={detail} value={details[detail]} options={TAKE_REPAIR_DETAIL_RESULTS}
          onChange={(value) => setDetails((current) => ({ ...current, [detail]: value }))} />
      ))}
      <ResultRow id={`${ids}-fault`} label={`Fault${pin.fault ? `: ${pin.fault}` : ''}`} value={fault} onChange={setFault} options={TAKE_REPAIR_FAULT_RESULTS} />
      {still && (
        <ResultRow id={`${ids}-full`} label="Full image (outside the corrected region)" value={fullImage} onChange={setFullImage} options={TAKE_REPAIR_FULL_IMAGE_RESULTS} />
      )}
      <label htmlFor={`${ids}-note`} className="block text-xs">Note</label>
      <input id={`${ids}-note`} className={FIELD} value={note} maxLength={500} onChange={(event) => setNote(event.currentTarget.value)} />
      <button type="submit" className="port-btn port-btn-secondary" disabled={busy}>Record check</button>
    </form>
  );
}

/**
 * The shared repair baseline panel of the Film shot editor's Compare and Music Video's Compare takes (#25126).
 * `candidate` is the compared take that is not the pin, with `request: null` while what it was made from is still
 * being read, so it cannot become the baseline yet; `mediaStatus` is resolveTakeRepairPin's status: `missing` when the pinned file left the shot's takes.
 */
export default function TakeRepairPanel({
  repair, candidate = null, proposed = null, mediaStatus = 'available', baselineSec = null, candidateSec = null, onSeek = null, neighbors = null, seekLimits = null,
}) {
  const { status, pin, busy } = repair;
  if (status === 'loading') return <p role="status" className="text-sm text-port-text-muted">Loading repair pin…</p>;
  if (status === 'error') {
    return (
      <p role="alert" className="text-sm text-port-warning">
        Could not read the repair pin. <button type="button" className="underline" onClick={repair.reload}>Retry</button>
      </p>
    );
  }
  if (!pin) {
    return <p className="text-sm text-port-text-muted">No repair baseline. Use <strong>Keep from this take</strong> on a take to pin it; later takes are then compared with it.</p>;
  }
  const comparing = candidate && candidate.id !== pin.media.id ? candidate : null;
  const summary = comparing ? summarizeTakeRepairCheck(pin, latestTakeRepairCheck(pin, comparing.id)) : null;
  const recorded = comparing ? Boolean(latestTakeRepairCheck(pin, comparing.id)) : false;
  const times = takeRepairCheckTimes(pin, { baselineSec, candidateSec });
  const repairs = (pin.checks ?? []).map((check) => check.candidateLabel);

  return (
    <section aria-label="Repair baseline" className="space-y-3 rounded-lg border border-port-border p-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Repair baseline · {pin.media.label}</h3>
          <p className="text-xs text-port-text-muted">
            {pin.media.kind === 'still' ? 'Still' : 'Clip'} · pinned {formatDateTime(pin.pinnedAt)}
            {pin.version ? ` · from version ${pin.version}` : ''}
            {pin.range ? ` · usable ${formatTimecode(pin.range.inSec)}–${formatTimecode(pin.range.outSec)}` : ''}
          </p>
          {pin.promotedFrom && <p className="text-xs text-port-text-muted">Promoted from {pin.promotedFrom.label}</p>}
          {repairs.length > 0 && <p className="break-words text-xs text-port-text-muted">Repairs checked against it: {repairs.join(', ')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {comparing && (
            <button type="button" className="port-btn port-btn-secondary" disabled={busy || !comparing.request} onClick={() => repair.keep(comparing, { request: comparing.request, version: comparing.version })}>
              Make {comparing.label} the baseline
            </button>
          )}
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={repair.clear}>Clear pin</button>
        </div>
      </header>
      {mediaStatus === 'missing' && (
        <p role="alert" className="text-sm text-port-warning">
          The pinned {pin.media.kind} ({pin.media.id}) is no longer one of this shot&apos;s takes. Nothing replaces it: pin another take or clear the pin.
        </p>
      )}
      {summary && recorded && (
        <p role="status" className={`text-sm ${summary.regression ? 'text-port-warning' : 'text-port-text-muted'}`}>
          {summary.regression ? `Regression in ${comparing.label}: ` : `${comparing.label}: `}
          {summary.lost.length ? `lost ${summary.lost.join(', ')}` : 'no protected detail lost'}
          {summary.fullImage === 'problem' ? '; new problem in the full image' : ''}
          {` · fault ${RESULT_LABELS[summary.fault].toLowerCase()}`}
          {summary.complete ? '' : ' · check incomplete'}
        </p>
      )}
      {times.length > 0 && (
        <div role="group" aria-label="Check at matching action times" className="flex flex-wrap items-center gap-2 text-sm">
          {times.map((point) => {
            const outsideCut = seekLimits && (point.sec < seekLimits.start || point.sec >= seekLimits.end);
            return (
              <button key={point.id} type="button" className="port-btn port-btn-secondary" disabled={!onSeek} onClick={() => onSeek?.(point.sec)}
                title={outsideCut ? 'Inspect the source frame outside the edited cut' : point.inCandidate === false ? 'The candidate ends before this point' : undefined}>
                {point.label} {formatTimecode(point.sec)}{point.inCandidate === false ? ' · past candidate' : ''}{outsideCut ? ' · outside cut' : ''}
              </button>
            );
          })}
        </div>
      )}
      {pin.media.kind === 'still' && <p className="text-xs text-port-text-muted">Inspect the corrected region, then the whole image.</p>}
      {neighbors && (
        <p className="text-xs text-port-text-muted">
          {neighbors.previous ? `Previous cut: ${neighbors.previous}` : 'Sequence start · no previous cut'}
          {' · '}
          {neighbors.next ? `Next cut: ${neighbors.next}` : 'Sequence end · no next cut'}
        </p>
      )}
      <RequestDiff pin={pin} proposed={proposed} />
      <div className="grid gap-3 @lg:grid-cols-2">
        <PinNotes key={pin.revision} pin={pin} busy={busy} onSave={repair.save} />
        {comparing && <CheckForm key={`${pin.revision}:${comparing.id}`} pin={pin} candidate={comparing} busy={busy} onRecord={repair.record} />}
      </div>
    </section>
  );
}
