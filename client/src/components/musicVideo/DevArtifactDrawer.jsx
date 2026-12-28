import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { bareButtonClass as buttonClass } from './controlClasses.js';
import { useRef, useState } from 'react';
import { CheckCircle2, Download, History, RotateCcw, Trash2, ExternalLink, MessageSquarePlus } from '../icons';
import Drawer from '../Drawer.jsx';
import DevArtifactPreview from './DevArtifactPreview.jsx';
import DevArtifactCompare from '../devArtifacts/DevArtifactCompare.jsx';
import Pill from '../ui/Pill.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import { formatBytes, timeAgo } from '../../lib/formatters.js';
import { isStandalonePwa } from '../../lib/standaloneDownload.js';
import { devArtifactStatus } from './DevArtifactsPanel.jsx';
import { musicVideoDevArtifactAdapter } from '../devArtifacts/devArtifactAdapter.js';

const NOTE_LIMIT = 2000;

/** What a Cast & Sets note can point at: the sheet's images, or the direction as a whole. */
function castAndSetsTargets(stage) {
  const direction = stage?.direction || {};
  return [
    { id: '', label: 'General / direction' },
    { id: 'character', label: 'Character sheet' },
    { id: 'expressions', label: 'Expression sheet' },
    { id: 'looks', label: 'Looks' },
    ...(direction.sets || []).map((s) => ({ id: `set:${s.id}`, label: `Set: ${s.name}` })),
    ...Object.values(stage?.plan || {}).filter((p) => p.kind === 'test').map((p) => ({ id: p.key, label: `In-set test: ${p.label}` })),
  ];
}

/**
 * One development artifact, full width: the file (sandboxed), its version
 * history, notes and review actions. For the sheet the Cast & Sets check-in is
 * waiting on, the review actions are the stage's own: "Regenerate with notes"
 * and "Approve & continue". Open state and the viewed version live in the URL
 * (`/music-video/:projectId/:stage/dev/:artifactId?v=N`; the older `/music-video/:projectId/dev/:artifactId` still opens it).
 *
 * Another owner passes an `adapter` (devArtifactAdapter.js). With
 * `adapter.versionReview` the verdict, approve / request-changes actions and
 * new notes all address the version on screen, so reviewing v2 leaves v1's
 * verdict alone; `ops.restore(artifactId, version)` offers to make an older
 * version current again. `children` render in the side rail (owner metadata).
 */
