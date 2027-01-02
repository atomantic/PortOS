// Directing in the Stage's orbit view: drag people to their marks and keep the view as the shot's camera, both at the playhead.

import { useRef, useState } from 'react';
import { filmPrevizInstanceNames, keyFilmBlocking } from '../../../../../server/lib/film/filmPreviz.js';
import { filmShotLabel } from '../filmShotLabel.js';
import { cameraFromView, keepView, keepViewState, markNote, markPosition, moveRefusal } from './stageBlocking.js';

/**
 * `previz` is the slot of useFilmPreviz, `at` the playhead as a fraction of `shot`, and `lensAt()` the lens the shot has there.
 * `onSelect()` runs when a person is clicked, and `onKept()` once a view was kept. Returns `orbitRef` and `actorHandle` for
 * PrevizCanvas, `keepView` for FilmOrbitBar, and `selected`, `{ id }` of the person picked last: a new object for every pick.
 */
export default function useStageBlocking({ shot, previz, available, at, playing, lensAt, onSelect, onKept }) {
  const orbitRef = useRef(null);
  const [selected, setSelected] = useState(null);
  const [last, setLast] = useState(null);
  const blocking = shot ? previz.previz.shots[shot.sceneId] : undefined;
  const names = filmPrevizInstanceNames(previz.previz.cast);
  const now = { available, playing, names };
  // A note is about this moment of the film. The clock moves `at` on while the film plays, so then only that counts.
  const moment = playing ? 'playing' : `${shot?.sceneId}:${at}:${available}`;
  const say = (note) => setLast({ ...note, moment });
  const note = last?.moment !== moment ? null : last.text ?? markNote(blocking, last.movedId, at, names[last.movedId]);
  const patch = (transform, step) => previz.commit((current) => {
    const entry = current.shots[shot.sceneId];
    return entry ? { ...current, shots: { ...current.shots, [shot.sceneId]: transform(entry) } } : current;
  }, step);

  const keep = () => {
    const view = orbitRef.current?.getView();
    const camera = view && cameraFromView(view, lensAt());
    if (!camera) {
      say({ text: view ? 'This view is too far from the set to keep. Move closer.' : 'The 3D view is not ready yet.' });
      return;
    }
    // The picture that shows now is the answer. A message with Undo only says what else went with it.
    const aim = names[blocking.aimId];
    patch((entry) => keepView(entry, at, camera), {
      label: `Use this view as the camera of shot ${filmShotLabel(shot)}${aim ? ` and stop keeping ${aim} in frame` : ''}`, announce: Boolean(aim),
    });
    onKept();
  };

  return {
    orbitRef,
    selected,
    actorHandle: {
      selectedId: selected?.id,
      onSelect: (id) => {
        setSelected({ id });
        setLast(null);
        onSelect();
      },
      onGrab: (id) => {
        const refusal = moveRefusal(blocking, id, at, now);
        setSelected({ id });
        setLast(null);
        if (refusal) say({ text: refusal });
        return !refusal;
      },
      onMove: (id, position) => {
        say({ movedId: id });
        patch((entry) => keyFilmBlocking(entry, id, at, { position: markPosition(position) }), { label: `Move ${names[id]}` });
      },
    },
    keepView: { ...keepViewState(blocking, at, now), note, onKeep: keep },
  };
}
