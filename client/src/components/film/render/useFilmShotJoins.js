// The clip form's one-tap frame actions: end on the next shot's opening picture, and trade start and end.

import { FILM_LAYOUT_JOIN_REFUSAL } from '../../../../../server/lib/film/shotFrames.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { setFilmEndFrameFromNextShot, tradeFilmShotFrames } from '../../../services/apiFilm';
import toast from '../../ui/Toast';

/** `{ joins, joining }`: the actions, and whether one is saving. `onTraded(filename)` gets the still the clip starts on now. */
export function useFilmShotJoins({ workId, shot, revision, startStill, endFrame, disabled, onSaved, onTraded }) {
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
  const joining = taking || trading;
  const layout = shot.takes.some((take) => take.rehearsal && take.filename === startStill);
  const held = disabled || joining || !startStill || layout;
  return {
    joining,
    joins: [
      {
        id: 'from-next', label: taking ? 'Taking the frame…' : 'End frame from next shot', busy: taking, disabled: held, onClick: fromNext,
        title: layout ? FILM_LAYOUT_JOIN_REFUSAL : 'Save the first picture the next shot shows as a still and end this clip on it.',
      },
      endFrame && {
        id: 'trade', label: trading ? 'Trading…' : 'Trade start and end', busy: trading, disabled: held || endFrame === startStill, onClick: trade,
        title: layout ? FILM_LAYOUT_JOIN_REFUSAL : undefined,
      },
    ],
  };
}
