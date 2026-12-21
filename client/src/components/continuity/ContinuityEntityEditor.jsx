import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useId, useState } from 'react';
import { uuidv4 } from '../../lib/uuid.js';
import GalleryImagePicker from '../imageGen/GalleryImagePicker.jsx';
import MediaImage from '../MediaImage';

const DESCRIPTION_LIMIT = 2000;

export const CONTINUITY_TYPES = {
  prop: 'Prop',
  rig_or_wardrobe: 'Rig or wardrobe',
  spatial_lock: 'Spatial lock',
  state_transition: 'State transition',
};

export const continuityButton = 'rounded border border-port-border px-2 py-1 hover:bg-port-card disabled:opacity-50';
export const continuityInput = 'w-full rounded border border-port-border bg-port-bg p-2';

// A body's own side stays put when the camera reverses; a screen side is a side of the frame.
export const CONTINUITY_SIDES = {
  'anatomical:left': "Subject's own left (anatomical)",
  'anatomical:right': "Subject's own right (anatomical)",
  'screen:left': 'Screen left',
  'screen:right': 'Screen right',
};
const sideKey = side => (side ? `${side.frame}:${side.value}` : '');
const sideOf = key => {
  if (!key) return null;
  const [frame, value] = key.split(':');
  return { frame, value };
};

const emptyDetails = { description: '', dimensions: '', negatives: [], referenceImages: [], side: null };

export function continuityDetails(entity) {
  const { description, dimensions, negatives, referenceImages, side = null } = entity;
  return { description, dimensions, negatives, referenceImages, side };
}

/** The saved entity as the entity input it was authored from. */
export const entityInput = entity => ({
  ...continuityDetails(entity), name: entity.name, type: entity.type, status: entity.status ?? 'accepted',
});

export function ContinuityDetailsView({ details }) {
  return <div className="space-y-2 text-sm">
    <p className="whitespace-pre-wrap break-words">{details.description}</p>
    {details.dimensions && <p>Dimensions {details.dimensions}</p>}
    {details.side && <p>Side: {CONTINUITY_SIDES[sideKey(details.side)]}</p>}
    {details.negatives.length > 0 && <ul className="list-disc space-y-1 pl-5">
      {details.negatives.map(({ id, text }) => <li key={id} className="break-words">{text}</li>)}
    </ul>}
    {details.referenceImages.length > 0 && <div className="flex flex-wrap gap-2">
      {details.referenceImages.map(filename => <MediaImage key={filename} thumbnail loading="lazy" src={`/data/images/${encodeURIComponent(filename)}`}
        alt={filename} className="h-20 max-w-full rounded object-contain" />)}
    </div>}
  </div>;
}

