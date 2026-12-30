// A silent looping clip made on this machine from the shot's stills and any other saved picture, filed as another take.

import { useCallback, useId, useMemo, useState } from 'react';
import { FRAME_LOOP_FPS, FRAME_LOOP_FRAMES, FRAME_LOOP_HOLD_FRAMES, loopSequence } from '../../../../../server/lib/film/frameLoop.js';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { createFilmFrameLoop } from '../../../services/apiFilm';
import ImageEffectStill from '../../musicVideo/ImageEffectStill.jsx';
import PhotoSequenceForm from '../../shotStudio/PhotoSequenceForm.jsx';
import toast from '../../ui/Toast';

const clock = () => performance.now() / 1000;

export default function FilmFrameLoop({ workId, shot, revision, moodBoardId = null, blocked = null, onSaved, onClose }) {
  const idPrefix = useId();
  const stills = shot.takes.filter((take) => !take.video && take.review !== 'rejected');
  const [sequence, setSequence] = useState(() => ({
    imageIds: stills.slice(0, FRAME_LOOP_FRAMES.max).map((take) => take.filename), intervalFrames: FRAME_LOOP_HOLD_FRAMES.default,
  }));
  const [pingPong, setPingPong] = useState(false);
  // Pictures that are not in the gallery load from the reference store, where catalog sheets are.
  const [stored, setStored] = useState(() => new Set());
  const imageUrl = useCallback((id) => `/data/${stored.has(id) ? 'image-refs' : 'images'}/${encodeURIComponent(id)}`, [stored]);
  const onImageError = (id) => {
    if (stored.has(id)) return false;
    setStored((current) => new Set(current).add(id));
    return true;
  };
  const { imageIds: frames, intervalFrames, overlapFrames = 0, layouts = [] } = sequence;
  const enough = frames.length >= FRAME_LOOP_FRAMES.min;
  const preview = useMemo(() => loopSequence({ ...sequence, frames: sequence.imageIds, hold: sequence.intervalFrames, pingPong }), [sequence, pingPong]);

  const [make, making] = useAsyncAction(async () => {
    const base = { id: revision.id, contentHash: revision.contentHash };
    const done = await createFilmFrameLoop(workId, shot.sceneId, {
      draftVersionId: base.id, expectedContentHash: base.contentHash, frames, holdSec: intervalFrames / FRAME_LOOP_FPS, pingPong,
      ...(preview.stacked ? { overlapFrames, layouts: frames.map((_, index) => layouts[index] ?? null) } : {}),
    }, { silent: true });
    onSaved?.(done.work, base);
    toast.success(`Added the loop to shot ${shot.sceneId}`);
    onClose();
  }, { errorMessage: 'Could not make the loop' });

  return (
    <div className="min-w-0 space-y-2 text-xs">
      <p className="text-port-text-muted">Made on this machine at no charge, with no sound. The loop runs for the whole shot.</p>
      {enough && (
        <div role="img" aria-label="Loop preview" className="mx-auto max-w-full overflow-hidden rounded bg-black"
          style={{ aspectRatio: frameRatio(revision?.finishing?.frame?.aspect), width: `${12 * frameRatio(revision?.finishing?.frame?.aspect)}rem` }}>
          <ImageEffectStill sequence={preview} startSec={0} time={0} playing getTime={clock} fps={FRAME_LOOP_FPS} imageUrl={imageUrl} />
        </div>
      )}
      <PhotoSequenceForm sequence={sequence} onChange={(patch) => setSequence((current) => ({ ...current, ...patch }))} fieldId={(name) => `${idPrefix}-${name}`}
        disabled={making} fps={FRAME_LOOP_FPS} limit={FRAME_LOOP_FRAMES.max} offers={stills} moodBoardId={moodBoardId} imageUrl={imageUrl} onImageError={onImageError} />
      <label className="flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11">
        <input type="checkbox" checked={pingPong} disabled={making} onChange={(event) => setPingPong(event.target.checked)} /> Back and forth
      </label>
      {!enough && <p className="text-port-text-muted">A loop needs two pictures.</p>}
      {blocked && <p className="text-port-text-muted">{blocked}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={making || !enough || Boolean(blocked)} onClick={make}>
          {making ? 'Making the loop…' : 'Make loop'}
        </button>
        <button type="button" className="port-studio-btn" disabled={making} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
