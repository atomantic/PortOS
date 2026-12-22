/**
 * Film Refine clip (#25120): edit one saved clip take of a shot with the shared Refine clip form, or borrow only its
 * motion (#25205). The request is checked against the saved draft the options were read from; the result is filed
 * after the shot's takes.
 */
import { useId, useState } from 'react';
import toast from '../../ui/Toast';
import ClipRefinementDrawer from '../../media/ClipRefinementDrawer.jsx';
import ClipRefinementForm from '../../media/ClipRefinementForm.jsx';
import FilmReferenceTake from './FilmReferenceTake.jsx';
import { getFilmClipRefinementOptions, previewFilmClipRefinement, queueFilmClipRefinement } from '../../../services/apiFilm.js';

function StillReferences({ options, selected, limit, onChange, disabled }) {
  const fieldId = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="font-medium">Image references ({selected.length}/{limit})</legend>
      {!options.length && <p className="text-xs text-port-text-muted">This shot has no saved stills to send.</p>}
      {options.map((ref, index) => {
        const checked = selected.includes(ref.id);
        return (
          <label key={ref.id} htmlFor={`${fieldId}-${index}`} className="flex min-h-11 items-center gap-2">
            <input id={`${fieldId}-${index}`} type="checkbox" checked={checked} disabled={disabled || (!checked && selected.length >= limit)}
              onChange={() => onChange(checked ? selected.filter((id) => id !== ref.id) : [...selected, ref.id])} />
            <img src={`/data/images/${encodeURIComponent(ref.imageId)}`} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
            <span className="min-w-0 break-words">{ref.label || ref.id}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

const USES = [['edit', 'Edit this clip'], ['motion', 'Borrow its motion']];

/** `cut` names the adjoining shots for the motion check: `{ shotId, previous, next, settings }`. */
export default function FilmClipRefinement({ workId, shotId, source, cut, onClose }) {
  const fieldId = useId();
  const [use, setUse] = useState('edit');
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
              <ClipRefinementForm data={data}
                onPreview={(body) => previewFilmClipRefinement(workId, shotId, withTake(body), { silent: true })}
                onSubmit={(body) => queueFilmClipRefinement(workId, shotId, withTake(body), { silent: true })}
                onQueued={() => { toast.success('Clip refinement queued. The result will be added to this shot as a new take.'); onClose(); }}
                renderReferences={(props) => <StillReferences options={data.references} {...props} />} />
            )}
          </div>
        );
      }}
    </ClipRefinementDrawer>
  );
}
