// Plain-language character presets and fine controls for the sample editor.

import { NEUTRAL_VOICE, SAMPLE_CONTROLS } from '../../../../../server/lib/voice/sampleControls.js';
import { RotateCcw, SlidersHorizontal, Volume2, Waves } from '../../icons';

const GROUPS = [
  ['Character', Waves, [
    ['pitch', 'Pitch', 'Lower or higher, in semitones'],
    ['formant', 'Formants', 'Darker, larger ↔ brighter, smaller'],
    ['pace', 'Pace', 'Slower ↔ faster delivery'],
  ]],
  ['Tone', SlidersHorizontal, [
    ['warmth', 'Warmth', 'Body in the low register'],
    ['presence', 'Presence', 'Clarity of consonants'],
    ['air', 'Air', 'Brightness at the top'],
    ['drive', 'Grain', 'Add harmonic saturation'],
  ]],
  ['Clean up & level', Volume2, [
    ['lowCut', 'Low cut', 'Remove low rumble'],
    ['deEss', 'De-esser', 'Soften sharp S sounds'],
    ['compression', 'Compression', 'Even out loud and soft words'],
    ['gain', 'Output gain', 'Adjust the final level'],
  ]],
];

const PRESETS = {
  Natural: {},
  Narrator: { pitch: -1.5, formant: -1, pace: 0.94, warmth: 2, presence: 1, lowCut: 65, compression: 30 },
  'Bright lead': { pitch: 2, formant: 1.3, pace: 1.05, presence: 2, air: 3, deEss: 32, lowCut: 85 },
  Gravel: { pitch: -3, formant: -2.5, warmth: 2.5, drive: 46, air: -2, compression: 20 },
  'Small creature': { pitch: 6, formant: 4, pace: 1.15, warmth: -3, air: 1.5, compression: 25 },
  'Deep giant': { pitch: -5, formant: -4, pace: 0.83, warmth: 3, presence: 1, lowCut: 45, drive: 12 },
};
const recipes = Object.entries(PRESETS).map(([name, patch]) => [name, { ...NEUTRAL_VOICE, ...patch }]);

function Fader({ spec: [field, label, hint], value, onChange }) {
  const { min, max, step, unit } = SAMPLE_CONTROLS[field];
  const initial = NEUTRAL_VOICE[field];
  const changed = initial !== value;
  const display = `${min < 0 && value > 0 ? '+' : ''}${value} ${unit}`;
  const percent = n => `${100 * (n - min) / (max - min)}%`;
  return <div className="vs-fader">
    <div className="flex flex-wrap items-baseline justify-between gap-x-1">
      <label className="text-sm font-medium" htmlFor={`vs-${field}`}>{label}</label>
      {changed ? <button type="button" className="text-xs font-mono tabular-nums pointer-coarse:min-h-11 text-port-accent underline decoration-dotted underline-offset-4"
        title={`Reset ${label}`} aria-label={`Reset ${label}, now ${display}`} onClick={() => onChange(initial)}>{display}</button>
        : <span className="text-xs font-mono text-port-text-muted">{display}</span>}
    </div>
    <input type="range" id={`vs-${field}`} min={min} max={max} step={step} value={value} aria-valuetext={display}
      aria-describedby={`vs-${field}-hint`} onChange={event => onChange(Number(event.target.value))}
      style={{ '--from': percent(Math.min(initial, value)), '--to': percent(Math.max(initial, value)) }} />
    <p className="text-xs text-port-text-muted" id={`vs-${field}-hint`}>{hint}</p>
  </div>;
}

export default function VoiceControls({ editor }) {
  const { settings, change, busy } = editor;
  const match = recipes.find(([, recipe]) => Object.keys(recipe).every(key => settings[key] === recipe[key]));
  return <fieldset className="min-w-0 space-y-2" disabled={Boolean(busy)}>
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 basis-28"><label className="vs-label" htmlFor="vs-preset">Starting sound</label>
        <select id="vs-preset" className="vs-field" value={match?.[0] || ''} onChange={e => change(recipes.find(([name]) => name === e.target.value)[1])}>
          {!match && <option value="" disabled>Custom</option>}
          {recipes.map(([name]) => <option key={name}>{name}</option>)}
        </select>
      </div>
      <button type="button" className="port-studio-btn min-h-9" onClick={() => change(NEUTRAL_VOICE)} disabled={match?.[0] === 'Natural'}><RotateCcw size={13} /> Reset</button>
    </div>
    {GROUPS.map(([group, Icon, fields]) => <section aria-label={group} key={group} className="border-t border-port-border pt-2">
      <h3 className="vs-label flex items-center gap-1.5 text-port-accent"><Icon size={14} />{group}</h3>
      <div className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-x-5 gap-y-1">
        {fields.map(spec => <Fader key={spec[0]} spec={spec} value={settings[spec[0]]} onChange={next => change({ ...settings, [spec[0]]: next })} />)}
      </div>
    </section>)}
  </fieldset>;
}
