/**
 * One director review run: status, summary, findings with Accept, Dismiss and hand-to-agent selection, and what an action run changed.
 */
import { useState } from 'react';
import Pill from '../ui/Pill';
import { Link } from '../../lib/router/index.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatDateTime } from '../../lib/formatters.js';
import { isShotCodePath } from '../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { Bot, Copy, ExternalLink } from '../icons';
import { shotSettingLines } from '../film/shotSettingLines.js';

const CODE_WHERE_RE = /^([^\s:]+?)(?::(\d+)(?:[-:]\d+)?)?$/;

/** Extract `{ path, line }` from a review finding's `where` (e.g. `scenes/s1/shot.py:4`) or `code-replace` edit. */
function parseCodeLocation(where, edit = null) {
  if (typeof where === 'string') {
    const match = where.trim().match(CODE_WHERE_RE);
    if (match) {
      const [, candidate, lineText] = match;
      const hasLine = !!lineText;
      const looksLikeFile = candidate.includes('/') || /\.[a-z0-9]{1,8}$/i.test(candidate);
      if (isShotCodePath(candidate) && (hasLine || looksLikeFile || edit?.type === 'code-replace')) {
        const line = hasLine ? Number.parseInt(lineText, 10) : null;
        return { path: candidate, line: Number.isFinite(line) && line > 0 ? line : null };
      }
    }
  }
  if (edit?.type === 'code-replace' && isShotCodePath(edit.path)) {
    return { path: edit.path, line: null };
  }
  return null;
}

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

/** A one-line description of an edit PortOS can apply, and its new text or settings when it has them. Null for an edit type of a newer PortOS. */
function describeEdit(edit) {
  if (!edit) return null;
  if (edit.type === 'shot-text') return { label: `${FIELD_LABEL[edit.field] || edit.field} of shot ${edit.sceneId}`, text: edit.value };
  if (edit.type === 'retime-shot') return { label: `Shot ${edit.sceneId} to ${edit.startSec}s–${edit.endSec}s` };
  if (edit.type === 'remove-shot') return { label: `Remove shot ${edit.sceneId}` };
  if (edit.type === 'reorder-shots') return { label: `Reorder ${edit.sceneIds.length} shots`, text: edit.sceneIds.join(' → ') };
  if (edit.type === 'script-replace') return { label: 'Script edit', before: edit.find, text: edit.replace || '(cut)' };
  if (edit.type === 'shot-settings') return { label: `Settings of shot ${edit.shotId}`, lines: shotSettingLines(edit) };
  if (edit.type === 'code-replace') return { label: `Change in ${edit.path}. The clip stays as it is until the shot is drawn again.`, before: edit.find, text: edit.replace || '(cut)', code: true };
  return null;
}

