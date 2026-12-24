/**
 * The Animator (#25622): an agent turns a person's brief into the scene's
 * beats (walk to an anchor, sit, pick up, read, put down...), as data for
 * src/world.json, never as code. It runs the shared scene loop (sceneReviewLoop.js).
 *
 * Each answer is checked by `saveWorldBeats` (the same plan the scene kit
 * plays) before it is saved; beats that fail go back to the agent with the
 * findings, up to MAX_ASSEMBLE_ATTEMPTS times. Saved beats are looked at one by
 * one, from cameras of their own (sceneLooks.js), and the reviewer checks them
 * against the brief; blocker or major findings send the beats back for up to
 * MAX_REVIEW_ROUNDS more rounds. The last beats that passed the checks are what
 * stay. Prompts are built here and nowhere else, so the compose preview and the
 * run send the same text.
 */
import { ServerError } from '../../lib/errorHandler.js';
import {
  BEAT_DEFAULT_SECONDS, MIN_WALK_SECONDS, WALK_SPEED_MPS, planBeats,
} from '../../lib/worldBuilder/sceneBeats.js';
import { findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { readWorldScene, saveWorldBeats } from './sceneAssembly.js';
import { ANCHOR_FIELDS, READ_THE_MAP, assetsInMotion, imageList, sceneItems, sceneLines, scenePlaceMap } from './sceneAssembler.js';
import { beatLooks, renderLookSheets } from './sceneLooks.js';
import { runSceneReviewLoop } from './sceneReviewLoop.js';

const fixed = (n) => Number(n.toFixed(2));

/**
 * What the animator works from: the scene as world.json has it, each asset's catalog item, the brief, and when its
 * AI can see (`sees`) the map of a place outdoors and a picture of what each asset can do.
 */
export async function animatorContext(projectId, brief, { sees = false } = {}) {
  const { project, owner, data, revision } = await readWorldScene(projectId);
  if (!data.assets.some((a) => a.actions?.length)) {
    throw new ServerError('Nothing in the scene can move yet. Make one of its cast move first.', { status: 409, code: 'WORLD_SCENE_NOTHING_MOVES' });
  }
  const [map, inMotion] = sees ? await Promise.all([scenePlaceMap(project, data), assetsInMotion(project, data)]) : [null, []];
  return { project, owner, data, revision, items: await sceneItems(data), brief, sees, images: [...(map ? [map] : []), ...inMotion], map: Boolean(map) };
}

const beatLine = (beat) => {
  const { index, end, ...fields } = beat;
  return `Beat ${index + 1} (${fixed(beat.start)} to ${fixed(end)} s): ${JSON.stringify(fields)}`;
};

function motionLines({ data, images }) {
  return [
    ...(data.anchors.length ? [] : ['Without anchors, walks and put-downs have nowhere to go: the scene has to be arranged first.']),
    'What each asset\'s rig can play:',
    ...data.assets.map((a) => `- ${a.slug} (${a.type}): ${a.actions?.length ? a.actions.join(', ') : 'not rigged, so it cannot move'}`),
    ...(images.some((image) => image.actions) ? ['The images in motion show what each action looks like and the pose it ends in. Choose the actions by what you see there.'] : []),
  ];
}

/**
 * The animator prompt. `beatFindings` are the checks the last answer failed; `reviewFindings` are what the reviewer
 * saw in `sheets`, the pictures of the last saved beats, which are attached after the context's images.
 */
export function buildAnimatorPrompt(context, { beatFindings = [], reviewFindings = [], sheets = [] } = {}) {
  const current = context.data.beats?.length ? planBeats(context.data).beats : [];
  const images = [...context.images, ...sheets.map((sheet) => ({ label: `your last beats, ${sheet.label}` }))];
  return [
    'You are directing the action of a 3D scene in Blender: what the cast and props do over the scene\'s timeline, as a list of beats.',
    ...sceneLines(context),
    ...motionLines(context),
    ...(images.length ? ['', 'The attached images, in order:', imageList(images)] : []),
    '',
    'Beat kinds (times are seconds from the start of the scene; "seconds" is optional and has a default):',
    `- {"kind":"walk_to","actor","anchor","start","speedMps"?}: the actor walks to the anchor and turns to its facing, at ${WALK_SPEED_MPS} m/s unless speedMps is given, so a walk lasts its distance over its speed (at least ${MIN_WALK_SECONDS} s). It goes down into the water to an anchor below 0 and up out of it to one at 0. Plays walk.`,
    `- {"kind":"sit","actor","anchor"?,"start","seconds"?}: sits where it stands, or steps to a seat anchor first (${BEAT_DEFAULT_SECONDS.sit} s); whoever lies sits up. Plays sit.`,
    `- {"kind":"lie","actor","anchor"?,"toward"?,"start","seconds"?}: lies down where it is, or on an anchor's surface such as a bed, on its back with its head away from where it faces, or toward "front", "left" or "right" (${BEAT_DEFAULT_SECONDS.lie} s). Goes limp as it does where its rig lists lie.`,
    `- {"kind":"stand","actor","anchor"?,"start","seconds"?}: gets up from sitting or lying (${BEAT_DEFAULT_SECONDS.stand} s), where it is or at an anchor, such as one beside the bed.`,
    `- {"kind":"pick_up","actor","prop","start","seconds"?}: reaches for the prop and takes it in its right hand (${BEAT_DEFAULT_SECONDS.pick_up} s). Plays reach, then carry. One prop per actor.`,
    `- {"kind":"place_on","actor","prop","anchor","start","seconds"?}: puts the held prop down at a surface anchor (${BEAT_DEFAULT_SECONDS.place_on} s). Plays reach.`,
    `- {"kind":"read","actor","prop","start","seconds"?,"action"?}: holds the held prop up and plays its action (open unless named) for the beat, closing it at the end (${BEAT_DEFAULT_SECONDS.read} s).`,
    `- {"kind":"use","prop","action","start","seconds"?,"repeat"?,"reverse"?}: a prop plays one of its own actions, backward with reverse (${BEAT_DEFAULT_SECONDS.use} s for each repeat).`,
    `- {"kind":"act","actor","action","start","seconds"?,"repeat"?,"reverse"?}: the actor plays one of its own actions, such as talk, over its other beats (${BEAT_DEFAULT_SECONDS.act} s for each repeat). The pose an action ends in stays until another beat moves those parts, or until you play it with reverse.`,
    'Repeat a short action to fill the time. "seconds" is then all the repeats together: "seconds":2,"repeat":5 opens and closes a talking mouth five times in two seconds.',
    'Rules: an actor is a placed character and a prop a placed object, named by slug; use only the actions their rigs list; an actor does one beat at a time, apart from act, and a prop is in one beat at a time, so start each beat after the ones before it end; whoever sits or lies stands before it walks; an actor picks a prop up before it reads or puts it down; go only to anchors that exist or that you add. Leave natural pauses between beats so the action reads.',
    `Where the action needs a place that has no anchor yet, add one in "anchors": ${ANCHOR_FIELDS}. You may move the ones you added yourself by giving them again, but no others.`,
    ...(context.map ? [READ_THE_MAP] : []),
    ...(current.length ? ['', 'The scene\'s beats now:', ...current.map(beatLine)] : ['', 'The scene has no beats yet.']),
    '',
    `The brief: ${context.brief}`,
    ...(current.length ? ['Keep what neither the brief nor a finding asks to change.'] : []),
    ...(beatFindings.length ? ['', 'Your last beats failed these checks; fix every one:', ...beatFindings.map((f) => `- ${f.message}`)] : []),
    ...(reviewFindings.length ? ['', 'A reviewer looked at pictures of the last beats and found:', findingsBrief(reviewFindings)] : []),
    '',
    'Answer with JSON only: {"beats":[{"kind":"…",…}],"anchors":[{"id":"…","label":"…","position":[x,y,z],"facingDeg":0,"slug":"…"|null}],"notes":"<one or two sentences on the action>"}. The beats replace the scene\'s beats. Leave "anchors" out when you add none.',
  ].join('\n');
}

/** The numbers of the beats that `looks` show. */
const beatsShown = (looks) => [...new Set(looks.flatMap(({ beat }) => (beat ? [beat] : [])))];

/** The reviewer prompt for the `sheets` of `looks` at the saved beats. */
export function buildBeatReviewPrompt(context, beats, looks, sheets) {
  const shown = beatsShown(looks);
  return [
    'You are reviewing the action of a 3D scene built in Blender.',
    ...sceneLines(context),
    '',
    `The brief: ${context.brief}`,
    'The beats, in play order:',
    ...beats.map(beatLine),
    '',
    'The attached images, in order:',
    imageList(sheets),
    '',
    `Each row shows three moments, left to right: a beat's start, middle and end, or a repeated action at three points of its movement.${beats.length > shown.length
      ? ` Only beats ${shown.join(', ')} of ${beats.length} are shown; judge only what they show, and say in a finding when the brief cannot be checked from them.` : ''}`,
    'Each row has a camera of its own, set up only for this check, that follows whoever acts. The film\'s cameras and light are chosen later: leave framing and light out of your findings.',
    'Check that the action does what the brief asks and reads as living figures moving: on the ground or on the seat, facing where they go and what they use, not passing through furniture, walls or each other; a held prop in the hand, not floating or left behind; a put-down prop resting on its surface; and each action large and long enough to see. Name the beat in each finding\'s target, such as "beat 2".',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"beat <n>","summary":"<what is wrong>","suggestedFix":"<what to change in the beats>"}]}. Use an empty findings list when the action is right.',
  ].join('\n');
}

