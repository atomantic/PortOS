/** What an idea (a creative sketch) is called, looks like and belongs to, for the feed, the open card and the dashboard. */
import { videoPosterForJob, videoSrcForJob } from '../../lib/creativeDirectorPreview.js';
import { formatWeekdayDate, localDateKey, shiftISODate } from '../../lib/formatters';

export const KINDS = {
  image: 'Image', clip: 'Clip', synth: 'Tune', text: 'Text',
  story: 'Story treatment', visual: 'Visual study brief', research: 'Research brief', plan: 'Build plan',
};
export const SOURCES = { commission: 'Commissions', mind: 'The Mind', idea: 'Your Brain ideas' };
export const WAITING = { queued: 'Queued for a nightly slot', running: 'Drafting', failed: 'Did not finish' };

/** `image:<filename>`, `video:<job id>` or `track:<track id>`, as the render hook stores it. */
export function mediaRef(key) {
  const at = (key || '').indexOf(':');
  return at < 0 ? {} : { type: key.slice(0, at), ref: key.slice(at + 1) };
}

/** The picture that stands for a sketch as `{ src, video? }`; null for a tune or a text. */
export function ideaPicture(sketch) {
  const { type, ref } = mediaRef(sketch.media_key);
  if (type === 'image') return { src: `/data/images/${encodeURIComponent(ref)}` };
  if (type === 'video') return { src: videoPosterForJob(ref), video: videoSrcForJob(ref) };
  return null;
}

/** A sketch's rating and note as `RunFeedback` shows them. */
export const sketchReaction = ({ rating, note }) => ({ rating: { good: 'up', bad: 'down' }[rating], note: note || '' });

/** The first words of a text idea: no headings, no markdown marks, no empty lines. */
export const ideaText = (sketch) => (sketch.excerpt || sketch.premise || '')
  .replace(/^\s*#{1,6}\s.*$/gm, '').replace(/^\s*(?:[-*+]|>)\s+/gm, '').replace(/\*\*|__|`/g, '').replace(/\n\s*\n+/g, '\n').trim();

// Newest first; the day's cards the user has not judged yet lead it.
const newestFirst = (a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.id < b.id ? 1 : -1);
export const isJudged = (sketch) => !!sketch.rating || ['kept', 'parked'].includes(sketch.status);

/** `[{ day, label, sketches }]`, newest day first. `judged` says which cards were judged when they first showed, so none moves under the pointer. */
export function ideaDays(sketches, judged, today = localDateKey()) {
  const days = Map.groupBy([...sketches].sort(newestFirst), (sketch) => localDateKey(new Date(sketch.updated_at)));
  return [...days].map(([day, all]) => ({
    day,
    label: day === today ? 'Today' : day === shiftISODate(today, -1) ? 'Yesterday' : formatWeekdayDate(day, { year: day.slice(0, 4) !== today.slice(0, 4) }),
    sketches: [...all.filter(({ id }) => !judged.get(id)), ...all.filter(({ id }) => judged.get(id))],
  }));
}
