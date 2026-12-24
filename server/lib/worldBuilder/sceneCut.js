/** The shots a scene's film is cut into: the directed ones, else shots that follow its beats, else the whole scene from three sides. */
import { planBeats } from './sceneBeats.js';

// All of it mirrors `shots` in server/services/film/py/world/kit/layout.py, which films them and says what the numbers are for.
const WHOLE_SCENE = [['wide', 'Wide'], ['plan', 'Plan'], ['hero', 'Hero']];
const FOLLOWED = { walk_to: 'dolly', read: 'medium', use: 'medium', act: 'medium' };
const LABELS = { wide: () => 'Wide', full: (name) => `${name}, all of it`, medium: (name) => name, dolly: (name) => `${name}, alongside`, close_up: (name) => `${name}, close up` };
const [OPENING_S, SHORTEST_S, LEFT_TO_SEE_S, AFTER_S, CLOSING_S] = [2, 1.5, 0.75, 1, 2];
const RANKS = { walk_to: 0, read: 0, act: 1 };

function watchedAt(beats, t) {
  const running = beats.filter((beat) => beat.start <= t && t < beat.end);
  const busy = new Set(running.flatMap((beat) => (beat.kind === 'act' ? [] : beat.actor)));
  const rank = (beat) => RANKS[beat.kind] ?? 2;
  return running.filter((beat) => beat.kind !== 'act' || !busy.has(beat.actor))
    .sort((a, b) => rank(a) - rank(b) || a.start - b.start || a.index - b.index).at(-1);
}

function followBeats(beats, end) {
  const cut = [{ start: 0, framing: 'wide', subject: null }];
  for (const t of [...new Set(beats.flatMap((beat) => [beat.start, beat.end]))].sort((a, b) => a - b)) {
    const beat = watchedAt(beats, t);
    if (!beat) continue;
    const last = cut.at(-1);
    const framing = beat.action === 'talk' ? 'close_up' : FOLLOWED[beat.kind] ?? 'full';
    const subject = beat.actor ?? beat.prop;
    const start = Math.max(t, last.start + (cut.length > 1 ? SHORTEST_S : OPENING_S));
    if ((framing !== last.framing || subject !== last.subject) && start + SHORTEST_S <= end && (start === t || start + LEFT_TO_SEE_S <= beat.end)) {
      cut.push({ start, framing, subject });
    }
  }
  const over = Math.max(cut.at(-1).start + SHORTEST_S, ...beats.map((beat) => beat.end + AFTER_S));
  if (cut.length > 1 && over + CLOSING_S <= end) cut.push({ start: over, framing: 'wide', subject: null });
  return cut;
}

/** The shots the film of `data` (world.json) shows over `durationSec`: `[{ index, label, framing, subject, start, end }]`, `subject` the asset a shot follows, or null. */
export function sceneShots(data, durationSec) {
  const directed = [];
  for (const { label, framing, subject = null, start } of data.direction?.shots || []) {
    // One that starts at or past the end, or no later than the one before it, is left out.
    if (start < durationSec && !(directed.length && start <= directed.at(-1).start)) directed.push({ label, framing, subject, start });
  }
  const beats = directed.length ? [] : planBeats(data).beats;
  const names = new Map(data.assets.map((asset) => [asset.slug, asset.name]));
  const shots = directed.length ? directed
    : beats.length ? followBeats(beats, durationSec).map((shot) => ({ label: LABELS[shot.framing](names.get(shot.subject)), ...shot }))
      : WHOLE_SCENE.map(([framing, label], i) => ({ label, framing, subject: null, start: (durationSec * i) / WHOLE_SCENE.length }));
  return shots.map((shot, index) => ({ index, ...shot, end: shots[index + 1]?.start ?? durationSec }));
}
