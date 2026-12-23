/** Shared MIDI track facts: General MIDI program families, a part's role (drums, bass or pitched) and the likely key of a note set. */
import { keyFromChroma } from './chromaKeyEstimate.js';
import { pitchClass } from '../pitchNames.js';

// General MIDI program families, program / 8.
export const GM_FAMILIES = Object.freeze(['piano', 'chromatic percussion', 'organ', 'guitar', 'bass', 'strings', 'ensemble', 'brass',
  'reed', 'pipe', 'synth lead', 'synth pad', 'synth effects', 'ethnic', 'percussive', 'sound effects']);

// Below C3 a pitched part reads as the low end.
export const LOW_MIDI = 48;

/** The General MIDI family index (0–15) of a program, or null without one. */
export const gmFamily = (program) => (Number.isInteger(program) && program >= 0 && program <= 127 ? Math.floor(program / 8) : null);

export const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/**
 * Likely key ("A minor") of `notes` (`{ midi, durationSec }`), weighting each
 * pitch class by how long it sounds (Krumhansl-Kessler), or null.
 */
export function guessKey(notes) {
  const histogram = new Array(12).fill(0);
  for (const n of notes) histogram[pitchClass(n.midi)] += n.durationSec;
  const result = keyFromChroma(histogram);
  return result ? `${result.key} ${result.mode}` : null;
}

/**
 * A parsed MIDI track's role: 'drums' (GM channel 10 or a kit name), 'bass'
 * (a bass name or program, or a low median pitch) or 'pitched'.
 */
export function midiTrackRole(track, notes) {
  const name = String(track?.name || '');
  if (track?.drums || /drum|perc|kit/i.test(name)) return 'drums';
  if (/bass/i.test(name) || gmFamily(track?.program) === 4) return 'bass';
  return median(notes.map((n) => n.midi)) < LOW_MIDI ? 'bass' : 'pitched';
}
