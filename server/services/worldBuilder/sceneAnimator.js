/**
 * The Animator (#25622): an agent turns a person's brief into the scene's
 * beats (walk to an anchor, sit, pick up, read, put down...), as data for
 * src/world.json, never as code.
 *
 * Each answer is checked by `saveWorldBeats` (the same plan the scene kit
 * plays) before it is saved; beats that fail go back to the agent with the
 * findings, up to MAX_ASSEMBLE_ATTEMPTS times. Saved beats are rendered as
 * contact sheets, one per beat with its start, middle and end side by side,
 * and the reviewer checks them against the brief; blocker or major findings
 * send the beats back for up to MAX_REVIEW_ROUNDS more rounds. The last beats
 * that passed the checks are what stay. Prompts are built here and nowhere
 * else, so the compose preview and the run send the same text.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BEAT_DEFAULT_SECONDS, MIN_WALK_SECONDS, WALK_SPEED_MPS, planBeats,
} from '../../lib/worldBuilder/sceneBeats.js';
import { MAX_ASSEMBLE_ATTEMPTS, MAX_REVIEW_ROUNDS, findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { readWorldScene, saveWorldBeats } from './sceneAssembly.js';
import { renderSceneStills, sceneItems, sceneLines } from './sceneAssembler.js';

// Beats reviewed per round, each one sheet of three moments (the film keeps 24 stills per shot).
// A longer list is sampled evenly from first to last beat, and the review records which it saw.
export const MAX_BEAT_SHEETS = 8;
const MOMENT_NAMES = ['start', 'middle', 'end'];
// How far before a beat's end its last moment is taken, so it falls inside the beat's shot.
const END_LEAD_SECONDS = 0.05;
const SHEET_TILE_HEIGHT = 360;
const SHEET_GAP = 8;

const fixed = (n) => Number(n.toFixed(2));

/** What the animator works from: the scene as world.json has it, each asset's catalog item, and the brief. */
export async function animatorContext(projectId, brief) {
  const { project, owner, data, revision } = await readWorldScene(projectId);
  return { project, owner, data, revision, items: await sceneItems(data), brief, images: [] };
}

const beatLine = (beat) => {
  const { index, end, ...fields } = beat;
  return `Beat ${index + 1} (${fixed(beat.start)} to ${fixed(end)} s): ${JSON.stringify(fields)}`;
};

function motionLines(data) {
  return [
    'Anchors (id, label, position, the way a figure there faces, the asset it belongs to):',
    ...(data.anchors.length
      ? data.anchors.map((a) => `- ${a.id}: ${a.label}, at [${a.position.map(fixed).join(', ')}], facing ${a.facingDeg}${a.slug ? `, on ${a.slug}` : ''}`)
      : ['- none yet: assemble the scene first, so walks and put-downs have somewhere to go.']),
    'What each asset\'s rig can play:',
    ...data.assets.map((a) => `- ${a.slug} (${a.type}): ${a.actions?.length ? a.actions.join(', ') : 'not rigged, so it cannot move'}`),
  ];
}

/**
 * The animator prompt. `beatFindings` are the checks the last answer failed;
 * `reviewFindings` are what the reviewer saw in contact sheets of the last saved beats.
 */
