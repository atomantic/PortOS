import { useState } from 'react';
import { CheckCircle2, Eye, Play, RotateCcw, SkipForward, Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import CastAndSetsDirectionEditor from './CastAndSetsDirectionEditor.jsx';
import { REBUILD_TITLE } from './CastAndSetsBanners.jsx';
import { bareButtonClass as buttonClass } from '../controlClasses.js';
import { formatCount } from '../../../lib/formatters';
import { sheetRegenerateCounts } from './castAndSetsRegenerate.js';

export default function CastAndSetsActionBar({
  project, stage, busy, working, feedbackPending, queuedImages, staleText, approvalBlockedReason = null, sheetActions, onEditDirection, onEditDirectionText,
}) {
  const { onOpenSheet, onRegenerate, onApprove, onResume, onRebuild, onDiscard, onSkip } = sheetActions;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const sheet = stage.artifactId ? (project.devArtifacts || []).find((a) => a.id === stage.artifactId && !a.deleted) : null;
  // Saved words keep the revision, so the draft also resets when the direction itself changes.
  const directionKey = `${stage.revision}:${JSON.stringify(stage.direction)}`;
  const counts = sheetRegenerateCounts(stage);
  const openNotes = (sheet?.notes || []).filter((n) => !n.resolvedAt).length;
  // A plain Regenerate also folds in the open art-stage production review notes (castAndSetsActions.regenerateCastAndSets), turning it into a direction rewrite.
  const reviewNotes = (project.productionReview?.feedback || []).filter((n) => n.stage === 'art' && !n.resolvedAt);
  return (
    <div className="flex flex-wrap gap-2">
      {sheet && (
        <button type="button" onClick={() => onOpenSheet(sheet.id)} className={`${buttonClass} border border-port-border`}>
          <Eye size={14} aria-hidden="true" /> Open sheet{feedbackPending ? ' (previous revision)' : ''}{openNotes ? ` (${openNotes} note${openNotes === 1 ? '' : 's'})` : ''}
        </button>
      )}
      {stage.status === 'review' && !feedbackPending && (
        <>
          {confirmRegenerate ? (
            <ConfirmButtonPair prompt={reviewNotes.length ? `Applies ${formatCount(reviewNotes.length)} open art review note${reviewNotes.length === 1 ? '' : 's'}: the direction is revised and the images it touches re-render.` : openNotes ? 'Re-renders the images your notes touch.' : `Re-renders ${formatCount(counts.rerender)} image${counts.rerender === 1 ? '' : 's'}. Keeps ${formatCount(counts.kept)} you edited or chose.`}
              confirmText="Regenerate" tone="warning" busy={busy} responsiveTouchTargets ariaLabel="Regenerate Cast & Sets" confirmAriaLabel="Confirm regenerate"
              onConfirm={() => { setConfirmRegenerate(false); onRegenerate(); }} onCancel={() => setConfirmRegenerate(false)} />
          ) : (
            <button type="button" disabled={busy} onClick={() => setConfirmRegenerate(true)}
              title={reviewNotes.length ? `Also applies the open art review notes: ${reviewNotes.map((n) => n.text).join('; ')}` : openNotes ? 'Re-render what your notes touch' : 'Re-render every image you have not edited or chosen — or add a note on the sheet to change just one'}
              className={`${buttonClass} border border-port-border`}>
              <RotateCcw size={14} aria-hidden="true" /> {reviewNotes.length ? `Regenerate with review notes (${reviewNotes.length})` : openNotes ? 'Regenerate with notes' : 'Regenerate'}
            </button>
          )}
          {onEditDirection && stage.direction && (
            <CastAndSetsDirectionEditor key={directionKey} project={project} direction={stage.direction} busy={busy} onSave={onEditDirection} onSaveWords={onEditDirectionText} />
          )}
          <button type="button" disabled={busy || !!approvalBlockedReason} onClick={onApprove} aria-describedby={approvalBlockedReason ? 'cast-sets-approve-blocked' : undefined}
            className={`${buttonClass} bg-port-accent text-port-on-accent`}>
            <CheckCircle2 size={14} aria-hidden="true" /> Approve &amp; continue
          </button>
          {approvalBlockedReason && <p id="cast-sets-approve-blocked" className="basis-full text-xs text-port-warning">{approvalBlockedReason}</p>}
        </>
      )}
      {stage.status === 'approved' && !feedbackPending && onEditDirectionText && stage.direction && (
        <CastAndSetsDirectionEditor key={directionKey} project={project} direction={stage.direction} busy={busy} onSave={onEditDirection} onSaveWords={onEditDirectionText} wordsOnly />
      )}
      {(stage.interrupted || stage.status === 'failed') && (
        <button type="button" disabled={busy} onClick={onResume} className={`${buttonClass} border border-port-border`}>
          <Play size={14} aria-hidden="true" /> {queuedImages ? 'Check jobs & prepare plan' : 'Resume'}
        </button>
      )}
      {/* A stale approval offers Rebuild beside Keep approved, under the stale note. */}
      {onRebuild && ['approved', 'skipped'].includes(stage.status) && !staleText && (
        <button type="button" disabled={busy} onClick={onRebuild} title={REBUILD_TITLE}
          className={`${buttonClass} border border-port-border`}>
          <RotateCcw size={14} aria-hidden="true" /> Rebuild
        </button>
      )}
      {onDiscard && !working && stage.status !== 'approved' && (confirmDiscard ? (
        <ConfirmButtonPair prompt={feedbackPending ? 'Clear this check-in and its saved feedback? Images stay in the gallery.' : 'Clear every cast and set image from this check-in?'} confirmText="Start over" busy={busy} responsiveTouchTargets
          ariaLabel="Start Cast & Sets over" confirmAriaLabel="Start Cast & Sets over" onConfirm={async () => { if (await onDiscard()) setConfirmDiscard(false); }} onCancel={() => setConfirmDiscard(false)} />
      ) : (
        <button type="button" disabled={busy} onClick={() => setConfirmDiscard(true)}
          title="Clear this check-in so you can set up the story and guides first; the images stay in your gallery"
          className={`${buttonClass} border border-port-border`}>
          <Trash2 size={14} aria-hidden="true" /> Start over
        </button>
      ))}
      {!working && !feedbackPending && !['approved', 'skipped'].includes(stage.status) && (
        <button type="button" disabled={busy} onClick={onSkip} className={`${buttonClass} text-port-text-muted`}>
          <SkipForward size={14} aria-hidden="true" /> Skip check-in
        </button>
      )}
    </div>
  );
}