export default function DevArtifactDrawer({
  open, onClose, project, artifact, version, onVersionChange, compareVersion = null, onCompareChange = null, ops, busy, castAndSets, adapter = null, children = null,
}) {
  const [noteText, setNoteText] = useState('');
  const [noteTarget, setNoteTarget] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const removeTriggerRef = useRef(null);
  if (!open) return null;
  if (!artifact) {
    return (
      <Drawer open onClose={onClose} title="Development file" subtitle={project?.name} size="sm" closeLabel="Close development file">
        <p className="text-sm text-port-text-muted">This file was not found — it may have been deleted.</p>
      </Drawer>
    );
  }
  const owner = adapter || musicVideoDevArtifactAdapter(project?.id);
  const stage = project?.castAndSets || null;
  const isStageSheet = stage?.artifactId === artifact.id;
  const stageWorking = isStageSheet && ['directing', 'imaging', 'assembling'].includes(stage.status);
  const shown = (artifact.versions || []).some((v) => v.version === version) ? version : artifact.version;
  const shownEntry = (artifact.versions || []).find((v) => v.version === shown) || null;
  const archive = (shownEntry?.mimeType || artifact.mimeType) === 'application/zip';
  const versionList = artifact.versions || [];
  const canCompare = !!onCompareChange && versionList.length >= 2;
  const compareEntry = canCompare && compareVersion !== shown ? versionList.find((v) => v.version === compareVersion) || null : null;
  const ordered = versionList.map(v => v.version).sort((a, b) => a - b);
  const previous = new Map(ordered.map((n, i) => [n, ordered[i - 1] ?? null]));
  const openNotes = (artifact.notes || []).filter((n) => !n.resolvedAt);
  const status = owner.versionReview
    ? devArtifactStatus({ ...artifact, status: shownEntry?.status || 'pending' }, stage)
    : devArtifactStatus(artifact, stage);
  const reviewedStatus = owner.versionReview ? (shownEntry?.status || 'pending') : artifact.status;
  const versionField = owner.versionReview ? { version: shown } : {};
  const targets = isStageSheet ? castAndSetsTargets(stage) : null;
  const idPrefix = `${owner.idPrefix}-${artifact.id}`;
  const kindLabel = owner.kindLabels[artifact.kind] || artifact.kind;

  const addNote = () => {
    const text = noteText.trim();
    if (!text) return;
    ops.addNote(artifact.id, { text, ...(noteTarget ? { target: noteTarget } : {}), ...versionField })
      .then((res) => { if (res) setNoteText(''); });
  };

  return (
    <Drawer open onClose={onClose} title={artifact.title} subtitle={`${kindLabel} · ${project?.name || ''}`}
      widthClass="sm:w-[96vw] 2xl:w-[1600px]" closeLabel="Close development file" closeOnEsc={!noteText && !confirmDelete}>
      <div className="flex flex-col lg:flex-row gap-4 min-w-0">
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Pill size="xs" tone={status.tone}>{status.label}</Pill>
            <label htmlFor={`${idPrefix}-version`} className="text-port-text-muted">Version</label>
            <select id={`${idPrefix}-version`} value={shown} onChange={(e) => onVersionChange(Number(e.target.value))}
              className="bg-port-bg border border-port-border rounded px-2 py-1 min-h-[44px] pointer-fine:sm:min-h-0">
              {[...(artifact.versions || [])].reverse().map((v) => (
                <option key={v.version} value={v.version}>v{v.version}{v.version === artifact.version ? ' (current)' : ''}{owner.versionReview && v.bytes != null ? ' · ' + formatBytes(v.bytes) : ''} · {timeAgo(v.createdAt)}</option>
              ))}
            </select>
            {canCompare && (
              <>
                <label htmlFor={`${idPrefix}-compare`} className="text-port-text-muted">Compare with</label>
                <select id={`${idPrefix}-compare`} value={compareEntry ? compareEntry.version : ''}
                  onChange={(e) => onCompareChange(e.target.value ? Number(e.target.value) : null)}
                  className="bg-port-bg border border-port-border rounded px-2 py-1 min-h-[44px] pointer-fine:sm:min-h-0">
                  <option value="">Off</option>
                  {[...versionList].reverse().filter((v) => v.version !== shown).map((v) => (
                    <option key={v.version} value={v.version}>v{v.version}</option>
                  ))}
                </select>
              </>
            )}
            {/* A Home Screen app opens same-origin links in place with no back control. */}
            {!archive && !isStandalonePwa() && (
              <a href={owner.fileUrl(artifact.id, shown === artifact.version ? null : shown)} target="_blank" rel="noreferrer noopener"
                className="flex items-center gap-1 text-port-accent min-h-[44px] pointer-fine:sm:min-h-0">
                <ExternalLink size={12} aria-hidden="true" /> Open in a tab
              </a>
            )}
            {owner.canDownload && !archive && (
              <a href={owner.fileUrl(artifact.id, shown, { download: true })} download
                className="flex items-center gap-1 text-port-accent min-h-[44px] pointer-fine:sm:min-h-0">
                <Download size={12} aria-hidden="true" /> Download original
              </a>
            )}
            {ops?.restore && shown !== artifact.version && (
              <button type="button" disabled={busy || shownEntry?.missing} onClick={() => ops.restore(artifact.id, shown)}
                className={`${buttonClass} border border-port-border`}>
                <History size={12} aria-hidden="true" /> Make v{shown} current
              </button>
            )}
          </div>
          {shownEntry?.missing && <p role="alert" className="text-xs text-port-warning">v{shown} is not on this machine. Its notes and review are kept; import the file again as a new version to replace it.</p>}
          {compareEntry && shownEntry
            ? <DevArtifactCompare projectId={project.id} artifact={artifact} left={compareEntry.version < shown ? compareEntry : shownEntry} right={compareEntry.version < shown ? shownEntry : compareEntry} adapter={owner} />
            : <DevArtifactPreview projectId={project.id} artifact={artifact} version={shown} adapter={owner} />}
        </div>

        <aside className="lg:w-80 shrink-0 space-y-3 min-w-0" aria-label="Review">
          {isStageSheet && (
            <p className="text-xs text-port-text-muted" role="status">
              {stage.status === 'review' && 'The autopilot is waiting for your check-in.'}
              {stageWorking && 'Regenerating — the new version appears here when it is ready.'}
              {stage.status === 'approved' && 'Approved — these references condition the storyboard frames.'}
              {stage.status === 'failed' && `The check-in stopped: ${stage.stopReason || 'unknown error'}`}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {isStageSheet ? (
              <>
                <button type="button" disabled={busy || stageWorking} onClick={() => castAndSets.regenerate()}
                  title={openNotes.length ? 'Re-render only what your open notes touch, as a new version' : 'Re-render every image as a new version — or add a note to change just one'}
                  className={`${buttonClass} border border-port-border`}>
                  <RotateCcw size={14} aria-hidden="true" /> {openNotes.length ? 'Regenerate with notes' : 'Regenerate'}
                </button>
                {stage.status === 'review' && (
                  <button type="button" disabled={busy} onClick={() => castAndSets.approveAndContinue()} className={`port-btn port-btn-primary ${buttonClass}`}>
                    <CheckCircle2 size={14} aria-hidden="true" /> Approve &amp; continue
                  </button>
                )}
              </>
            ) : (
              <>
                <button type="button" disabled={busy || reviewedStatus === 'approved'} onClick={() => ops.review(artifact.id, { status: 'approved', ...versionField })}
                  className={`port-btn port-btn-primary ${buttonClass}`}>
                  <CheckCircle2 size={14} aria-hidden="true" /> {owner.versionReview ? `Approve v${shown}` : 'Approve'}
                </button>
                <button type="button" disabled={busy}
                  onClick={() => ops.review(artifact.id, { status: 'changes-requested', ...versionField, ...(noteText.trim() ? { note: noteText.trim() } : {}) }).then((res) => { if (res) setNoteText(''); })}
                  className={`${buttonClass} border border-port-border`}>
                  Request changes
                </button>
              </>
            )}
          </div>

          {children}

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-note`} className="block text-xs text-port-text-muted">{owner.versionReview ? `Note on v${shown}` : 'Note'}</label>
            {targets && (
              <>
                <label htmlFor={`${idPrefix}-target`} className="sr-only">Note is about</label>
                <select id={`${idPrefix}-target`} value={noteTarget} onChange={(e) => setNoteTarget(e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
                  {targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </>
            )}
            <LimitedTextarea id={`${idPrefix}-note`} rows={3} limit={NOTE_LIMIT} value={noteText} onChange={(e) => setNoteText(e.target.value)}
              placeholder={targets ? 'What should change? e.g. a different jacket, a wider shot of the set' : 'What should change?'}
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm" />
            <button type="button" disabled={busy || !noteText.trim() || isTextOverLimit(noteText, NOTE_LIMIT)} onClick={addNote} className={`${buttonClass} border border-port-border`}>
              <MessageSquarePlus size={14} aria-hidden="true" /> Add note
            </button>
          </div>

          <details>
            <summary className="min-h-[44px] cursor-pointer text-sm">Notes and provenance · {(artifact.notes || []).length}</summary>
            {(artifact.notes || []).length === 0 && <p className="text-xs text-port-text-muted">No notes yet.</p>}
            <ul className="space-y-1.5">
              {[...(artifact.notes || [])].reverse().map((note) => (
                <li key={note.id} className={`text-xs rounded border border-port-border p-2 ${note.resolvedAt ? 'opacity-60' : ''}`}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {note.target && <Pill size="xs" tone="accent">{note.target}</Pill>}
                    <span className="text-port-text-muted">v{note.version} · {timeAgo(note.createdAt)}</span>
                    <input id={`${idPrefix}-resolved-${note.id}`} type="checkbox" className="ml-auto" checked={!!note.resolvedAt} disabled={busy}
                      onChange={(e) => ops.resolveNote(artifact.id, note.id, e.target.checked)} />
                    <label htmlFor={`${idPrefix}-resolved-${note.id}`} className="min-h-[44px] pointer-fine:sm:min-h-0 flex items-center">Resolved</label>
                  </div>
                  <p className="mt-1 break-words">{note.text}</p>
                </li>
              ))}
            </ul>
          </details>

          <details>
            <summary className="min-h-[44px] cursor-pointer text-sm">Version history · {(artifact.versions || []).length}</summary>
            <div role="group" aria-label="Version history">
              <ol className="space-y-1 text-xs">
                {[...(artifact.versions || [])].reverse().map((v) => (
                  <li key={v.version} className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => onVersionChange(v.version)}
                      aria-current={v.version === shown ? 'true' : undefined}
                      className={`min-h-[44px] pointer-fine:sm:min-h-0 ${v.version === shown ? 'text-port-accent' : 'text-port-text'}`}>
                      v{v.version} · {v.source === 'cast-and-sets' ? 'generated' : v.source} · {timeAgo(v.createdAt)}
                      {owner.versionReview && v.status && v.status !== 'pending' ? ` · ${v.status === 'approved' ? 'approved' : 'changes requested'}` : ''}
                      {v.missing ? ' · missing' : ''}
                    </button>
                    {canCompare && previous.get(v.version) !== null && (
                      <button type="button" onClick={() => onCompareChange(previous.get(v.version), v.version)}
                        className="text-port-accent min-h-[44px] pointer-fine:sm:min-h-0">
                        Compare v{v.version} with previous
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          </details>

          <div className="pt-2 border-t border-port-border">
            {confirmDelete ? (
              <InlineConfirmRow
                question={owner.removePrompt || 'Remove this file from the project?'}
                confirmText="Remove"
                cancelText="Cancel"
                confirmDisabled={busy}
                cancelDisabled={busy}
                autoFocus
                dismissOnEscape
                returnFocusRef={removeTriggerRef}
                onConfirm={() => ops.remove(artifact.id).then((res) => { if (res) onClose(); })}
                onCancel={() => setConfirmDelete(false)}
              />
            ) : (
              <button ref={removeTriggerRef} type="button" onClick={() => setConfirmDelete(true)} disabled={busy} className="flex items-center gap-1 text-xs text-port-error min-h-[44px] pointer-fine:sm:min-h-0">
                <Trash2 size={12} aria-hidden="true" /> Remove
              </button>
            )}
          </div>
        </aside>
      </div>
    </Drawer>
  );
}
