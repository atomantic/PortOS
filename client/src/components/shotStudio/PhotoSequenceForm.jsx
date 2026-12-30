// The photos of a still sequence: their order, how long each stays up, overlaps and layouts. Music Video scenes and Film loops share it.

import { useState } from 'react';
import GalleryImagePicker from '../imageGen/GalleryImagePicker.jsx';
import {
  DEFAULT_PHOTO_LAYOUT, PHOTO_LAYOUT_RANGES, PHOTO_SEQUENCE_LIMIT, PHOTO_SEQUENCE_OVERLAP_MAX_FRAMES, photoStackLayouts,
} from '../../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { PHOTO_SEQUENCE_INTERVAL_MAX_FRAMES } from '../../../../server/lib/musicVideo/photoSequenceLimits.js';
import { BEAT_TOGGLE_RATES, BEAT_TOGGLE_RATE_LABELS } from '../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { formatCount } from '../../lib/formatters.js';
import MediaImage from '../MediaImage';
import DraftNumber from '../ui/DraftNumber';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const CONTROL = 'min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 text-xs disabled:opacity-50 pointer-fine:sm:min-h-0';

// #14277: the per-photo layout fields, in the units the editor shows them.
const LAYOUT_FIELDS = [
  { key: 'x', label: 'Across', unit: '%', factor: 100, step: 1 },
  { key: 'y', label: 'Down', unit: '%', factor: 100, step: 1 },
  { key: 'scale', label: 'Size', unit: '%', factor: 100, step: 1 },
  { key: 'rotation', label: 'Turn', unit: '°', factor: 1, step: 0.5 },
  { key: 'opacity', label: 'Opacity', unit: '%', factor: 100, step: 1 },
];

// Layouts run parallel to the photos: absent entries are full frame.
const layoutsFor = (sequence) => sequence.imageIds.map((_, i) => sequence.layouts?.[i] || null);
const hasLayouts = (sequence) => layoutsFor(sequence).some(Boolean);

const galleryUrl = (id) => `/data/images/${encodeURIComponent(id)}`;

/**
 * `sequence` is `{ imageIds, intervalFrames, overlapFrames?, layouts?, rate? }` and `onChange(patch)` changes it.
 * - `beats` offers cadences on a song's beats. Without it (null) every photo has the fixed interval.
 * - `offers` are pictures at hand, `{ filename, name, src }`, each added with one tap. They also name the photos.
 * - `imageUrl(id)` is where a photo loads from. `onImageError(id)` answers true when it will try another address.
 */
