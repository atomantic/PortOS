// A Film shot's settings in the page's words: each setting with its value, and the old one for a suggested change.
import { SHOT_TEXT_DEFAULTS } from '../../../../server/lib/film/shotText.js';
import { BEAT_TOGGLE_RATE_LABELS } from '../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { FILM_LOOK_CONTROLS, FILM_LOOK_PRESETS, filmLookPreset, isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { shotEffectLabel } from '../../lib/musicVideoShotEffects.js';

const NAMES = { x: 'horizontal', y: 'vertical', offsetY: 'vertical' };
const PERCENT = new Set(['x', 'y', 'offsetY', 'width', 'height', 'opacity', 'scale', 'size']);
const LEADS = ['fit', 'text', 'style'];
const capital = (text) => text[0].toUpperCase() + text.slice(1);
const percent = (ratio) => `${Number((ratio * 100).toFixed(1))}%`;
const spaced = (key) => NAMES[key] ?? key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);

// One part of a setting. A field this list does not know still shows, under its own name.
function part(key, value) {
  if (key === 'fit') return capital(value);
  if (key === 'text') return `“${value}”`;
  if (key === 'subtitle') return `second line “${value}”`;
  if (key === 'style') return shotEffectLabel(value);
  if (key === 'strength' || key === 'zoom') return `${key} ${percent(value)}`;
  if (key === 'count') return `${value} times`;
  if (key === 'design') return value.off ? 'title design off' : 'designed title';
  if (key === 'enabled') return value ? 'on' : 'switched off';
  if (key === 'rate') return (BEAT_TOGGLE_RATE_LABELS[value] ?? value).toLowerCase();
  if (typeof value === 'boolean') return value ? spaced(key) : `no ${spaced(key)}`;
  if (typeof value === 'object') return `${spaced(key)} (${parts(value)})`;
  if (key.endsWith('Sec')) return `${spaced(key.slice(0, -3))} ${value} s`;
  return `${spaced(key)} ${PERCENT.has(key) ? `${value}%` : value}`;
}

function parts(value, defaults = {}) {
  const keys = Object.keys(value).filter((key) => value[key] != null && value[key] !== defaults[key]);
  return [...LEADS.filter((key) => keys.includes(key)), ...keys.filter((key) => !LEADS.includes(key))].map((key) => part(key, value[key])).join(', ');
}

// A preset by its name, then every control that differs from it.
function lookText(look) {
  if (isFilmLookNeutral(look)) return 'Clean';
  const preset = FILM_LOOK_PRESETS.find(({ id }) => id === look.preset);
  const base = filmLookPreset(preset?.id ?? 'none');
  const own = normalizeFilmLook(look) ?? base;
  const changed = FILM_LOOK_CONTROLS.filter(({ id, def }) => (own[id] ?? def) !== (base[id] ?? def)).map(({ id, label, def, options }) => {
    const value = own[id] ?? def;
    return `${label} ${typeof value === 'boolean' ? (value ? 'on' : 'off') : options?.find((option) => option.id === value)?.label ?? value}`;
  });
  return [preset?.label ?? 'Custom', ...changed].join(', ');
}

const framingText = ({ to, part: stretch, ...start }) => (
  [parts(start), to && `moving to ${parts(to)}`, stretch && 'as part of a longer move'].filter(Boolean).join(', ')
);

const orOff = (describe) => (value) => (value == null ? 'off' : describe(value));
const onOff = (value) => (value ? 'on' : 'off');

const SETTINGS = {
  speedFps: ['Speed', (value) => `${Number(clipSpeedRate({ speedFps: value ?? 0 }).toFixed(2))}x`],
  clipStartSec: ['Clip start', (value) => `${value ?? 0} s`],
  reverse: ['Reverse', onOff],
  holdLastFrame: ['Hold last frame', onOff],
  mirror: ['Mirror', onOff],
  clipVolume: ['Clip sound', orOff(percent)],
  framing: ['Shot framing', (value) => (value == null ? 'Project' : framingText(value))],
  filmLook: ['Look', (value) => (value == null ? 'same as the film' : lookText(value))],
  transitionIn: ['Effect in', orOff(shotEffectLabel)],
  transitionInPlacement: ['Effect in position', (value) => (value == null ? 'full picture' : parts(value))],
  wipeIn: ['Wipe in', orOff((value) => parts(value))],
  glitches: ['In-shot effects', orOff((value) => value.map((glitch) => parts(glitch)).join('; '))],
  transitionOut: ['Effect out', orOff(shotEffectLabel)],
  transitionOutPlacement: ['Effect out position', (value) => (value == null ? 'full picture' : parts(value))],
  wipeOut: ['Wipe out', orOff((value) => parts(value))],
  cutEffect: ['Into next shot', orOff((value) => parts(value, { enabled: true, rate: 'beat' }))],
  textEffect: ['Text', orOff((value) => parts(value, SHOT_TEXT_DEFAULTS))],
};

/** `[{ field, label, from, to }]` for a `shot-settings` edit `{ set, before }`. A setting of a newer PortOS shows by its field name. */
export function shotSettingLines({ set, before }) {
  const fields = Object.keys(set ?? {});
  return [...Object.keys(SETTINGS).filter((field) => fields.includes(field)), ...fields.filter((field) => !(field in SETTINGS))].map((field) => {
    const [label, describe] = SETTINGS[field] ?? [capital(spaced(field)), orOff((value) => (typeof value === 'object' ? parts(value) : String(value)))];
    return { field, label, from: describe(before?.[field] ?? null), to: describe(set[field]) };
  });
}
