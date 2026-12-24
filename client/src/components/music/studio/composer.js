import { barTime } from './scoreLanes';

/** Compare validated scores so a changed shared constant cannot silently alter a kept track. */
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
  if ((target || range) && !same(names(original), names(candidate))) return 'A scoped revision must preserve the track list.';
  for (const track of original.tracks) {
    const next = candidate.tracks.find((item) => item.name === track.name);
    if (locked.includes(track.name) || (target && track.name !== target)) {
      if (!same(track, next)) return `Revision changed a kept track: ${track.name}.`;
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
    target && `Change only the track named ${JSON.stringify(target)}.`,
    locked.length > 0 && `Keep these tracks exactly unchanged, including any shared dependencies: ${JSON.stringify(locked)}.`,
    range && `Only change notes fully within .during("${range[0]}-${range[1]}"). Keep all track effects and layers intact.`,
    (target || range || locked.length > 0) && 'Preserve song settings, track names and order.',
  ].filter(Boolean).join('\n');
}