export default function PhotoSequenceForm({
  sequence, fieldId, onChange, disabled = false, beats = null, fps = 24, limit = PHOTO_SEQUENCE_LIMIT, offers = [], moodBoardId = null, imageUrl = galleryUrl, onImageError = null,
}) {
  const [picking, setPicking] = useState(false);
  const [unit, setUnit] = useState('frames');
  const [missing, setMissing] = useState({});
  const [editing, setEditing] = useState(null);
  const names = new Map(offers.map((offer) => [offer.filename, offer.name]));
  const others = offers.filter((offer) => !sequence.imageIds.includes(offer.filename));
  const full = sequence.imageIds.length >= limit;
  // Photos and their layouts move together, so a layout never lands on another photo.
  const saveEntries = (entries) => onChange({
    imageIds: entries.map(entry => entry.id),
    ...(sequence.layouts ? { layouts: entries.map(entry => entry.layout) } : {}),
  });
  const entries = sequence.imageIds.map((id, i) => ({ id, layout: layoutsFor(sequence)[i] }));
  const reorder = (index, direction) => {
    const next = [...entries];
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    saveEntries(next);
    // The editor stays on its photo, whichever side of the swap it was on.
    if (editing === index) setEditing(index + direction);
    else if (editing === index + direction) setEditing(index);
  };
  const remove = (index) => {
    saveEntries(entries.filter((_, i) => i !== index));
    if (editing === index) setEditing(null);
    else if (editing > index) setEditing(editing - 1);
  };
  const add = (filename) => saveEntries([...entries, {
    id: filename,
    // A photo added to a laid-out stack joins the pile instead of covering it.
    layout: hasLayouts(sequence) ? photoStackLayouts(entries.length + 1)[entries.length] : null,
  }]);
  const frames = sequence.intervalFrames;
  const overlap = sequence.overlapFrames || 0;
  const rate = sequence.rate || 'frames';
  const perUnit = unit === 'frames' ? 1 : fps;
  const shown = value => unit === 'frames' ? value : Number((value / fps).toFixed(4));
  const setLayout = (index, layout) => onChange({ layouts: layoutsFor(sequence).map((current, i) => i === index ? layout : current) });
  const editingLayout = editing != null ? entries[editing]?.layout : null;
  const layoutRef = useSwapFocus(!!editingLayout);
  return (
    <div className="space-y-2">
      <ol className="flex flex-wrap gap-2">
        {entries.map(({ id, layout }, i) => <li key={`${i}:${id}`} className={`w-28 min-w-0 space-y-1 rounded border p-1 ${editing === i ? 'border-port-accent' : 'border-port-border'}`}>
          <MediaImage thumbnail src={imageUrl(id)} alt={`Photo ${i + 1}`} className="aspect-video w-full object-cover"
            onError={() => { if (!onImageError?.(id)) setMissing(prev => ({ ...prev, [id]: true })); }} onLoad={() => setMissing(prev => prev[id] ? { ...prev, [id]: false } : prev)} />
          <span className="block truncate text-[11px]" title={id}>{formatCount(i + 1)} · {names.get(id) ?? id}</span>
          {missing[id] && <span role="alert" className="text-xs text-port-error">Missing photo</span>}
          <div className="flex flex-wrap gap-1">
            <button type="button" className={CONTROL} aria-label={`Move photo ${i + 1} earlier`} disabled={disabled || i === 0} onClick={() => reorder(i, -1)}>←</button>
            <button type="button" className={CONTROL} aria-label={`Move photo ${i + 1} later`} disabled={disabled || i === entries.length - 1} onClick={() => reorder(i, 1)}>→</button>
            <button type="button" className={CONTROL} aria-label={`Remove photo ${i + 1}`} disabled={disabled} onClick={() => remove(i)}>×</button>
            <button type="button" className={CONTROL} aria-label={`Edit layout of photo ${i + 1}`} aria-pressed={editing === i} disabled={disabled}
              onClick={() => setEditing(editing === i ? null : i)}>{layout ? 'Layout' : 'Full'}</button>
          </div>
        </li>)}
      </ol>
      {others.length > 0 && (
        <ul aria-label="Pictures to add" className="flex flex-wrap gap-1.5">
          {others.map((offer) => (
            <li key={offer.filename} className="w-20 min-w-0">
              <button type="button" aria-label={`Add ${offer.name}`} title={offer.name} disabled={disabled || full} onClick={() => add(offer.filename)}
                className="block w-full overflow-hidden rounded border border-dashed border-port-border bg-port-bg disabled:opacity-50">
                <MediaImage thumbnail src={offer.src} alt="" loading="lazy" className="aspect-video w-full object-cover" />
                <span className="block truncate px-1 text-[11px] text-port-text-muted">+ {offer.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className={CONTROL} disabled={disabled || full} onClick={() => setPicking(true)}>Add existing photo</button>
      <div className="flex flex-wrap items-center gap-2">
        {beats && <>
          <label htmlFor={fieldId('photo-rate')}>Cadence</label>
          <select id={fieldId('photo-rate')} value={rate} disabled={disabled} className={CONTROL} onChange={e => onChange({ rate: e.target.value })}>
            <option value="frames">Fixed interval</option>
            {BEAT_TOGGLE_RATES.map(value => <option key={value} value={value} disabled={!beats.length}>{BEAT_TOGGLE_RATE_LABELS[value]}</option>)}
          </select>
        </>}
        {rate === 'frames' && <>
          <label className={beats ? 'sr-only' : undefined} htmlFor={fieldId('photo-interval')}>Photo interval</label>
          <DraftNumber value={shown(frames)} min={1 / perUnit} max={PHOTO_SEQUENCE_INTERVAL_MAX_FRAMES / perUnit} onCommit={next => onChange({ intervalFrames: Math.round(next * perUnit) })}>
            {field => <input id={fieldId('photo-interval')} type="number" step={1 / perUnit} className={`w-24 ${CONTROL}`} disabled={disabled} {...field} />}
          </DraftNumber>
        </>}
        <label htmlFor={fieldId('photo-overlap')}>Overlap</label>
        <DraftNumber value={shown(overlap)} min={0} max={PHOTO_SEQUENCE_OVERLAP_MAX_FRAMES / perUnit} onCommit={next => onChange({ overlapFrames: Math.round(next * perUnit) })}>
          {field => <input id={fieldId('photo-overlap')} type="number" step={1 / perUnit} className={`w-24 ${CONTROL}`} disabled={disabled} {...field} />}
        </DraftNumber>
        <label className="sr-only" htmlFor={fieldId('photo-unit')}>Photo interval unit</label>
        <select id={fieldId('photo-unit')} value={unit} disabled={disabled} className={CONTROL} onChange={e => setUnit(e.target.value)}>
          <option value="frames">Frames</option><option value="seconds">Seconds</option>
        </select>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={CONTROL} disabled={disabled || !entries.length}
          onClick={() => onChange({ layouts: photoStackLayouts(entries.length), ...(overlap ? {} : { overlapFrames: Math.min(PHOTO_SEQUENCE_OVERLAP_MAX_FRAMES, frames * 2) }) })}>
          Photo stack layout
        </button>
        <button type="button" className={CONTROL} disabled={disabled || !hasLayouts(sequence)} onClick={() => onChange({ layouts: [] })}>All full frame</button>
      </div>
      {editing != null && entries[editing] && (
        <fieldset className="space-y-1 rounded border border-port-border p-2" data-testid="photo-layout-editor">
          <legend className="px-1 text-xs">Photo {formatCount(editing + 1)} layout</legend>
          {editingLayout ? <>
            <div className="flex flex-wrap gap-2">
              {LAYOUT_FIELDS.map(({ key, label, unit: suffix, factor, step }) => {
                const range = PHOTO_LAYOUT_RANGES[key];
                return <div key={key} className="flex items-center gap-1 text-xs">
                  <label htmlFor={fieldId(`photo-layout-${key}`)}>{label}</label>
                  <DraftNumber value={Number((editingLayout[key] * factor).toFixed(2))} min={range.min * factor} max={range.max * factor}
                    onCommit={next => setLayout(editing, { ...editingLayout, [key]: next / factor })}>
                    {field => <input id={fieldId(`photo-layout-${key}`)} type="number" className={`w-20 ${CONTROL}`} disabled={disabled} step={step} {...field} />}
                  </DraftNumber>
                  <span aria-hidden="true">{suffix}</span>
                </div>;
              })}
            </div>
            <button ref={layoutRef} type="button" className={CONTROL} disabled={disabled} onClick={() => setLayout(editing, null)}>Full frame</button>
          </> : (
            <button ref={layoutRef} type="button" className={CONTROL} disabled={disabled} onClick={() => setLayout(editing, { ...DEFAULT_PHOTO_LAYOUT, scale: 0.6 })}>Lay out this photo</button>
          )}
        </fieldset>
      )}
      <p className="text-[11px] text-port-text-muted">
        {rate === 'frames' || !beats?.length ? `${formatCount(frames)} frames / ${(frames / fps).toFixed(3)}s per photo at ${formatCount(fps)} fps. ` : `${BEAT_TOGGLE_RATE_LABELS[rate]} on the song grid. `}
        {overlap ? `Each photo stays ${formatCount(overlap)} frames / ${(overlap / fps).toFixed(3)}s beneath the next. ` : ''}
        Repeats in order within this shot; later photos lie on top. Audio and shot length stay the same.
      </p>
      {!entries.length && <p role="alert" className="text-xs text-port-warning">Add photos before previewing or rendering.</p>}
      {picking && <GalleryImagePicker open moodBoardId={moodBoardId} onClose={() => setPicking(false)} onSelect={item => add(item.filename)} />}
    </div>
  );
}