export default function ContinuityEntityEditor({ initial, override = false, allowUniverse, affectedShots = [], onSubmit, onCancel, saving }) {
  const id = useId();
  const [name, setName] = useState(initial?.name ?? '');
  const [type, setType] = useState(initial?.type ?? 'prop');
  const [inUniverse, setInUniverse] = useState(false);
  const [details, setDetails] = useState(initial ? continuityDetails(initial) : emptyDetails);
  const [picker, setPicker] = useState(false);
  const update = (field, value) => setDetails(current => ({ ...current, [field]: value }));
  const setInvariant = (invariantId, text) => update('negatives', details.negatives.map(row =>
    row.id === invariantId ? { ...row, text } : row));
  const overLimit = isTextOverLimit(details.description, DESCRIPTION_LIMIT);
  const submit = (event) => {
    event.preventDefault();
    if (overLimit) return;
    const input = { ...details, negatives: details.negatives.filter(row => row.text.trim()) };
    // An edit keeps a suggestion a suggestion; accepting it is its own action.
    onSubmit(override ? input : { ...input, name, type, status: initial?.status ?? 'accepted' }, inUniverse);
  };

  return <form onSubmit={submit}>
    <fieldset disabled={saving} className="space-y-3">
      {!override && <div className="grid gap-2 sm:grid-cols-2">
        <label htmlFor={`${id}-name`}>Name
          <input id={`${id}-name`} className={continuityInput} required maxLength={120} value={name}
            onChange={event => setName(event.target.value)} />
        </label>
        <label htmlFor={`${id}-type`}>Entity type
          <select id={`${id}-type`} className={continuityInput} value={type} onChange={event => setType(event.target.value)}>
            {Object.entries(CONTINUITY_TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>}
      {allowUniverse && <label htmlFor={`${id}-universe`} className="flex items-center gap-2">
        <input type="checkbox" id={`${id}-universe`} checked={inUniverse}
          onChange={event => setInUniverse(event.target.checked)} /> Save in linked Universe
      </label>}
      <label htmlFor={`${id}-description`} className="block">What must stay consistent
        <LimitedTextarea id={`${id}-description`} className={continuityInput} required rows={3} limit={DESCRIPTION_LIMIT}
          value={details.description} onChange={event => update('description', event.target.value)} />
      </label>
      <label htmlFor={`${id}-dimensions`} className="block">Dimensions
        <input id={`${id}-dimensions`} className={continuityInput} value={details.dimensions} maxLength={100}
          onChange={event => update('dimensions', event.target.value)} placeholder="2.5 in × 4.5 in" />
      </label>
      <label htmlFor={`${id}-side`} className="block">Side
        <select id={`${id}-side`} className={continuityInput} value={sideKey(details.side)}
          onChange={event => update('side', sideOf(event.target.value))}>
          <option value="">No side</option>
          {Object.entries(CONTINUITY_SIDES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="space-y-2">
        <p>Negative invariants</p>
        {details.negatives.map((row, index) => <div key={row.id} className="flex items-center gap-2">
          <input aria-label={`Negative invariant ${index + 1}`} className={continuityInput} maxLength={500}
            value={row.text} onChange={event => setInvariant(row.id, event.target.value)} />
          <button type="button" className={continuityButton} aria-label={`Remove invariant ${index + 1}`}
            onClick={() => update('negatives', details.negatives.filter(item => item.id !== row.id))}>Remove</button>
        </div>)}
        <button type="button" className={continuityButton} disabled={details.negatives.length >= 12}
          onClick={() => update('negatives', [...details.negatives, { id: uuidv4(), text: '' }])}>Add invariant</button>
      </div>
      <div className="space-y-2">
        <p>Reference stills</p>
        <div className="flex flex-wrap gap-2">
          {details.referenceImages.map(filename => <div key={filename} className="space-y-1">
            <MediaImage thumbnail loading="lazy" src={`/data/images/${encodeURIComponent(filename)}`} alt={filename} className="h-20 max-w-full rounded object-contain" />
            <button type="button" className={continuityButton} aria-label={`Remove reference ${filename}`}
              onClick={() => update('referenceImages', details.referenceImages.filter(item => item !== filename))}>Remove</button>
          </div>)}
        </div>
        <button type="button" className={continuityButton} disabled={details.referenceImages.length >= 4}
          onClick={() => setPicker(true)}>Pick reference still</button>
      </div>
      {!override && affectedShots.length > 0 && <p role="status" className="text-sm text-port-text-muted">
        Saving changes the facts of {affectedShots.length === 1 ? 'shot' : 'shots'} {affectedShots.join(', ')}. Audits of those shots made before this change no longer cover it.
      </p>}
      <div className="flex gap-2">
        <button type="submit" disabled={overLimit} className={`${continuityButton} text-port-accent`}>Save {override ? 'shot override' : 'entity'}</button>
        <button type="button" className={continuityButton} onClick={onCancel}>Cancel</button>
      </div>
    </fieldset>
    {picker && <GalleryImagePicker open allowUpload onClose={() => setPicker(false)} onSelect={({ filename }) =>
      update('referenceImages', [...new Set([...details.referenceImages, filename])])} />}
  </form>;
}
