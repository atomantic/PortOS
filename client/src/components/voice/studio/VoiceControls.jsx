// Plain-language character presets, modulation suites and fine controls for the sample editor.

import { NEUTRAL_VOICE, SAMPLE_CONTROLS } from '../../../../../server/lib/voice/sampleControls.js';
import { Dices, Radio, RotateCcw, SlidersHorizontal, Sparkles, Volume2, Waves } from '../../icons';

export const GROUPS = [
  ['Character', Waves, [
    ['pitch', 'Pitch', 'Lower or higher, in semitones'],
    ['formant', 'Formants', 'Darker, larger ↔ brighter, smaller'],
    ['pace', 'Pace', 'Slower ↔ faster delivery'],
    ['subOctave', 'Sub-octave', 'Deep octave-down chest layer'],
  ]],
  ['Modulation', Sparkles, [
    ['vibrato', 'Vibrato', 'Musical pitch waver & emotion'],
    ['vibratoRate', 'Waver speed', 'Rate for vibrato & tremolo'],
    ['tremolo', 'Tremolo', 'Rhythmic volume pulse'],
    ['chorus', 'Chorus', 'Double voice or ensemble shimmer'],
    ['ringMod', 'Robot ring', 'Metallic droid & cyborg carrier'],
    ['ringHz', 'Robot tone', 'Carrier pitch for robot ring'],
  ]],
  ['Tone & grit', SlidersHorizontal, [
    ['warmth', 'Warmth', 'Body in the low register'],
    ['presence', 'Presence', 'Clarity of consonants'],
    ['air', 'Air', 'Brightness at the top'],
    ['drive', 'Grain', 'Add harmonic saturation'],
    ['bitcrush', 'Bitcrush', 'Retro 8-bit & lo-fi digital crunch'],
  ]],
  ['Space & comms', Radio, [
    ['bandLimit', 'Radio filter', 'Telephone, intercom & walkie-talkie'],
    ['ambience', 'Ambience', 'Vocal booth, chamber or cavern'],
  ]],
  ['Clean up & level', Volume2, [
    ['lowCut', 'Low cut', 'Remove low rumble'],
    ['deEss', 'De-esser', 'Soften sharp S sounds'],
    ['compression', 'Compression', 'Even out loud and soft words'],
    ['gain', 'Output gain', 'Adjust the final level'],
  ]],
];

const SHORT_LABELS = {
  pitch: 'Pitch',
  formant: 'Formants',
  pace: 'Pace',
  subOctave: 'Sub',
  vibrato: 'Vibrato',
  tremolo: 'Tremolo',
  chorus: 'Chorus',
  ringMod: 'Robot',
  warmth: 'Warmth',
  presence: 'Presence',
  air: 'Air',
  drive: 'Grain',
  bitcrush: 'Crush',
  bandLimit: 'Radio',
  ambience: 'Ambience',
  lowCut: 'Low cut',
  deEss: 'De-ess',
  compression: 'Comp',
  gain: 'Gain',
};

const SECONDARY_RATE_PARENTS = {
  vibratoRate: s => Boolean(s.vibrato || s.tremolo),
  ringHz: s => Boolean(s.ringMod),
};

export function isControlActive(field, settings) {
  const parentCheck = SECONDARY_RATE_PARENTS[field];
  if (parentCheck && !parentCheck(settings)) return false;
  return (settings[field] ?? NEUTRAL_VOICE[field]) !== NEUTRAL_VOICE[field];
}

export function formatControlValue(field, rawValue) {
  const { min, unit, initial } = SAMPLE_CONTROLS[field];
  const value = rawValue ?? initial ?? 0;
  if (field === 'pace') return `${value}×`;
  const sign = min < 0 && value > 0 ? '+' : '';
  return `${sign}${value}${unit === '%' ? '%' : ` ${unit}`}`;
}

export function activeVoiceChips(settings) {
  return Object.keys(SHORT_LABELS)
    .filter(field => isControlActive(field, settings))
    .map(field => ({
      field,
      label: SHORT_LABELS[field],
      valueText: formatControlValue(field, settings[field]),
    }));
}