export function buildAnimatorPrompt(context, { beatFindings = [], reviewFindings = [] } = {}) {
  const current = context.data.beats?.length ? planBeats(context.data).beats : [];
  return [
    'You are directing the action of a 3D scene in Blender: what the cast and props do over the scene\'s timeline, as a list of beats.',
    ...sceneLines(context),
    ...motionLines(context.data),
    '',
    'Beat kinds (times are seconds from the start of the scene; "seconds" is optional and has a default):',
    `- {"kind":"walk_to","actor","anchor","start","speedMps"?}: the actor walks to the anchor and turns to its facing, at ${WALK_SPEED_MPS} m/s unless speedMps is given, so a walk lasts its distance over its speed (at least ${MIN_WALK_SECONDS} s). Plays walk.`,
    `- {"kind":"sit","actor","anchor"?,"start","seconds"?}: sits where it stands, or steps to a seat anchor first (${BEAT_DEFAULT_SECONDS.sit} s). Plays sit.`,
    `- {"kind":"stand","actor","start","seconds"?}: stands up from sitting (${BEAT_DEFAULT_SECONDS.stand} s).`,
    `- {"kind":"pick_up","actor","prop","start","seconds"?}: reaches for the prop and takes it in its right hand (${BEAT_DEFAULT_SECONDS.pick_up} s). Plays reach, then carry. One prop per actor.`,
    `- {"kind":"place_on","actor","prop","anchor","start","seconds"?}: puts the held prop down at a surface anchor (${BEAT_DEFAULT_SECONDS.place_on} s). Plays reach.`,
    `- {"kind":"read","actor","prop","start","seconds"?,"action"?}: holds the held prop up and plays its action (open unless named) for the beat, closing it at the end (${BEAT_DEFAULT_SECONDS.read} s).`,
    `- {"kind":"use","prop","action","start","seconds"?,"reverse"?}: a prop plays one of its own actions, backward with reverse (${BEAT_DEFAULT_SECONDS.use} s).`,
    'Rules: an actor is a placed character and a prop a placed object, named by slug; use only the actions their rigs list; an actor does one beat at a time and a prop is in one beat at a time, so start each beat after the ones before it end; a seated actor stands before it walks; an actor picks a prop up before it reads or puts it down; walk only to anchors that exist. Leave natural pauses between beats so the action reads.',
    ...(current.length ? ['', 'The scene\'s beats now:', ...current.map(beatLine)] : ['', 'The scene has no beats yet.']),
    '',
    `The brief: ${context.brief}`,
    ...(beatFindings.length ? ['', 'Your last beats failed these checks; fix every one:', ...beatFindings.map((f) => `- ${f.message}`)] : []),
    ...(reviewFindings.length ? ['', 'A reviewer looked at contact sheets of the last beats and found:', findingsBrief(reviewFindings)] : []),
    '',
    'Answer with JSON only: {"beats":[{"kind":"…",…}],"notes":"<one or two sentences on the action>"}. The beats replace the scene\'s beats.',
  ].join('\n');
}

/** The beats a review shows: all of them, or MAX_BEAT_SHEETS spread evenly from the first to the last. */
export function reviewedBeats(beats) {
  if (beats.length <= MAX_BEAT_SHEETS) return beats;
  return Array.from({ length: MAX_BEAT_SHEETS }, (_, i) => beats[Math.round((i * (beats.length - 1)) / (MAX_BEAT_SHEETS - 1))]);
}

/** The reviewer prompt for contact sheets of the saved beats (`sheets` carry the beat number each shows). */
export function buildBeatReviewPrompt(context, beats, sheets) {
  const shown = sheets.map((sheet) => sheet.beat);
  return [
    'You are reviewing the action of a 3D scene built in Blender.',
    ...sceneLines(context),
    '',
    `The brief: ${context.brief}`,
    'The beats, in play order:',
    ...beats.map(beatLine),
    '',
    'The attached images, in order:',
    sheets.map((sheet, i) => `Image ${i + 1}: ${sheet.label}`).join('\n'),
    '',
    `Each image is a contact sheet of one beat: its start, middle and end, left to right, from whichever of the scene's cameras is on at that moment.${beats.length > sheets.length
      ? ` Only beats ${shown.join(', ')} of ${beats.length} are shown; judge only what they show, and say in a finding when the brief cannot be checked from them.` : ''}`,
    'Check that the action does what the brief asks and reads as real people moving: figures on the floor or on the seat, facing where they go and what they use, not passing through furniture, walls or each other; a held prop in the hand, not floating or left behind; a put-down prop resting on its surface; and each action plainly visible from the camera. Name the beat in each finding\'s target, such as "beat 2".',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"beat <n>","summary":"<what is wrong>","suggestedFix":"<what to change in the beats>"}]}. Use an empty findings list when the action is right.',
  ].join('\n');
}

/** A beat's start, middle and end moments, in song seconds. */
export function beatMoments(beat) {
  const last = Math.max(beat.start, beat.end - END_LEAD_SECONDS);
  return [beat.start, (beat.start + beat.end) / 2, last].map((t) => Math.round(t * 1000) / 1000);
}

/** Tile one beat's stills side by side into `file`. */
async function writeSheet(paths, file) {
  const { default: sharp } = await import('sharp');
  const tiles = [];
  for (const path of paths) {
    const { data, info } = await sharp(path).resize({ height: SHEET_TILE_HEIGHT }).png().toBuffer({ resolveWithObject: true });
    tiles.push({ data, width: info.width });
  }
  const width = tiles.reduce((sum, tile) => sum + tile.width, 0) + SHEET_GAP * (tiles.length - 1);
  let left = 0;
  const composite = tiles.map((tile) => {
    const placed = { input: tile.data, left, top: 0 };
    left += tile.width + SHEET_GAP;
    return placed;
  });
  await sharp({ create: { width, height: SHEET_TILE_HEIGHT, channels: 3, background: '#000000' } }).composite(composite).png().toFile(file);
}

/**
 * Render the moments of each beat (`beatMoments`) and tile them into one contact
 * sheet per beat in `dir`: `[{ beat, label, path }]`, `beat` its number. A moment
 * that did not render fails the run, so no sheet is ever short of its start, middle or end.
 */
