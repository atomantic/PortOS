/**
 * Looks at a scene's action (#25622) for the AI that checks it: every beat from a camera of its own that follows
 * whoever acts, near enough to see a mouth talk. The film's cameras may be far off or turned away just then.
 *
 * `beatLooks` says what to look at and when. `renderLookSheets` has Blender take the pictures (services/film/looks.js)
 * and tiles them, a row for each look.
 */
import { join } from 'node:path';
import { renderSceneStills, waitForFilmJob } from './sceneAssembler.js';
import { momentTime, spanMoments, spreadSample, writeSheet } from './sceneReviewLoop.js';

// The most looks a review takes. With two to an image, a provider does not shrink the pictures much.
const MAX_LOOKS = 24;
const LOOKS_PER_SHEET = 2;

// An action of its own may move someone's face or all of them, so it is looked at both ways while there is room.
const FRAMINGS = { walk_to: ['dolly'], read: ['medium'], use: ['medium'], act: ['close_up', 'full'] };
const framingsOf = (beat) => FRAMINGS[beat.kind] || ['full'];
const framingInOne = (beat) => (beat.kind === 'act' ? 'medium' : framingsOf(beat)[0]);
const VIEWS = { dolly: (slug) => `${slug} from beside`, full: (slug) => `all of ${slug}`, medium: (slug) => slug, close_up: (slug) => `the face of ${slug}` };

const fixed = (n) => Number(n.toFixed(2));
const listed = (times) => `at ${times.slice(0, -1).map(fixed).join(', ')} and ${fixed(times.at(-1))} s`;

/** When a beat is looked at: at its start, middle and end, or at three points of a repeated action's cycle, since every cycle ends as it began. */
export function beatMoments({ start, end, repeat = 1 }) {
  if (repeat < 2) return spanMoments(start, end);
  const cycle = (end - start) / repeat;
  return [0, Math.floor(repeat / 2) + 0.5, repeat - 0.25].map((cycles) => momentTime(start + cycles * cycle));
}

/**
 * What to look at of the planned `beats`: `[{ id, beat, watch: { framing, subject }, start, end, times, label }]`, first the
 * whole scene over all of them (no `beat`), then each beat, `beat` being its number. A list too long is looked at once
 * per beat, and beyond that on beats spread evenly from the first to the last.
 */
export function beatLooks(beats) {
  if (!beats.length) return [];
  const look = (beat, framing) => {
    const slug = beat.actor || beat.prop;
    const times = beatMoments(beat);
    return {
      beat: beat.index + 1, watch: { framing, subject: slug }, start: beat.start, end: beat.end, times,
      label: `beat ${beat.index + 1} (${beat.kind}${beat.action ? ` ${beat.action}` : ''}, ${fixed(beat.start)} to ${fixed(beat.end)} s), ${VIEWS[framing](slug)}, ${listed(times)}`,
    };
  };
  const every = beats.flatMap((beat) => framingsOf(beat).map((framing) => look(beat, framing)));
  const looks = every.length < MAX_LOOKS ? every : spreadSample(beats, MAX_LOOKS - 1).map((beat) => look(beat, framingInOne(beat)));
  const [start, end] = [Math.min(...beats.map((beat) => beat.start)), Math.max(...beats.map((beat) => beat.end))];
  const times = spanMoments(start, end);
  return [{ watch: { framing: 'wide' }, start, end, times, label: `the whole scene, ${listed(times)}` }, ...looks]
    .map((each, i) => ({ id: `look-${i + 1}`, ...each }));
}

const ROW_NAMES = ['upper row', 'lower row'];

/** Render the looks and tile them into images in `dir`, `LOOKS_PER_SHEET` rows each: `[{ label, path }]`. */
export async function renderLookSheets(filmId, owner, signal, looks, dir) {
  // The Scene page shows the film's own stills, which the saved action has made out of date.
  await renderSceneStills(filmId, owner, signal);
  const { enqueueBlenderLooks } = await import('../film/queue.js');
  signal.throwIfAborted();
  const { job, files } = await enqueueBlenderLooks(owner, { looks: looks.map(({ id, watch, start, end, times }) => ({ id, watch, start, end, times })), dir });
  await waitForFilmJob(filmId, owner, job.id, signal);
  const sheets = [];
  for (let at = 0; at < looks.length; at += LOOKS_PER_SHEET) {
    const rows = looks.slice(at, at + LOOKS_PER_SHEET);
    const path = join(dir, `action-${sheets.length + 1}.png`);
    await writeSheet(files.slice(at, at + LOOKS_PER_SHEET), path);
    sheets.push({ label: rows.map(({ label }, row) => (rows.length > 1 ? `${ROW_NAMES[row]}: ${label}` : label)).join('; '), path });
  }
  return sheets;
}