export function summarizeVoiceSettings(rawSettings) {
  const settings = { ...NEUTRAL_VOICE, ...rawSettings };
  const base = [`Pitch ${settings.pitch}`, `Formants ${settings.formant}`, `${settings.pace}×`];
  const extra = ['subOctave', 'vibrato', 'tremolo', 'chorus', 'ringMod', 'bandLimit', 'ambience', 'bitcrush', 'drive']
    .filter(key => settings[key] > 0)
    .map(key => `${SHORT_LABELS[key]} ${settings[key]}%`);
  return [...base, ...extra].join(' · ');
}

const PRESET_CATEGORIES = [
  ['Natural & broadcast', {
    Natural: {},
    Narrator: { pitch: -1.5, formant: -1, pace: 0.94, warmth: 2, presence: 1, lowCut: 65, compression: 30 },
    'Bright lead': { pitch: 2, formant: 1.3, pace: 1.05, presence: 2, air: 3, deEss: 32, lowCut: 85 },
    'Close-mic booth': { pitch: -0.6, formant: -0.5, pace: 0.96, warmth: 3.5, air: 2, deEss: 40, compression: 45, ambience: 12 },
  }],
  ['Characters & creatures', {
    Gravel: { pitch: -3, formant: -2.5, warmth: 2.5, drive: 46, air: -2, compression: 20 },
    'Small creature': { pitch: 6, formant: 4, pace: 1.15, warmth: -3, air: 1.5, compression: 25 },
    'Deep giant': { pitch: -5, formant: -4, pace: 0.83, warmth: 3, presence: 1, lowCut: 45, drive: 12 },
    'Shadow colossus': { pitch: -6, formant: -3.5, pace: 0.86, subOctave: 58, warmth: 3, drive: 24, ambience: 40, compression: 35 },
    'Ethereal spirit': { pitch: 1.5, formant: 1.8, pace: 0.92, chorus: 74, vibrato: 26, vibratoRate: 4.5, air: 4.5, ambience: 68, lowCut: 110 },
    'Quivering imp': { pitch: 4.5, formant: 3, pace: 1.16, vibrato: 48, vibratoRate: 7.5, presence: 2.5, compression: 30 },
  }],
  ['Sci-fi, radio & retro', {
    'Protocol droid': { pitch: 1, formant: -1.2, ringMod: 44, ringHz: 145, chorus: 24, presence: 2.5, lowCut: 95, compression: 40 },
    'Cybernetic mech': { pitch: -4, formant: -2.8, subOctave: 42, ringMod: 58, ringHz: 75, drive: 30, compression: 45, ambience: 20 },
    'Tactical comms': { bandLimit: 84, drive: 38, compression: 65, presence: 3, lowCut: 140 },
    'Vintage 1940s radio': { formant: -0.6, bandLimit: 68, warmth: -2, drive: 26, tremolo: 18, vibratoRate: 4, ambience: 16, compression: 50 },
    '8-bit arcade': { pitch: 1.5, formant: 1, bitcrush: 62, bandLimit: 45, compression: 40 },
  }],
];

const groupedRecipes = PRESET_CATEGORIES.map(([category, items]) => [
  category,
  Object.entries(items).map(([name, patch]) => [name, { ...NEUTRAL_VOICE, ...patch }]),
]);
const recipes = groupedRecipes.flatMap(([, items]) => items);

function snapControl(field, value) {
  const { min, max, step } = SAMPLE_CONTROLS[field];
  const clamped = Math.min(max, Math.max(min, value));
  const rounded = Math.round(clamped / step) * step;
  const decimals = (String(step).split('.')[1] || '').length;
  return Number(rounded.toFixed(decimals));
}

