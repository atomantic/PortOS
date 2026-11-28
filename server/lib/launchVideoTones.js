/** Launch-video tone families and the bounded creative directions given to the agent. */

import { ServerError } from './errorHandler.js';
import { trimTo } from './textUtils.js';

export const LAUNCH_VIDEO_TONE_PROMPT_MAX_CHARS = 1200;

export const DEFAULT_LAUNCH_VIDEO_TONE = Object.freeze({
  id: 'default',
  label: 'Default',
  description: 'Let the agent pick the tone that best fits the app’s audience.',
});

const freezeFamily = ({ shotLengthSec, springs, transitions, ...family }) => Object.freeze({
  ...family,
  shotLengthSec: Object.freeze(shotLengthSec),
  springs: Object.freeze(springs),
  transitions: Object.freeze(transitions),
});

export const LAUNCH_VIDEO_TONES = Object.freeze([
  {
    id: 'polished',
    label: 'Polished',
    description: 'Measured pacing, precise UI motion and cuts that connect related actions.',
    shotLengthSec: [2, 4],
    springs: ['heavy', 'default'],
    overshoot: 'none',
    transitions: {
      'match cut': 'carry a repeated shape or alignment across two views',
      'control expansion': 'follow a control into the panel it opened',
    },
    type: 'Use a semibold display face with snug tracking and neutral tracking on UI labels.',
    finish: 'Use crisp edges, consistent alignment and subtle surface depth.',
  },
  {
    id: 'deadpan',
    label: 'Deadpan',
    description: 'Static holds and abrupt cuts let the product speak for itself.',
    shotLengthSec: [2, 5],
    springs: ['default'],
    overshoot: 'none',
    transitions: { 'hard cut': 'move straight to the consequence after the hold has landed' },
    type: 'Use regular weight and even tracking throughout.',
    finish: 'Keep compositions still and lighting flat. Leave room for a pause after the payoff.',
  },
  {
    id: 'cinematic',
    label: 'Cinematic',
    description: 'Longer holds, weighty movement and occasional dissolves.',
    shotLengthSec: [3, 7],
    springs: ['heavy'],
    overshoot: 'none',
    transitions: {
      'match cut': 'connect a deliberate visual motif across scenes',
      dissolve: 'signal a passage of time or a change of atmosphere',
    },
    type: 'Give short display lines medium weight and open tracking. Keep UI text quietly legible.',
    finish: 'Build depth with restrained lighting and let important frames settle.',
  },
  {
    id: 'parody',
    label: 'Parody',
    description: 'Overplay familiar launch-video moves for a deliberate comic payoff.',
    shotLengthSec: [1, 2.5],
    springs: ['playful'],
    overshoot: 'visible',
    transitions: {
      'crash zoom': 'treat a small product detail as a momentous reveal',
      'smash cut': 'jump from an extravagant setup to a mundane result',
    },
    type: 'Use an outsized bold display weight with tight tracking for the setup. Reset to plain UI type for the payoff.',
    finish: 'Use theatrical framing around an ordinary interaction and settle abruptly on the result.',
  },
  {
    id: 'technical',
    label: 'Technical',
    description: 'Quick, legible beats expose inputs, processing and results.',
    shotLengthSec: [0.8, 2],
    springs: ['snappy'],
    overshoot: 'none',
    transitions: {
      'slice cut': 'separate processing stages along an existing grid line',
      'zoom cut': 'inspect the exact value an action changes',
    },
    type: 'Use a medium display weight with neutral tracking. Align code or values in tabular or monospaced figures.',
    finish: 'Use a clean grid and time typed or decoded reveals to meaningful state changes.',
  },
  {
    id: 'playful',
    label: 'Playful',
    description: 'Bouncy reveals and quick pacing make the interaction feel lively.',
    shotLengthSec: [0.8, 2],
    springs: ['playful'],
    overshoot: 'visible',
    transitions: {
      'bounce expansion': 'show a small item growing into a usable surface',
      'shape match': 'carry an expressive silhouette into the next action',
    },
    type: 'Favor a bold display face with open tracking and let UI labels keep their normal rhythm.',
    finish: 'Use bright accents and elastic graphic shapes while keeping the working UI easy to read.',
  },
  {
    id: 'editorial',
    label: 'Editorial',
    description: 'Deliberate pacing and line-by-line reveals give the copy room to land.',
    shotLengthSec: [2.5, 4.5],
    springs: ['default'],
    overshoot: 'none',
    transitions: {
      'line mask': 'introduce a related point in reading order',
      'layout match': 'carry a baseline or column into a new composition',
    },
    type: 'Use a high-contrast display hierarchy, medium display weight and slightly open tracking.',
    finish: 'Use generous margins and clear typographic alignment across quiet compositions.',
  },
  {
    id: 'hype',
    label: 'Hype',
    description: 'Rapid beats, punchy impacts and speed changes build momentum.',
    shotLengthSec: [0.3, 1],
    springs: ['snappy'],
    overshoot: 'ui-only',
    transitions: {
      'impact cut': 'land the next image on a musical accent',
      'speed ramp': 'compress the lead-in so the resulting action lands on the beat',
    },
    type: 'Use a heavy display weight and tight tracking. Give any text enough time to read across rapid beats.',
    finish: 'Build intensity through size and contrast, then settle on the product lockup.',
  },
].map(freezeFamily));

export const LAUNCH_VIDEO_TONE_IDS = Object.freeze([
  DEFAULT_LAUNCH_VIDEO_TONE.id,
  ...LAUNCH_VIDEO_TONES.map(({ id }) => id),
]);

const OVERSHOOT = Object.freeze({
  none: 'Prevent overshoot.',
  'ui-only': 'Keep overshoot small and limit it to UI motion.',
  visible: 'Give expressive objects visible overshoot. Keep type stable.',
});
const PRECEDENCE = 'The selected film style grammar takes precedence over conflicting motion or camera guidance. The app’s palette and fonts still apply.';

export function renderLaunchVideoTonePrompt(id) {
  if (id === DEFAULT_LAUNCH_VIDEO_TONE.id) {
    const labels = LAUNCH_VIDEO_TONES.map(({ label }) => label).join(', ');
    return trimTo(`## Launch video tone: Default\nPick and name a family in the style sheet. Choose what fits the app’s audience from ${labels}, and set pacing, spring presets, transition vocabulary, type and finish accordingly. ${PRECEDENCE}`, LAUNCH_VIDEO_TONE_PROMPT_MAX_CHARS);
  }
  const family = LAUNCH_VIDEO_TONES.find(tone => tone.id === id);
  if (!family) throw new ServerError('Unknown launch video tone', { status: 400, code: 'LAUNCH_VIDEO_TONE_UNKNOWN' });
  const { label, shotLengthSec: [min, max], springs, overshoot, transitions, type, finish } = family;
  return trimTo([
    `## Launch video tone: ${label}`,
    `Pacing: aim for ${min}–${max} seconds per shot while preserving storyboard reading time.`,
    `Motion: use PortosMotion.SPRINGS presets ${springs.join(', ')}. ${OVERSHOOT[overshoot]}`,
    'Transition vocabulary:',
    ...Object.entries(transitions).map(([kind, purpose]) => `- ${kind}: ${purpose}`),
    `Type: ${type}`,
    `Finish: ${finish}`,
    PRECEDENCE,
  ].join('\n'), LAUNCH_VIDEO_TONE_PROMPT_MAX_CHARS);
}
