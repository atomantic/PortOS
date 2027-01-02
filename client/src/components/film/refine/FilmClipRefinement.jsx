/**
 * Film Edit clip (#25120): edit one saved clip take of a shot with the shared Edit clip form, or borrow only its
 * motion (#25205). The request is checked against the saved draft the options were read from; the result is filed
 * after the shot's takes.
 */
import { useId, useState } from 'react';
import { filmReferences } from '../render/filmReferences.js';
import ShotReferences from '../../shotStudio/ShotReferences.jsx';
import toast from '../../ui/Toast';
import ClipRefinementDrawer from '../../media/ClipRefinementDrawer.jsx';
import ClipRefinementForm from '../../media/ClipRefinementForm.jsx';
import FilmReferenceTake from './FilmReferenceTake.jsx';
import { getFilmClipRefinementOptions, previewFilmClipRefinement, queueFilmClipRefinement } from '../../../services/apiFilm.js';

/** The pictures an edit sends with the clip: the shot's stills, the film's cast, environment and object pictures, or any from the gallery. */
function EditReferences({ options, selected, limit, onChange, disabled, moodBoardId }) {
  const offers = options.map(({ id, label, role }) => ({ filename: id, name: label || id, role }));
  const picks = selected.map((id) => offers.find((offer) => offer.filename === id) ?? { filename: id, name: id });
  return (
    <ShotReferences references={filmReferences({
      label: `Image references (${selected.length}/${limit})`, picks: picks.length ? picks : null, autoText: 'None. Only the clip is sent.', resetLabel: 'Remove all',
      cast: { references: offers }, limit, moodBoardId, disabled, onSave: (list) => onChange((list ?? []).map((reference) => reference.filename)),
    })} />
  );
}

const USES = [['edit', 'Edit this clip'], ['motion', 'Borrow its motion']];

/**
 * `note` is the take's own note, where the edit starts. `initialUse` is 'edit' or 'motion'. `cut` names the adjoining shots for the motion
 * check: `{ shotId, previous, next, settings }`.
 */
export default function FilmClipRefinement({ workId, shotId, source, note = '', initialUse = 'edit', cut, moodBoardId = null, onClose }) {
  const fieldId = useId();
  const [use, setUse] = useState(initialUse);
  return (
    <ClipRefinementDrawer loadKey={JSON.stringify([workId, shotId, source])} onClose={onClose}
      load={() => getFilmClipRefinementOptions(workId, shotId, source, { silent: true })}>
      {(data) => {
        // Every request names the take and the saved draft the options came from.
        const withTake = (body) => ({ ...body, ...data.draft, source });
        return (
          <div className="space-y-4">
            <fieldset className="flex flex-wrap gap-4 text-sm">
              <legend className="font-medium">Use this clip to</legend>
              {USES.map(([id, label]) => (
                <label key={id} htmlFor={`${fieldId}-${id}`} className="flex min-h-11 items-center gap-2">
                  <input id={`${fieldId}-${id}`} type="radio" name={`${fieldId}-use`} checked={use === id} onChange={() => setUse(id)} />{label}
                </label>
              ))}
            </fieldset>
            {use === 'motion' ? <FilmReferenceTake workId={workId} shotId={shotId} source={source} cut={cut} /> : (
              <ClipRefinementForm data={data} initialPrompt={note}
                onPreview={(body) => previewFilmClipRefinement(workId, shotId, withTake(body), { silent: true })}
                onSubmit={(body) => queueFilmClipRefinement(workId, shotId, withTake(body), { silent: true })}
                onQueued={() => { toast.success('Clip edit queued. The result will be added to this shot as a new take.'); onClose(); }}
                renderReferences={(props) => <EditReferences options={data.references} moodBoardId={moodBoardId} {...props} />} />
            )}
          </div>
        );
      }}
    </ClipRefinementDrawer>
  );
}
