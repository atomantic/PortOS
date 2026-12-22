/**
 * One director review run: status, summary, findings with Accept, Dismiss and hand-to-agent selection, and what an action run changed.
 */
import { useState } from 'react';
import Pill from '../ui/Pill';
import { Link } from '../../lib/router/index.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatDateTime } from '../../lib/formatters.js';
import { Bot, Copy, ExternalLink } from '../icons';

const STATUS = {
  queued: { label: 'Queued', tone: 'muted' },
  running: { label: 'Working', tone: 'accent' },
  stopping: { label: 'Stopping', tone: 'warning' },
  reported: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  canceled: { label: 'Canceled', tone: 'note' },
};
const SEVERITY_TONE = { high: 'error', medium: 'warning', low: 'muted' };
const FINDING_STATUS = { applied: 'Applied', dismissed: 'Dismissed', queued: 'With agent', skipped: 'Skipped by agent' };
const FIELD_LABEL = { prompt: 'Clip prompt', framePrompt: 'Frame prompt', endFramePrompt: 'End frame prompt', visualIntent: 'Visual intent', label: 'Shot name' };

/** A one-line description of an edit PortOS can apply, and its new text when there is one. */
export function describeEdit(edit) {
  if (!edit) return null;
  if (edit.type === 'shot-text') return { label: `${FIELD_LABEL[edit.field] || edit.field} of shot ${edit.sceneId}`, text: edit.value };
  if (edit.type === 'retime-shot') return { label: `Shot ${edit.sceneId} to ${edit.startSec}s–${edit.endSec}s` };
  if (edit.type === 'remove-shot') return { label: `Remove shot ${edit.sceneId}` };
  if (edit.type === 'reorder-shots') return { label: `Reorder ${edit.sceneIds.length} shots`, text: edit.sceneIds.join(' → ') };
  if (edit.type === 'script-replace') return { label: 'Script edit', before: edit.find, text: edit.replace || '(cut)' };
  return null;
}