function nudgeVoiceSettings(current) {
  const jitter = span => (Math.random() * 2 - 1) * span;
  const next = {
    ...current,
    pitch: snapControl('pitch', current.pitch + jitter(2.2)),
    formant: snapControl('formant', current.formant + jitter(1.4)),
    pace: snapControl('pace', current.pace + jitter(0.08)),
    warmth: snapControl('warmth', current.warmth + jitter(2.5)),
    presence: snapControl('presence', current.presence + jitter(2)),
    air: snapControl('air', current.air + jitter(2)),
  };
  const flavorRoll = Math.random();
  if (flavorRoll < 0.25) next.chorus = snapControl('chorus', Math.max(18, current.chorus + 15 + Math.random() * 35));
  else if (flavorRoll < 0.5) next.vibrato = snapControl('vibrato', Math.max(15, current.vibrato + 12 + Math.random() * 30));
  else if (flavorRoll < 0.72) next.ambience = snapControl('ambience', Math.max(14, current.ambience + 10 + Math.random() * 28));
  else if (flavorRoll < 0.88) next.drive = snapControl('drive', Math.max(12, current.drive + 10 + Math.random() * 25));
  else next.subOctave = snapControl('subOctave', Math.max(20, current.subOctave + 15 + Math.random() * 30));
  return next;
}

function Fader({ spec: [field, label, hint], value, muted, onChange }) {
  const { min, max, step, unit } = SAMPLE_CONTROLS[field];
  const initial = NEUTRAL_VOICE[field];
  const changed = initial !== value;
  const display = `${min < 0 && value > 0 ? '+' : ''}${value} ${unit}`;
  const percent = n => `${100 * (n - min) / (max - min)}%`;
  return <div className={`vs-fader ${muted ? 'opacity-60' : ''}`}>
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
  const match = recipes.find(([, recipe]) => Object.keys(recipe).every(key => (settings[key] ?? NEUTRAL_VOICE[key]) === recipe[key]));
  return <fieldset className="min-w-0 space-y-2.5" disabled={Boolean(busy)}>
    <div className="flex flex-wrap items-end gap-1.5">
      <div className="min-w-0 flex-1 basis-32">
        <label className="vs-label" htmlFor="vs-preset">Starting sound</label>
        <select id="vs-preset" className="vs-field" value={match?.[0] || ''}
          onChange={e => change(recipes.find(([name]) => name === e.target.value)[1])}>
          {!match && <option value="" disabled>Custom</option>}
          {groupedRecipes.map(([category, items]) => (
            <optgroup key={category} label={category}>
              {items.map(([name]) => <option key={name} value={name}>{name}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <button type="button" className="port-studio-btn min-h-9" title="Nudge controls to explore a fresh voice variation"
        onClick={() => change(nudgeVoiceSettings(settings))}>
        <Dices size={13} /> Vary
      </button>
      <button type="button" className="port-studio-btn min-h-9" onClick={() => change(NEUTRAL_VOICE)} disabled={match?.[0] === 'Natural'}>
        <RotateCcw size={13} /> Reset
      </button>
    </div>
    {GROUPS.map(([group, Icon, fields]) => {
      const activeInGroup = fields.filter(([field]) => isControlActive(field, settings));
      const resetGroup = () => {
        const patch = Object.fromEntries(fields.map(([field]) => [field, NEUTRAL_VOICE[field]]));
        change({ ...settings, ...patch });
      };
      return <section aria-label={group} key={group} className="border-t border-port-border pt-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="vs-label flex items-center gap-1.5 text-port-accent">
            <Icon size={14} />{group}
            {activeInGroup.length > 0 && (
              <span className="rounded-full bg-port-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold normal-case tracking-normal text-port-accent">
                {activeInGroup.length}
              </span>
            )}
          </h3>
          {activeInGroup.length > 0 && (
            <button type="button" aria-label={`Clear ${group} controls`} onClick={resetGroup}
              className="text-[11px] text-port-text-muted hover:text-port-accent underline decoration-dotted underline-offset-2 pointer-coarse:min-h-11">
              Clear
            </button>
          )}
        </div>
        <div className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-x-5 gap-y-1.5">
          {fields.map(spec => {
            const field = spec[0];
            const parentCheck = SECONDARY_RATE_PARENTS[field];
            const muted = Boolean(parentCheck && !parentCheck(settings));
            return (
              <Fader
                key={field}
                spec={spec}
                value={settings[field] ?? NEUTRAL_VOICE[field]}
                muted={muted}
                onChange={next => change({ ...settings, [field]: next })}
              />
            );
          })}
        </div>
      </section>;
    })}
  </fieldset>;
}
