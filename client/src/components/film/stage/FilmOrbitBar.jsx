// Under the Stage's orbit view: the button that keeps the view as the shot's camera, and a line about what can be done there or why not.

import { Camera } from '../../icons';

/** `view` is the `keepView` of useStageBlocking.js. */
export default function FilmOrbitBar({ view: { blocked, tip, affects, note, onKeep } }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-port-border/60 px-2.5 py-1">
      <button type="button" className="port-studio-btn" disabled={Boolean(blocked)} title={blocked ?? tip} aria-describedby="film-orbit-note" onClick={onKeep}>
        <Camera size={12} aria-hidden="true" />Use this view as the camera
      </button>
      <p id="film-orbit-note" role="status" className={`min-w-0 flex-1 basis-40 text-[11px] ${note || blocked ? 'text-port-text' : 'text-port-text-muted'}`}>
        {note ?? blocked ?? (affects ? tip : 'Drag a person to move them at the playhead.')}
      </p>
    </div>
  );
}