function Finding({ finding, canAct, selected, onSelect, onDecide, onOpenCodeLocation, busy }) {
  const edit = describeEdit(finding.edit);
  const codeLocation = onOpenCodeLocation ? parseCodeLocation(finding.where, finding.edit) : null;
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
            {finding.where && (codeLocation ? (
              <button
                type="button"
                onClick={() => onOpenCodeLocation(codeLocation)}
                title={`Open ${codeLocation.path}${codeLocation.line ? ` at line ${codeLocation.line}` : ''}`}
                className="min-w-0 break-all font-mono text-[11px] text-port-accent hover:underline"
              >
                {finding.where}
              </button>
            ) : (
              <span className="min-w-0 break-all text-[11px] text-port-text-muted">{finding.where}</span>
            ))}
            {!finding.where && codeLocation && (
              <button
                type="button"
                onClick={() => onOpenCodeLocation(codeLocation)}
                className="min-w-0 break-all font-mono text-[11px] text-port-accent hover:underline"
              >
                Open {codeLocation.path}
              </button>
            )}
            {!open && <Pill size="xs" tone={finding.status === 'applied' ? 'success' : 'note'}>{FINDING_STATUS[finding.status]}</Pill>}
          </div>
          <p className="mt-1 text-sm font-medium text-port-text">{finding.title}</p>
          {finding.detail && <p className="mt-0.5 text-xs text-port-text-muted">{finding.detail}</p>}
          <p className="mt-1 text-xs text-port-text"><span className="text-port-text-muted">Do: </span>{finding.recommendation}</p>
          {edit && (
            <div className="mt-1.5 rounded bg-port-bg p-1.5 text-xs">
              <p className="break-words text-port-text-muted">{edit.label}</p>
              {edit.before && <p className={`whitespace-pre-wrap break-words text-port-error/80 line-through ${edit.code ? 'mt-1 font-mono text-[11px]' : ''}`}>{edit.before}</p>}
              {edit.text && <p className={`whitespace-pre-wrap break-words text-port-text ${edit.code ? 'mt-1 font-mono text-[11px]' : ''}`}>{edit.text}</p>}
              {edit.lines && (
                <ul className="mt-0.5 space-y-0.5">
                  {edit.lines.map(({ field, label, from, to }) => (
                    <li key={field} className="break-words text-port-text-muted">{label} {from} to <span className="text-port-text">{to}</span></li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {finding.resolution && <p className="mt-1 text-xs italic text-port-text-muted">{finding.resolution}</p>}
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
 * `about` names what a run looked at when that was less than the whole project.
 */
export default function ProjectReviewCard({ review, about = null, onDecide, onApply, onCancel, onOpenCodeLocation = null }) {
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const status = STATUS[review.status] || STATUS.queued;
  const openFindings = review.findings.filter((finding) => finding.status === 'open');
  const live = review.status === 'queued' || review.status === 'running' || review.status === 'stopping';
  const filed = review.origin === 'session';
  const title = filed ? 'Suggestions' : review.mode === 'review' ? 'Review' : review.sourceReviewId ? 'Agent edits' : 'Agent pass';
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
    <article className="rounded-lg border border-port-border bg-port-card p-3" aria-label={`${title} ${formatDateTime(review.createdAt)}`}>
      <header className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-port-text">{title}</span>
        <Pill size="xs" tone={status.tone}>{status.label}</Pill>
        <span className="text-[11px] text-port-text-muted">{formatDateTime(review.createdAt)}</span>
        <span className="min-w-0 truncate text-[11px] text-port-text-muted">{filed ? 'From an outside session' : [review.providerId, review.model, review.effort].filter(Boolean).join(' · ')}</span>
        <span className="ml-auto flex items-center gap-2">
          {review.taskId && live && <Link className="text-xs text-port-accent hover:underline" to="/cos/agents">Watch agent</Link>}
          {live && <button type="button" className="text-xs text-port-error hover:underline" disabled={busy} onClick={() => run(() => onCancel(review))}>{review.status === 'stopping' ? 'Check again' : 'Cancel'}</button>}
        </span>
      </header>
      {about && <p className="mt-1 break-words text-xs text-port-text">{about}</p>}
      {review.note && <p className="mt-1 text-xs text-port-text-muted">Focus: {review.note}</p>}
      {live && <p className="mt-2 text-xs text-port-text-muted" role="status">{review.status === 'queued' ? 'Waiting for a Chief of Staff slot…' : review.status === 'stopping' ? 'Stopping the agent. Its findings stay with it until it has ended.' : review.mode === 'review' ? 'The agent is reviewing the project…' : 'The agent is working on the project…'}</p>}
      {review.error && <p className="mt-2 text-xs text-port-error" role="status">{review.error}</p>}
      {review.summary && <p className="mt-2 whitespace-pre-wrap text-sm text-port-text">{review.summary}</p>}
      {review.findings.length > 0 && (
        <ul className="mt-2 space-y-2">
          {review.findings.map((finding) => (
            <Finding key={finding.id} finding={finding} canAct={review.status === 'reported'} busy={busy}
              selected={selected.has(finding.id)} onSelect={(on) => toggle(finding.id, on)}
              onDecide={(decision) => run(() => onDecide(review, finding.id, decision))}
              onOpenCodeLocation={onOpenCodeLocation} />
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
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-port-text-muted">
          {review.changes.map((change, index) => (
            <li key={index}><span className="text-port-text">{change.title}</span>{change.detail ? ` — ${change.detail}` : ''}</li>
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
          <summary className="cursor-pointer text-port-text-muted">Sent prompt</summary>
          <button type="button" className="mt-1 inline-flex items-center gap-1 text-port-accent hover:underline" onClick={() => copyToClipboard(review.prompt, 'Prompt copied')}>
            <Copy size={12} aria-hidden="true" /> Copy
          </button>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-[11px] text-port-text-muted">{review.prompt}</pre>
        </details>
      )}
    </article>
  );
}
