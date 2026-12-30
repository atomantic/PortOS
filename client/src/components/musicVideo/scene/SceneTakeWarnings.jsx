import { currentPlateEvidence, renderQualityAcknowledged } from '../../../../../server/lib/musicVideo/musicVideoPlateEvidence.js';
import { Loader2 } from '../../icons';
import { takeVerdict, TakeVerdictBadge, TakeVerdictIssues } from '../../shotStudio/TakeVerdict.jsx';
import { takeControl, takeProvenance } from '../../../lib/musicVideoTakes.js';

/**
 * Short verdict of a frame take's current plate check, or null when no check has
 * run for this image and shot as they are now: an unchecked take wears no badge.
 * `issues` are the other checks that did not pass, to show when the badge is opened.
 */
export function plateVerdict(scene, take, project = null) {
  if (!scene) return null;
  const evidence = currentPlateEvidence(scene, take, project);
  if (!evidence) return null;
  // A failed render-quality check has its own line and acknowledgement on the take card.
  const issues = evidence.checks.filter((check) => check.status !== 'pass' && !(check.id === 'render-quality' && check.status === 'fail'));
  return takeVerdict(evidence.verdict, issues);
}

export function SceneTakeVerdict({ take, name, verdict, verdictOpen, onToggle }) {
  if (!verdict) return null;
  return <TakeVerdictBadge name={name} title={take.originalName || takeProvenance(take)} verdict={verdict} open={verdictOpen} onToggle={onToggle} />;
}

export { TakeVerdictIssues as SceneTakeVerdictIssues };

export default function SceneTakeWarnings({ scene, take, name, project, frameTake, isSelected, onReview, busy, saving }) {
  const savingAcknowledge = Boolean(take.takeId && saving?.has(takeControl.acknowledge(scene, take)));
  const savingConfirm = Boolean(take.takeId && saving?.has(takeControl.confirm(scene, take)));
  const savingAccept = Boolean(take.takeId && saving?.has(takeControl.acceptCharacters(scene, take)));
  return (
    <>
      {frameTake && currentPlateEvidence(scene, take, project)?.checks.filter((check) => check.id === 'render-quality' && check.status === 'fail').map((check) => (
        <div key={check.id} className="space-y-1 text-xs text-port-warning">
          <p className="break-words">Rendering defect: {check.note}</p>
          {renderQualityAcknowledged(scene, take, project) ? <p>Explicitly acknowledged for this image.</p> : onReview && take.takeId && (
            <button type="button" disabled={busy || savingAcknowledge} aria-label={`${savingAcknowledge ? 'Saving…' : 'Acknowledge rendering defect'} for ${name.toLowerCase()}`} className="inline-flex min-h-11 items-center gap-1 rounded border border-port-warning px-2 py-1 disabled:opacity-50"
              onClick={() => onReview(take, { acknowledgeRenderQuality: { basis: take.plateEvidence.basis, note: check.note } })}>
              {savingAcknowledge && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
              {savingAcknowledge ? 'Saving…' : 'Acknowledge rendering defect'}
            </button>
          )}
        </div>
      ))}
      {frameTake && isSelected && take.dependencyState?.status === 'stale' && onReview && take.takeId && (
        <div className="space-y-1 text-xs text-port-warning">
          <p className="break-words">Made for an earlier version of this shot{take.dependencyState.reasons?.length ? `: ${take.dependencyState.reasons.join(' · ')}` : ''}</p>
          <button type="button" disabled={busy || savingConfirm} className="inline-flex min-h-11 items-center gap-1 rounded border border-port-warning px-2 py-1 disabled:opacity-50"
            aria-label={`${savingConfirm ? 'Saving…' : 'Still matches'} for ${name.toLowerCase()}`}
            title="Keep this picture: record that it matches the shot as it now reads, so the clips made from it can render"
            onClick={() => onReview(take, { confirmFrame: true })}>
            {savingConfirm && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
            {savingConfirm ? 'Saving…' : 'Still matches'}
          </button>
        </div>
      )}
      {/* #16473: advice only. The take stays usable; "Still matches" keeps it for these references. */}
      {isSelected && take.characterReferenceState && (
        <div className="space-y-1 text-xs text-port-warning" data-testid="older-character-reference">
          <p className="break-words">{take.characterReferenceState.reasons.join(' · ')}</p>
          {onReview && take.takeId && (
            <button type="button" disabled={busy || savingAccept} className="inline-flex min-h-11 items-center gap-1 rounded border border-port-warning px-2 py-1 disabled:opacity-50"
              aria-label={`${savingAccept ? 'Saving…' : 'Still matches the character references'} for ${name.toLowerCase()}`}
              title="Keep this take: record that it still matches the current character references. A later change to them warns again."
              onClick={() => onReview(take, { acceptCharacterReferences: { revision: take.characterReferenceState.revision } })}>
              {savingAccept && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
              {savingAccept ? 'Saving…' : 'Still matches'}
            </button>
          )}
        </div>
      )}
    </>
  );
}