export async function renderBeatSheets(filmId, owner, signal, beats, dir) {
  const times = [...new Set(beats.flatMap(beatMoments))];
  const stills = new Map((await renderSceneStills(filmId, owner, signal, { times })).map((still) => [still.time, still]));
  const sheets = [];
  for (const beat of beats) {
    const moments = beatMoments(beat);
    const missing = moments.flatMap((t, i) => (stills.has(t) ? [] : [`${MOMENT_NAMES[i]} (${t} s)`]));
    if (missing.length) throw new Error(`Beat ${beat.index + 1}'s contact sheet is missing its ${missing.join(' and ')}: no still rendered there.`);
    const shown = moments.map((t) => stills.get(t));
    const path = join(dir, `beat-${beat.index + 1}.png`);
    await writeSheet(shown.map((still) => still.absolute), path);
    const cameras = [...new Set(shown.map((still) => still.label))].join(' and ');
    sheets.push({ beat: beat.index + 1, label: `beat ${beat.index + 1} (${beat.kind}, ${fixed(beat.start)} to ${fixed(beat.end)} s), from the ${cameras} camera`, path });
  }
  return sheets;
}

const blocking = (findings) => findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');

/**
 * Write the scene's beats from the brief, check them, render and review them.
 * `ask(prompt)` returns the animator's parsed answer and `review(prompt, screenshots)`
 * the reviewer's; `record(patch)` keeps progress on the run. Returns the run's result.
 *
 * A review counts only for the beats its sheets show: when world.json changes
 * while they render or are reviewed, the run stops.
 */
export async function runSceneAnimation({ projectId, context, ask, review, record, signal, render = renderBeatSheets }) {
  const attempts = [];
  const reviews = [];
  let reviewFindings = [];
  let saved = false;
  let current = context;
  const dir = await mkdtemp(join(tmpdir(), 'portos-beat-sheets-'));
  try {
    for (let round = 0; round <= MAX_REVIEW_ROUNDS; round += 1) {
      let beatFindings = [];
      let savedRevision = null;
      for (let attempt = 1; attempt <= MAX_ASSEMBLE_ATTEMPTS && !savedRevision; attempt += 1) {
        signal.throwIfAborted();
        const answer = await ask(buildAnimatorPrompt(current, { beatFindings, reviewFindings }));
        signal.throwIfAborted();
        // Saved only onto the world.json the answer was made from: an edit made meanwhile is never replaced.
        const result = await saveWorldBeats(projectId, answer.beats, { signal, expectedRevision: current.revision });
        attempts.push({ round, attempt, saved: result.saved, changed: result.changed, notes: answer.notes || '', findings: result.findings });
        await record({ attempts });
        if (result.saved) savedRevision = result.revision;
        // The scene changed under the answer: ask again from it as it is now, with nothing to fix in it yet.
        else beatFindings = result.changed ? [] : result.findings.filter((f) => f.severity === 'error');
        current = { ...context, ...(await readWorldScene(projectId)) };
      }
      if (!savedRevision) {
        if (saved) break;
        throw new Error(beatFindings.length
          ? `The animator's beats kept failing the checks: ${beatFindings.map((f) => f.message).join(' ')}`.slice(0, 1500)
          : 'The scene kept changing while the animator worked. Animate again once it is settled.');
      }
      saved = true;
      const unchanged = () => {
        if (current.revision !== savedRevision) {
          throw new Error('The scene changed while its beats were rendered or reviewed, so the review would not match them. Animate again.');
        }
      };
      unchanged();
      const beats = planBeats(current.data).beats;
      signal.throwIfAborted();
      const sheets = await render(context.project.scene.filmId, context.owner, signal, reviewedBeats(beats), dir);
      if (!sheets.length) throw new Error('The beats rendered no contact sheets to review.');
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      const verdict = await review(buildBeatReviewPrompt(current, beats, sheets), sheets.map((sheet) => sheet.path));
      signal.throwIfAborted();
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      // Which beats the verdict saw: a pass on a sample is a pass on those beats, not the whole list.
      reviews.push({ round, verdict: verdict.verdict, findings: verdict.findings, beatsShown: sheets.map((sheet) => sheet.beat), beatCount: beats.length });
      await record({ reviews });
      reviewFindings = blocking(verdict.findings);
      if (!reviewFindings.length) break;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const last = reviews.at(-1);
  return {
    attempts, reviews, verdict: last?.verdict ?? null, findings: last?.findings ?? [],
    coverage: last ? { beatsShown: last.beatsShown, beatCount: last.beatCount } : null,
  };
}