function Finding({ finding, canAct, selected, onSelect, onDecide, busy }) {
  const edit = describeEdit(finding.edit);
  const open = finding.status === 'open';
  const checkboxId = `finding-${finding.id}`;
  return (
    <li className={`rounded border border-port-border p-2 ${open ? '' : 'opacity-70'}`}>
      <div className="flex items-start gap-2">
        {open && canAct && (
          <input id={checkboxId} type="checkbox" className="mt-1 h-4 w-4 shrink-0" checked={selected} onChange={(event) => onSelect(event.target.checked)}
            aria-label={`Hand "${finding.title}" to an agent`} />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill size="xs" tone={SEVERITY_TONE[finding.severity]}>{finding.severity}</Pill>
            <Pill size="xs" tone="context">{finding.area}</Pill>
            {finding.where && <span className="text-[11px] text-gray-500">{finding.where}</span>}
            {!open && <Pill size="xs" tone={finding.status === 'applied' ? 'success' : 'note'}>{FINDING_STATUS[finding.status]}</Pill>}
          </div>
          <p className="mt-1 text-sm font-medium text-gray-100">{finding.title}</p>
          {finding.detail && <p className="mt-0.5 text-xs text-gray-400">{finding.detail}</p>}
          <p className="mt-1 text-xs text-gray-200"><span className="text-gray-500">Do: </span>{finding.recommendation}</p>
          {edit && (
            <div className="mt-1.5 rounded bg-port-bg p-1.5 text-xs">
              <p className="text-gray-500">{edit.label}</p>
              {edit.before && <p className="whitespace-pre-wrap text-port-error/80 line-through">{edit.before}</p>}
              {edit.text && <p className="whitespace-pre-wrap text-gray-200">{edit.text}</p>}
            </div>
          )}
          {finding.resolution && <p className="mt-1 text-xs italic text-gray-500">{finding.resolution}</p>}
          {canAct && (open || finding.status === 'dismissed') && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {open && edit && (
                <button type="button" className="port-btn port-btn-tint min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0" disabled={busy} onClick={() => onDecide('accept')}>
                  Accept edit
                </button>
              )}
              <button type="button" className="port-btn port-btn-secondary min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0" disabled={busy}
                onClick={() => onDecide(open ? 'dismiss' : 'reopen')}>
                {open ? 'Dismiss' : 'Reopen'}
              </button>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * `onDecide(review, findingId, decision)`, `onApply(review, findingIds)` and
 * `onCancel(review)` return promises; the card disables its controls meanwhile.
 */
export default function ProjectReviewCard({ review, onDecide, onApply, onCancel }) {
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const status = STATUS[review.status] || STATUS.queued;
  const openFindings = review.findings.filter((finding) => finding.status === 'open');
  const live = review.status === 'queued' || review.status === 'running' || review.status === 'stopping';
  const run = (work) => {
    setBusy(true);
    return Promise.resolve(work()).finally(() => setBusy(false));
  };
  const picked = openFindings.filter((finding) => selected.has(finding.id)).map((finding) => finding.id);
  const toggle = (id, on) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  return (
    <article className="rounded-lg border border-port-border bg-port-card p-3" aria-label={`${review.mode === 'review' ? 'Review' : 'Agent pass'} ${formatDateTime(review.createdAt)}`}>
      <header className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-gray-100">{review.mode === 'review' ? 'Review' : review.sourceReviewId ? 'Agent edits' : 'Agent pass'}</span>
        <Pill size="xs" tone={status.tone}>{status.label}</Pill>
        <span className="text-[11px] text-gray-500">{formatDateTime(review.createdAt)}</span>
        <span className="min-w-0 truncate text-[11px] text-gray-500">{[review.providerId, review.model, review.effort].filter(Boolean).join(' · ')}</span>
        <span className="ml-auto flex items-center gap-2">
          {review.taskId && live && <Link className="text-xs text-port-accent hover:underline" to="/cos/agents">Watch agent</Link>}
          {live && <button type="button" className="text-xs text-port-error hover:underline" disabled={busy} onClick={() => run(() => onCancel(review))}>{review.status === 'stopping' ? 'Check again' : 'Cancel'}</button>}
        </span>
      </header>
      {review.note && <p className="mt-1 text-xs text-gray-500">Focus: {review.note}</p>}
      {live && <p className="mt-2 text-xs text-gray-400" role="status">{review.status === 'queued' ? 'Waiting for a Chief of Staff slot…' : review.status === 'stopping' ? 'Stopping the agent. Its findings stay with it until it has ended.' : review.mode === 'review' ? 'The agent is reviewing the project…' : 'The agent is working on the project…'}</p>}
      {review.error && <p className="mt-2 text-xs text-port-error" role="status">{review.error}</p>}
      {review.summary && <p className="mt-2 whitespace-pre-wrap text-sm text-gray-200">{review.summary}</p>}
      {review.findings.length > 0 && (
        <ul className="mt-2 space-y-2">
          {review.findings.map((finding) => (
            <Finding key={finding.id} finding={finding} canAct={review.status === 'reported'} busy={busy}
              selected={selected.has(finding.id)} onSelect={(on) => toggle(finding.id, on)}
              onDecide={(decision) => run(() => onDecide(review, finding.id, decision))} />
          ))}
        </ul>
      )}
      {review.status === 'reported' && openFindings.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" className="port-btn port-btn-primary min-h-[44px] gap-1 text-xs pointer-fine:min-h-0" disabled={busy || !picked.length}
            onClick={() => run(() => onApply(review, picked)).then(() => setSelected(new Set()))}>
            <Bot size={14} aria-hidden="true" /> {picked.length ? `Have an agent make ${picked.length}` : 'Pick findings for an agent'}
          </button>
          <button type="button" className="text-xs text-port-accent hover:underline" onClick={() => setSelected(new Set(openFindings.map((finding) => finding.id)))}>
            Select all open
          </button>
        </div>
      )}
      {review.changes.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-gray-300">
          {review.changes.map((change, index) => (
            <li key={index}><span className="text-gray-100">{change.title}</span>{change.detail ? ` — ${change.detail}` : ''}</li>
          ))}
        </ul>
      )}
      {review.links.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {review.links.map((link) => (
            <li key={link.url}>
              <a className="inline-flex items-center gap-1 text-port-accent hover:underline" href={link.url} target="_blank" rel="noreferrer">
                <ExternalLink size={12} aria-hidden="true" />
                {link.kind === 'issue' ? 'Issue' : link.kind === 'pull-request' ? 'Pull request' : 'Link'}: {link.title || link.url}
              </a>
            </li>
          ))}
        </ul>
      )}
      {review.prompt && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-gray-500">Sent prompt</summary>
          <button type="button" className="mt-1 inline-flex items-center gap-1 text-port-accent hover:underline" onClick={() => copyToClipboard(review.prompt, 'Prompt copied')}>
            <Copy size={12} aria-hidden="true" /> Copy
          </button>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-[11px] text-gray-400">{review.prompt}</pre>
        </details>
      )}
    </article>
  );
}