/**
 * Write the scene's beats from the brief, check them, render and review them
 * (`runSceneReviewLoop`). `ask(prompt, screenshots)` returns the animator's parsed answer and
 * `review(prompt, screenshots)` the reviewer's; `record(patch)` keeps progress on the run.
 */
export function runSceneAnimation({ projectId, context, ask, review, record, signal, render = renderLookSheets }) {
  // The anchors this run added: only those may a later answer move, and they go once no beat needs them.
  const added = new Set();
  return runSceneReviewLoop({
    projectId, context, ask, review, record, signal, render,
    prompt: (current, { findings, ...last }) => buildAnimatorPrompt(current, { beatFindings: findings, ...last }),
    save: async ({ beats, anchors = [] }, options) => {
      const result = await saveWorldBeats(projectId, beats, { ...options, anchors, replaceable: added });
      if (result.saved) for (const { id } of anchors) added.add(id);
      return result;
    },
    reviewItems: (current) => {
      const { beats } = planBeats(current.data);
      return { items: beatLooks(beats), total: beats.length };
    },
    reviewPrompt: (current, looks, sheets) => buildBeatReviewPrompt(current, planBeats(current.data).beats, looks, sheets),
    coverage: (looks, total) => ({ beatsShown: beatsShown(looks), beatCount: total }),
  });
}
