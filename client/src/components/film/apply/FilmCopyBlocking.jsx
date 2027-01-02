// "Copy to other shots": the director ticks the shots that get one shot's 3D blocking (people and set, camera or both), in one
// save and one undo step.

import { useMemo, useState } from 'react';
import { plural } from '../../../lib/formatters.js';
import { filmPrevizCopyRefusal } from '../../../../../server/lib/film/filmPreviz.js';
import Drawer from '../../Drawer.jsx';
import { filmShotLabel } from '../filmShotLabel.js';
import { CHECK_ROW, FilmShotChecklist, useFilmShotChecklist } from './FilmShotChecklist.jsx';

const PARTS = [
  { id: 'people', label: 'People and set', words: 'The set, who is in the shot, their marks, poses, eyelines and who is in frame.' },
  { id: 'camera', label: 'Camera', words: 'The saved camera, camera keys, point of view and the person kept in frame.' },
];
// What the copy does to the part of a shot that is not copied, or cannot take all of the copied part.
const RULES = {
  people: 'Each shot keeps its own camera. Its saved camera goes back to Default where the set changes, and its point of view or person kept in frame is cleared where that person is not in the copy. Camera keys stay where they are, so check them where the set changes.',
  camera: 'A shot takes the saved camera only if it is on the same set, and the point of view or person kept in frame only if that person is in it. Camera keys are copied as they are. Shots without blocking are left out.',
};

/** `source` is the shot to copy from and `others` the shots that can get it. `onCopy(ids, { people, camera })` saves the copy. */
export default function FilmCopyBlocking({ source, others, previz, onCopy, onClose }) {
  const [what, setWhat] = useState({ people: true, camera: false });
  const checklist = useFilmShotChecklist(others);
  const { ticked, hidden } = checklist;
  const ids = useMemo(() => ticked.map(({ sceneId }) => sceneId), [ticked]);
  const blocked = ids.filter((id) => Object.hasOwn(previz.shots, id)).length;
  const count = what.people ? ids.length : what.camera ? blocked : 0;
  const refusal = useMemo(() => filmPrevizCopyRefusal(previz, source.sceneId, ids, what), [previz, source.sceneId, ids, what]);
  const rule = what.people && !what.camera ? RULES.people : what.camera && !what.people ? RULES.camera : null;
  const copy = () => {
    onCopy(ids, what);
    onClose();
  };

  return (
    <Drawer open onClose={onClose} title="Copy blocking to other shots" subtitle={`From shot ${filmShotLabel(source)}`} footer={(
      <div className="flex flex-wrap items-center justify-end gap-2">
        <p role="status" className="min-w-0 flex-1 basis-40 text-xs text-port-text-muted">
          {ids.length && (what.people || what.camera)
            ? `${blocked} of the chosen shots already ${blocked === 1 ? 'has' : 'have'} blocking that will be replaced.` : 'Tick what to copy and the shots.'}
          {hidden > 0 && ` The filter hides ${plural(hidden, 'ticked shot')}.`}
        </p>
        <button type="button" className="port-btn port-btn-primary" disabled={!count || Boolean(refusal)} onClick={copy}>Copy to {plural(count, 'shot')}</button>
        {refusal && <p role="alert" className="w-full text-xs text-port-warning">{refusal}</p>}
      </div>
    )}>
      <fieldset className="min-w-0">
        <legend className="text-sm font-medium">What to copy</legend>
        <p className="text-[11px] text-port-text-muted">A shot of another length plays the same movement over its own length.</p>
        {PARTS.map((part) => (
          <label key={part.id} className={CHECK_ROW}>
            <input type="checkbox" checked={what[part.id]} onChange={(event) => setWhat((current) => ({ ...current, [part.id]: event.target.checked }))} />
            <span className="min-w-0 break-words"><strong className="font-medium">{part.label}</strong>{' '}
              <span className="text-port-text-muted">{part.words}</span>
            </span>
          </label>
        ))}
        {rule && <p className="text-[11px] text-port-warning">{rule}</p>}
      </fieldset>
      <FilmShotChecklist source={source} checklist={checklist} />
    </Drawer>
  );
}
