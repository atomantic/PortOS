// The built-in styles for a shot's text: typeface, look, place, size, arrival and exit.
import { SHOT_TEXT_DEFAULTS, SHOT_TEXT_LIMITS, SHOT_TEXT_POSITIONS } from '../../../../../server/lib/film/shotText.js';
import { TITLE_CARD_FONTS } from '../../../../../server/lib/musicVideo/musicVideoTitleCard.js';
import { commitOnEnterToGroup } from '../../../lib/a11yKeyboard';
import { onColorPicked } from '../../../lib/colorPicked.js';
import DraftNumber from '../../ui/DraftNumber.jsx';
import FormField from '../../ui/FormField.jsx';

const INPUT = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm pointer-coarse:min-h-11';
const FONTS = { display: 'Archivo Black', sans: 'Helvetica', serif: 'Georgia', mono: 'Typewriter' };
const fontName = (font) => FONTS[font] ?? font[0].toUpperCase() + font.slice(1);
const STYLES = { outline: 'Outlined', plain: 'Soft shadow', plate: 'Dark plate' };
const ENTRANCES = { fade: 'Fade in', rise: 'Rise in', slide: 'Slide in', type: 'Type on', cut: 'Appear at once' };
const EXITS = { cut: 'Cut out', fade: 'Fade out' };

/** `onChange(patch)` previews a change; `onCommit(patch)` saves one. */
export default function SimpleTextStyle({ value, onChange, onCommit }) {
  const field = (key) => value[key] ?? SHOT_TEXT_DEFAULTS[key];
  const select = (label, key, options) => (
    <FormField label={label}>
      <select className={INPUT} value={field(key)} onChange={(event) => onCommit({ [key]: event.target.value })}>
        {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </FormField>
  );
  const seconds = (label, key) => (
    <DraftNumber value={field(key)} min={SHOT_TEXT_LIMITS.secMin} max={SHOT_TEXT_LIMITS.secMax} onCommit={(next) => onChange({ [key]: next })} onBlur={() => onCommit({})}>
      {(props) => <FormField label={label}><input type="number" step={0.1} className={INPUT} onKeyDown={commitOnEnterToGroup} {...props} /></FormField>}
    </DraftNumber>
  );
  return (
    <div role="group" aria-label="Text style" className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        {select('Font', 'font', TITLE_CARD_FONTS.map((font) => [font, fontName(font)]))}
        {select('Look', 'style', Object.entries(STYLES))}
        {select('Arrives', 'entrance', Object.entries(ENTRANCES))}
        {field('entrance') === 'cut' ? <span /> : seconds('Arrival (s)', 'entranceSec')}
        {select('Leaves', 'exit', Object.entries(EXITS))}
        {field('exit') === 'cut' ? <span /> : seconds('Exit (s)', 'exitSec')}
        <DraftNumber value={field('size')} min={SHOT_TEXT_LIMITS.sizeMin} max={SHOT_TEXT_LIMITS.sizeMax} integer onCommit={(size) => onChange({ size })} onBlur={() => onCommit({})}>
          {(props) => <FormField label="Size (%)"><input type="number" step={5} className={INPUT} onKeyDown={commitOnEnterToGroup} {...props} /></FormField>}
        </DraftNumber>
        <FormField label="Color">
          <input type="color" className="h-8 w-full rounded border border-port-border bg-port-bg pointer-coarse:h-11" value={field('color')}
            onChange={(event) => onChange({ color: event.target.value })} onBlur={() => onCommit({})} ref={onColorPicked(() => onCommit({}))} />
        </FormField>
      </div>
      <fieldset>
        <legend className="mb-1 text-xs text-port-text-muted">Place</legend>
        <div className="grid w-36 grid-cols-3 gap-1">
          {SHOT_TEXT_POSITIONS.map((position) => (
            <button key={position} type="button" aria-label={position.replace('-', ' ')} aria-pressed={field('position') === position} onClick={() => onCommit({ position })}
              className={`h-8 rounded border pointer-coarse:h-11 ${field('position') === position ? 'border-port-accent bg-port-accent/30' : 'border-port-border bg-port-bg hover:bg-port-border/40'}`} />
          ))}
        </div>
      </fieldset>
    </div>
  );
}
