/**
 * Creative play: what a quiet wake of the Persistent Mind offers, and the sketch or question the Mind may answer with.
 *
 * Off until the user turns it on. A wake gets the offer only when nothing else waits, and never while three Mind
 * sketches wait for the user's reaction, so drafts cannot pile up. The sketch rows and the taste memory say what was
 * made and asked today, so a restart changes nothing. This module makes no model call: the packet rides on the wake.
 */
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { SKETCH_SET_DEFAULTS } from '../../lib/creative/creativeCommissionSpec.js';
import { declinedQuestions, MAX_OPEN_QUESTIONS, openQuestions, renderTasteMemory } from '../../lib/digitalTwin/tasteMemory.js';
import { ServerError } from '../../lib/errorHandler.js';
import { mindMediaRule } from '../../lib/persistent/mindMediaPolicy.js';
import { normalizePersistentMindWakeSignals } from '../../lib/persistent/persistentMindWakeSignals.js';
import { fenceBlock, UNTRUSTED_REFERENCE_NOTICE } from '../../lib/promptFencing.js';
import { trimToClause } from '../../lib/textUtils.js';
import { localDayWindowUtc } from '../../lib/timezone.js';
import { findSeed, pickSeeds, seedNames } from '../creativeSketches/seeds.js';
import { oneSketchRules, reactionLine } from '../creativeSketches/sketchPrompt.js';
import { countSketches, insertSketches, listLatestRatings, listSeedHistory, listSketches, setSketchJob, settleSketch } from '../creativeSketches/store.js';
import { getUserTimezone } from '../userTimezone.js';

const MADE_BY = 'creative-play';
const MAX_UNRATED = 3;
const SEED_CHARS = 700;
const PREMISE_CHARS = 240;
const TASTE_CHARS = 1500;
const MAX_DECLINED = 10;
const MATERIAL_CHARS = 16_000;
const MEDIA_KIND = { image: 'image', clip: 'video' };
const ONE = { image: 'one image', clip: 'one clip of about four seconds', text: 'one short text' };

const readTaste = async () => (await import('../taste-questionnaire.js')).readTasteMemory();
const readCandidates = async () => (await import('../creativeSketches/seedSources.js')).readSeedCandidates();
const skipped = (reason) => ({ status: 'skipped', reason });

async function countToday() {
  // The day has an end too: a row or a question dated ahead by a wrong clock must not use up every day until then.
  const day = localDayWindowUtc(await getUserTimezone());
  const [sketches, { entries }] = await Promise.all([countSketches({ source: 'mind', sourceId: MADE_BY, day }), readTaste()]);
  return sketches + entries.filter(({ askedAt }) => askedAt >= day.startDate && askedAt <= day.endDate).length;
}

async function isGpuBusy() {
  const { getQueueCapacity } = await import('../mediaJobQueue/index.js');
  const { running, queued } = getQueueCapacity().lanes.gpu;
  return running > 0 || queued > 0;
}

/** What was made and asked today, and why nothing more may be: `day-used`, `awaiting-reaction`, `gpu-busy` or null. */
export async function readCreativePlay({ timesPerDay }) {
  const [usedToday, unrated, gpuBusy] = await Promise.all([
    countToday(), listSketches({ source: 'mind', unrated: true, limit: MAX_UNRATED }), isGpuBusy(),
  ]);
  const hold = usedToday >= timesPerDay ? 'day-used'
    : unrated.length >= MAX_UNRATED ? 'awaiting-reaction'
      : gpuBusy ? 'gpu-busy' : null;
  return { usedToday, hold };
}

const SEED_LABEL = { board: 'Mood board', mashup: 'Two mood boards', idea: "The owner's idea", unfinished: "The owner's unfinished work", explore: 'New ground' };

const seedLine = (seed) => `seed ${JSON.stringify(seedNames(seed))} ${SEED_LABEL[seed.type]}: ${seed.refs
  .map(({ label }, i) => `"${label}": ${trimToClause(seed.texts[i], SEED_CHARS)}`).join('\n  and ')}`;

// One look and one subject, so the Mind can join the two.
async function chooseSeeds() {
  const [candidates, recent] = await Promise.all([readCandidates(), listSeedHistory()]);
  const one = (sources, explorePercent) => pickSeeds({ ...candidates, recent, sources, explorePercent, count: 1 });
  return [...one(['board', 'mashup'], 0), ...one(['idea', 'unfinished'], SKETCH_SET_DEFAULTS.explorePercent)].filter(Boolean);
}

const asked = ({ text }) => `- ${text}`;
const list = (heading, lines) => lines.length > 0 && [heading, ...lines].join('\n');

