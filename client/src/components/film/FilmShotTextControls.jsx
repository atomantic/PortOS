import { useState } from 'react';
import { SHOT_TEXT_DEFAULTS, normalizeShotText } from '../../../../server/lib/film/shotText.js';
import { TITLE_CARD_FONTS, TITLE_CARD_LIMITS, TITLE_CARD_POSITIONS } from '../../../../server/lib/musicVideo/musicVideoTitleCard.js';

const INPUT = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm';
const ENTRANCES = { fade: 'Fade in', slide: 'Slide in', type: 'Type on' };
const POSITIONS = {
  'lower-left': 'Lower left', 'lower-right': 'Lower right', 'upper-left': 'Upper left',
  'upper-right': 'Upper right', 'lower-center': 'Lower center', center: 'Center',
};

export default function FilmShotTextControls({ value, disabled, onChange }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? { ...SHOT_TEXT_DEFAULTS, text: '' });
  const update = (key, next) => setDraft(previous => ({ ...previous, [key]: next }));
  if (!editing) {
    return (
      <button type="button" disabled={disabled} className="port-studio-btn" onClick={() => {
        setDraft(value ?? { ...SHOT_TEXT_DEFAULTS, text: '' });
        setEditing(true);
      }}>
        {value ? 'Edit text effect' : 'Add text effect'}
      </button>
    );
  }
  const textEffect = normalizeShotText(draft);
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2 rounded border border-port-border p-2 text-xs">
      <legend className="px-1 font-medium">Shot text</legend>
      <label className="block">
        Text
        <input className={INPUT} value={draft.text} maxLength={TITLE_CARD_LIMITS.textMax}
          onChange={event => update('text', event.target.value)} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label>
          Font
          <select className={INPUT} value={draft.font} onChange={event => update('font', event.target.value)}>
            {TITLE_CARD_FONTS.map(font => <option key={font} value={font}>{font[0].toUpperCase() + font.slice(1)}</option>)}
          </select>
        </label>
        <label>
          Position
          <select className={INPUT} value={draft.position} onChange={event => update('position', event.target.value)}>
            {TITLE_CARD_POSITIONS.map(position => <option key={position} value={position}>{POSITIONS[position]}</option>)}
          </select>
        </label>
        <label>
          Entrance
          <select className={INPUT} value={draft.entrance} onChange={event => update('entrance', event.target.value)}>
            {Object.entries(ENTRANCES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>
          Entrance time (s)
          <input className={INPUT} type="number" min={0.1} max={3} step={0.1} value={draft.entranceSec}
            onChange={event => update('entranceSec', event.target.valueAsNumber || '')} />
        </label>
        <label>
          Size (%)
          <input className={INPUT} type="number" min={TITLE_CARD_LIMITS.sizeMin} max={TITLE_CARD_LIMITS.sizeMax} value={draft.size}
            onChange={event => update('size', event.target.valueAsNumber || '')} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!textEffect} onClick={() => {
          onChange(textEffect);
          setEditing(false);
        }}>Apply text</button>
        <button type="button" className="port-studio-btn" onClick={() => setEditing(false)}>Cancel</button>
        {value && <button type="button" className="port-studio-btn" onClick={() => {
          onChange(null);
          setEditing(false);
        }}>Remove text</button>}
      </div>
    </fieldset>
  );
}
