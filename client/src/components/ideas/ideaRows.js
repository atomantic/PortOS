/** What an idea (a creative sketch) is called, looks like and belongs to, for the feed, the open card and the dashboard. */
import { videoPosterForJob, videoSrcForJob } from '../../lib/creativeDirectorPreview.js';
import { formatWeekdayDate, localDateKey, shiftISODate } from '../../lib/formatters';

export const KINDS = {
  image: 'Image', clip: 'Clip', synth: 'Tune', text: 'Text',
  story: 'Story treatment', visual: 'Visual study brief', research: 'Research brief', plan: 'Build plan',
};
export const SOURCES = { commission: 'Commissions', mind: 'The Mind', idea: 'Your Brain ideas' };
const WAITING_DRAFT = { queued: 'Queued for a nightly slot', running: 'Drafting', failed: 'Did not finish' };
const WAITING = { ...WAITING_DRAFT, queued: 'Being made', running: 'Being made' };

/** What a sketch with nothing to show yet waits for; undefined for every other. Only a draft of a Brain idea waits for the night. */
export const waitingText = ({ status, idea_id: ideaId }) => (ideaId ? WAITING_DRAFT : WAITING)[status];

/** Whether the server can try this unfinished idea again: a picture, clip or tune of a commission that still exists. */
export const canTryAgain = ({ status, kind, source, source_name: commission }) => status === 'failed' && ['image', 'clip', 'synth'].includes(kind) && source === 'commission' && !!commission;

/** The status a parked idea comes back to: a failed one can then be tried again. Null for one that was never made. */
export const statusBeforePark = ({ excerpt, output, media_key: media, failure_reason: reason }) => (excerpt || output || media ? 'ready' : reason ? 'failed' : null);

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

const STORY_FIRST = ['screenplay', 'story-builder', 'storyboard', 'music-video', 'catalog-idea', 'mood-board', 'track'];
const PICTURE_FIRST = ['mood-board', 'music-video', 'storyboard', 'screenplay', 'catalog-idea', 'story-builder', 'track'];
const TUNE_FIRST = ['music-video', 'track', 'storyboard', 'screenplay', 'mood-board', 'catalog-idea', 'story-builder'];

/** What a sketch can be developed as, best match first. */
export const developTargets = ({ kind }) => (kind === 'synth' ? TUNE_FIRST : kind === 'image' || kind === 'clip' ? PICTURE_FIRST : STORY_FIRST);

/** The first words of a text idea: no headings, no markdown marks, no empty lines. */
export const ideaText = (sketch) => (sketch.excerpt || sketch.premise || '')
  .replace(/^\s*#{1,6}\s.*$/gm, '').replace(/^\s*(?:[-*+]|>)\s+/gm, '').replace(/\*\*|__|`/g, '').replace(/\n\s*\n+/g, '\n').trim();

// Newest first; the day's cards the user has not judged yet lead it.
const newestFirst = (a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.id < b.id ? 1 : -1);
export const isJudged = (sketch) => !!sketch.rating || ['kept', 'parked'].includes(sketch.status);

/** `[{ day, label, sketches, unfinished }]`, newest day first; `unfinished` are the ideas nothing was made of. `judged` says which cards were judged when they first showed, so none moves under the pointer. */
export function ideaDays(sketches, judged, today = localDateKey()) {
  const days = Map.groupBy([...sketches].sort(newestFirst), (sketch) => localDateKey(new Date(sketch.updated_at)));
  const made = (all, wasJudged) => all.filter(({ id, status }) => status !== 'failed' && !!judged.get(id) === wasJudged);
  return [...days].map(([day, all]) => ({
    day,
    label: day === today ? 'Today' : day === shiftISODate(today, -1) ? 'Yesterday' : formatWeekdayDate(day, { year: day.slice(0, 4) !== today.slice(0, 4) }),
    sketches: [...made(all, false), ...made(all, true)],
    unfinished: all.filter(({ status }) => status === 'failed'),
  }));
}