/** Offer `wake` one of four moves, with the seeds, taste, reactions and questions to make it from. A render the media policy refuses is not offered. */
export async function buildCreativePlayPrompt(mediaPolicy, wake) {
  const kinds = Object.keys(ONE).filter((kind) => !MEDIA_KIND[kind] || mindMediaRule(mediaPolicy, MEDIA_KIND[kind], 'local') === 'allow');
  const [seeds, ratings, memory] = await Promise.all([chooseSeeds(), listLatestRatings(5), readTaste()]);
  const open = openQuestions(memory);
  const taste = renderTasteMemory(memory, { maxChars: TASTE_CHARS, headings: { like: 'The owner likes', dislike: 'The owner avoids' } });
  const moves = [
    `- Make a sketch with creative.sketch: ${kinds.map((kind) => ONE[kind]).join(', or ')}. Start from a seed or from something of your own.`,
    '- Connect two things with creative.sketch: show an idea, an unfinished work or new ground in the look of a mood board, and name both in `seed`.',
    ...(open.length < MAX_OPEN_QUESTIONS ? ['- Ask with creative.ask-taste: one question about the owner\'s taste, only when the answer would change what you make next. Never one that is open or closed below, in any words.'] : []),
    '- Do nothing. Doing nothing is a good result: nobody waits for this, and a sketch you do not care about is worth less than none. It needs no explanation.',
  ];
  offered.add(wake);
  return [
    `# Room to play
The owner turned creative play on, and no saved post or failed job waits for you. If anything else in this wake needs work, do that and leave this alone. Otherwise you may make ONE of these moves, once:
${moves.join('\n')}
What you make goes to the owner's Ideas page, and what they think of it comes back to you. Leave it there: do not announce it, do not ask for a reaction, and do not request another wake for it. A skipped or failed receipt is final for this wake.`,
    `A mood board gives light, materials, palette and mood, never the subject; two boards give one new look that neither has. In an idea, find the one moment that shows the whole of it. For an unfinished work, make the shot, scene or cover that makes the owner open it again. On new ground, take one strong position, so that a like or a dislike says something new. The renderer never sees a seed: write everything it needs into the prompt.`,
    oneSketchRules(kinds, { width: 768, height: 768 }),
    UNTRUSTED_REFERENCE_NOTICE,
    fenceBlock('creative material', [
      seeds.map(seedLine).join('\n') || 'No seeds: the owner has no mood boards or ideas yet.',
      taste,
      list('What the owner thought of the last sketches', ratings.map((row) => reactionLine({ ...row, premise: trimToClause(row.premise, PREMISE_CHARS) }))),
      list('Questions that are open', open.map(asked)),
      list('Questions that are closed', declinedQuestions(memory).slice(0, MAX_DECLINED).map(asked)),
    ].filter(Boolean).join('\n\n'), MATERIAL_CHARS),
  ].join('\n\n');
}

// The wakes that carry the offer and have not used it. A Mind can name a tool it was never shown, so a call is checked here.
const offered = new WeakSet();

async function readSettings() {
  const { getConfig } = await import('../cos/cosState.js');
  return normalizePersistentMindWakeSignals((await getConfig()).persistentMindWakeSignals).signals[MADE_BY];
}

// One at a time, so two calls cannot both use one offer or the last place of the day.
const inTurn = createFileWriteQueue();
const play = (wake, move) => inTurn(async () => {
  if (!offered.has(wake)) return skipped('not-offered-in-this-wake');
  const settings = await readSettings();
  return settings.enabled ? move(settings) : skipped('creative-play-off');
});

async function resolveSeed(names) {
  const seed = findSeed(names, await readCandidates());
  if (!seed) throw new ServerError('That seed is not one PortOS offered, or its parts do not fit together. Name one idea, work or unknown and at most two mood boards, exactly as listed.', { status: 400, code: 'SKETCH_SEED' });
  return seed;
}

/** Save the Mind's sketch in the Ideas feed. An image or a clip renders on this machine; a text is finished as it is. */
export const makeCreativeSketch = ({ kind, title, premise, prompt, seed }, wake) => play(wake, async (settings) => {
  const { hold } = await readCreativePlay(settings);
  const mediaKind = MEDIA_KIND[kind];
  // A text needs no GPU, so one that got busy during the wake does not stop it.
  if (hold && !(hold === 'gpu-busy' && !mediaKind)) return skipped(hold);
  const drafts = mediaKind && await import('./mindMediaDrafts.js');
  await drafts?.assertCreativePlayRender(mediaKind);
  const [sketch] = await insertSketches([{
    kind, title, source: 'mind', sourceId: MADE_BY, seed: seed ? await resolveSeed(seed) : null,
    status: mediaKind ? 'queued' : 'ready', output: mediaKind ? null : prompt, request: { premise, ...(mediaKind && { prompt }) },
  }]);
  offered.delete(wake);
  const receipt = { sketchId: sketch.id, link: `/creative-commission?sketch=${sketch.id}` };
  if (!mediaKind) return { status: 'saved', ...receipt };
  try {
    const { mediaJobId } = await drafts.queueMindMediaDraft({ kind: mediaKind, prompt, standalone: true, creativeSketch: { sketchId: sketch.id } });
    await setSketchJob(sketch.id, mediaJobId);
    return { status: 'queued', mediaJobId, ...receipt };
  } catch (err) {
    await settleSketch(sketch.id, { status: 'failed', failureReason: err.message });
    throw err;
  }
});

/** Put the Mind's one question about taste with the others the user can answer or decline. */
export const askAboutTaste = ({ domain, question, why }, wake) => play(wake, async ({ timesPerDay }) => {
  if (await countToday() >= timesPerDay) return skipped('day-used');
  const { askTasteQuestion } = await import('../digitalTwin/tasteMemory.js');
  await askTasteQuestion({ domain, text: question, why });
  offered.delete(wake);
  return { status: 'asked', link: '/digital-twin/taste' };
});
