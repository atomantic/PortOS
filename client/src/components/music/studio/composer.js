import { MUSIC_CODE_MAX } from '../../../../../server/lib/musicCodeLimits.js';
import { findStudioSections } from './studioCode';
import { barTime } from './scoreLanes';
import { trimSectionTrailingComments } from './trackWindows';

/** Compare validated scores so a changed shared constant cannot silently alter a locked lane. */
export function checkRevision(original, candidate, { locked, target, range }) {
  if (!locked.length && !target && !range) return '';
  if (!candidate || !original) return 'Compile the original before constraining a revision.';
  // PCM is local and derived from the content ID, which is compared below.
  const comparable = (value) => JSON.stringify(value, (key, item) => key === 'pcm' ? undefined : item);
  const same = (a, b) => comparable(a) === comparable(b);
  for (const key of ['bars', 'beats', 'bpm', 'seed', 'master', 'room', 'hall', 'groups', 'macros', 'loop', 'barTimes', 'meters']) {
    if (!same(original[key], candidate[key])) return `Revision changed protected setting: ${key}.`;
  }
  const names = (score) => score.tracks.map((track) => track.name);
  if ((target || range) && !same(names(original), names(candidate))) return 'A scoped revision must preserve the lane list.';
  for (const track of original.tracks) {
    const next = candidate.tracks.find((item) => item.name === track.name);
    if (locked.includes(track.name) || (target && track.name !== target)) {
      if (!same(track, next)) return `Revision changed locked lane: ${track.name}.`;
    } else if (range) {
      const outside = (item) => ({
        intensity: item.intensity, group: item.group,
        layers: item.layers.map(({ notes, ...settings }) => ({
          ...settings, notes: notes.filter(({ t, d }) => t < barTime(original, range[0]) || t + d > barTime(original, range[1]) + 1e-6),
        })),
      });
      if (!same(outside(track), outside(next))) return `Revision changed ${track.name} outside the selected bars or altered a shared effect.`;
    }
  }
  return '';
}

export const PASSES = {
  Foundation: 'Establish the harmonic progression, drum groove and bass. Leave room for the hook.',
  Motif: 'Identify the main motif, repeat it, then answer it with inversion, transposition or rhythmic displacement. Keep its identity audible.',
  Arrangement: 'Develop the motif across contrasting sections. Use call and response, transitions, breaks and a deliberate ending.',
  Mix: 'Refine patches, dynamics, register, panning and effects. Preserve pitches and rhythms. Balance complementary layers by ear, leave space for answers and preserve linked control assignments.',
};
export const DIMENSIONS = ['Rhythm complexity', 'Harmonic tension', 'Density', 'Brightness', 'Creative freedom'];

export function composerGuidance({ pass, values, target, locked, range }) {
  return [
    PASSES[pass],
    ...DIMENSIONS.filter((key) => Number.isFinite(values[key])).map((key) => `${key}: ${values[key]}/100`),
    target && `Change only the lane named ${JSON.stringify(target)}.`,
    locked.length > 0 && `Keep these lanes exactly unchanged, including any shared dependencies: ${JSON.stringify(locked)}.`,
    range && `Only change notes fully within .during("${range[0]}-${range[1]}"). Keep all lane effects and layers intact.`,
    (target || range || locked.length > 0) && 'Preserve song settings, lane names and order.',
  ].filter(Boolean).join('\n');
}

// Only offer individual changes for standalone declarations. A partial
// candidate must also pass the same compiled-score lock check as a targeted
// revision before it is heard or kept.
export function isolateLane(original, proposed, name) {
  const locate = (text) => {
    const lines = text.split('\n');
    const matches = findStudioSections(text).filter((section) => section.name === name);
    if (matches.length !== 1) return null;
    const { startLine, endLine } = matches[0];
    const last = trimSectionTrailingComments(lines, startLine, endLine);
    const declaration = lines.slice(startLine, last + 1).join('\n');
    if (!/^const\s+/.test(declaration) || !/^[^;]+;\s*$/.test(declaration)) return null;
    return { lines, startLine, last, declaration };
  };
  const before = locate(original);
  const after = locate(proposed);
  if (!before || !after || before.declaration === after.declaration) return null;
  before.lines.splice(before.startLine, before.last - before.startLine + 1, after.declaration);
  const source = before.lines.join('\n');
  return source.length <= MUSIC_CODE_MAX ? source : null;
}
