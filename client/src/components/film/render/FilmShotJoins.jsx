// The clip form's one-tap frame actions: end on the next shot's opening picture, trade start and end, and use the start frame for layout only.

import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { setFilmEndFrameFromNextShot, tradeFilmShotFrames } from '../../../services/apiFilm';
import toast from '../../ui/Toast';

export default function FilmShotJoins({ workId, shot, revision, startStill, endFrame, disabled, onSaved, onTraded, grok, layout, layoutSkipped, onLayout }) {
  // Both actions change the script and the shot settings, so they send what is on screen and apply both.
  const save = async (action, extra, message) => {
    const base = { id: revision.id, contentHash: revision.contentHash };
    const done = await action(workId, shot.sceneId, {
      draftVersionId: base.id, expectedContentHash: base.contentHash, expectedFinishingRevision: revision.finishing?.revision ?? null, ...extra,
    }, { silent: true });
    onSaved(done.work, base, { finishing: true });
    toast.success(message);
    return done;
  };
  const [fromNext, taking] = useAsyncAction(
    () => save(setFilmEndFrameFromNextShot, {}, `Shot ${shot.sceneId} now ends on the next shot's first frame`),
    { errorMessage: 'Could not take the next shot\'s frame' },
  );
  const [trade, trading] = useAsyncAction(async () => {
    const done = await save(tradeFilmShotFrames, { startStill }, 'Traded the start and end frames');
    onTraded(done.filename);
  }, { errorMessage: 'Could not trade the frames' });
  const busy = disabled || taking || trading;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn" disabled={busy || !startStill} onClick={fromNext}
          title="Save the first picture the next shot shows as a still and end this clip on it.">
          {taking ? 'Taking the frame…' : 'End frame from next shot'}
        </button>
        {endFrame && (
          <button type="button" className="port-studio-btn" disabled={busy || !startStill || endFrame === startStill} onClick={trade}>
            {trading ? 'Trading…' : 'Trade start and end'}
          </button>
        )}
      </div>
      {(grok || layout) && (
        <label className="flex min-h-7 items-start gap-1.5 text-port-text-muted pointer-coarse:min-h-11">
          <input type="checkbox" checked={layout} disabled={busy} onChange={(event) => onLayout(event.target.checked)} />
          <span>Start frame for layout only (the clip references lead, and the clip may not open on it exactly)</span>
        </label>
      )}
      {layout && layoutSkipped && <p role="status" className="text-port-warning">The clip starts on the start frame. {layoutSkipped}.</p>}
    </div>
  );
}
