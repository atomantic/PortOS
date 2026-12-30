// A silent looping clip made from the shot's own stills on this machine, filed as another take.

import { useEffect, useId, useState } from 'react';
import { FRAME_LOOP_FRAMES, FRAME_LOOP_HOLD_SEC, loopCycle } from '../../../../../server/lib/film/frameLoop.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { createFilmFrameLoop } from '../../../services/apiFilm';
import MediaImage from '../../MediaImage';
import toast from '../../ui/Toast';

function LoopPreview({ frames, holdSec }) {
  const [at, setAt] = useState(0);
  useEffect(() => {
    // biome-ignore lint/plugin/lint-no-view-interval: Turns the loop preview's own pictures; no I/O.
    const timer = setInterval(() => setAt((index) => index + 1), holdSec * 1000);
    return () => clearInterval(timer);
  }, [holdSec]);
  return <img src={frames[at % frames.length].src} alt="Loop preview" className="max-h-48 w-full rounded bg-black object-contain" />;
}

export default function FilmFrameLoop({ workId, shot, revision, blocked = null, onSaved, onClose }) {
  const idPrefix = useId();
  const stills = shot.takes.filter((take) => !take.video && take.review !== 'rejected');
  const [picked, setPicked] = useState(() => stills.slice(0, FRAME_LOOP_FRAMES.max).map((take) => take.filename));
  const [holdText, setHoldText] = useState(String(FRAME_LOOP_HOLD_SEC.default));
  const [pingPong, setPingPong] = useState(false);
  const frames = picked.map((filename) => stills.find((take) => take.filename === filename)).filter(Boolean);
  const holdSec = Number(holdText);
  const validHold = holdText.trim() !== '' && holdSec >= FRAME_LOOP_HOLD_SEC.min && holdSec <= FRAME_LOOP_HOLD_SEC.max;
  const enough = frames.length >= FRAME_LOOP_FRAMES.min;
  const toggle = (filename) => setPicked((current) => (current.includes(filename) ? current.filter((item) => item !== filename) : [...current, filename]));

  const [make, making] = useAsyncAction(async () => {
    const base = { id: revision.id, contentHash: revision.contentHash };
    const done = await createFilmFrameLoop(workId, shot.sceneId, {
      draftVersionId: base.id, expectedContentHash: base.contentHash, frames: frames.map((take) => take.filename), holdSec, pingPong,
    }, { silent: true });
    onSaved?.(done.work, base);
    toast.success(`Added the loop to shot ${shot.sceneId}`);
    onClose();
  }, { errorMessage: 'Could not make the loop' });

  if (stills.length < FRAME_LOOP_FRAMES.min) {
    return <p className="text-xs text-port-text-muted">A loop needs two frames. Render or attach another still for this shot first.</p>;
  }
  return (
    <div className="min-w-0 space-y-2 text-xs">
      <p className="text-port-text-muted">Tap frames in the order they play. The loop is made on this machine at no charge and has no sound.</p>
      <ul aria-label="Loop frames" className="grid grid-cols-4 gap-1.5 @3xl:grid-cols-6">
        {stills.map((take) => {
          const order = picked.indexOf(take.filename);
          return (
            <li key={take.filename} className="min-w-0">
              <button type="button" aria-pressed={order >= 0} aria-label={`${take.name || take.filename}${order >= 0 ? `, frame ${order + 1}` : ''}`}
                disabled={making || (order < 0 && frames.length >= FRAME_LOOP_FRAMES.max)} onClick={() => toggle(take.filename)}
                className="relative block w-full overflow-hidden rounded border border-port-border bg-black aria-pressed:border-port-accent disabled:opacity-50">
                <MediaImage thumbnail src={take.src} alt="" loading="lazy" className="aspect-video w-full object-contain" />
                {order >= 0 && <span aria-hidden="true" className="absolute left-0 top-0 rounded-br bg-port-accent px-1 text-[10px] text-port-on-accent">{order + 1}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {enough && validHold && <LoopPreview frames={loopCycle(frames, pingPong)} holdSec={holdSec} />}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <label className="flex items-center gap-1.5" htmlFor={`${idPrefix}-hold`}>Seconds per frame
          <input id={`${idPrefix}-hold`} type="number" inputMode="decimal" step="0.05" min={FRAME_LOOP_HOLD_SEC.min} max={FRAME_LOOP_HOLD_SEC.max} value={holdText}
            aria-invalid={!validHold} onChange={(event) => setHoldText(event.target.value)}
            className="w-20 rounded border border-port-border bg-port-bg px-2 py-1 text-port-text pointer-coarse:min-h-11" />
        </label>
        <label className="flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11">
          <input type="checkbox" checked={pingPong} onChange={(event) => setPingPong(event.target.checked)} /> Back and forth
        </label>
      </div>
      {!validHold && <p role="alert" className="text-port-error">Use {FRAME_LOOP_HOLD_SEC.min} to {FRAME_LOOP_HOLD_SEC.max} seconds per frame.</p>}
      {blocked && <p className="text-port-text-muted">{blocked}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={making || !enough || !validHold || Boolean(blocked)} onClick={make}>
          {making ? 'Making the loop…' : 'Make loop'}
        </button>
        <button type="button" className="port-studio-btn" disabled={making} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
