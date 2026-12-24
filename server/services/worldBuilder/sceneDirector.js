/**
 * The Director (#25623): an agent turns a person's direction ("warm dusk light,
 * push in over her shoulder as she opens the book") into the scene's
 * `direction` in src/world.json: its shots, framings and lights, as data,
 * never as code. No model is rebuilt.
 *
 * It runs the shared scene loop (sceneReviewLoop.js): each answer is checked
 * (`applyWorldDirection`) before it is saved onto the world.json it was made
 * from; the saved direction is rendered as one contact sheet per shot (its
 * start, middle and end) and the reviewer checks the sheets against the
 * instruction; blocker or major findings send it back. Prompts are built here
 * and nowhere else, so the compose preview and the run send the same text.
 */
import { planBeats } from '../../lib/worldBuilder/sceneBeats.js';
import {
  CAMERA_MOVES, LIGHTING_PRESETS, MIN_SHOT_SECONDS, SHOT_FRAMINGS,
} from '../../lib/worldBuilder/sceneDirection.js';
import { findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { applyWorldDirection, readWorldScene } from './sceneAssembly.js';
import { imageList, sceneItems, sceneLines } from './sceneAssembler.js';
import { MAX_REVIEW_SHEETS, runSceneReviewLoop, spreadSample } from './sceneReviewLoop.js';

const fixed = (n) => Number(n.toFixed(2));
// The scene's own shots when it has no directed ones: three equal parts of the timeline.
const DEFAULT_SHOTS = [['wide', 'Wide'], ['plan', 'Plan'], ['hero', 'Hero']];

/** What the director works from: the scene as world.json has it, its timeline's length and the instruction. `sees`: its AI is shown its last shots. */
export async function directorContext(projectId, brief, { sees = false } = {}) {
  const scene = await readWorldScene(projectId);
  const { requireFilmProject } = await import('../codeAnimation/films.js');
  const durationSec = (await requireFilmProject(scene.project.scene.filmId)).film?.timeline?.durationSec || 0;
  return { ...scene, items: await sceneItems(scene.data), brief, durationSec, sees, images: [] };
}

/**
 * The shots the scene film cuts `data` into over `durationSec`, as the world starter does
 * (kit/layout.py `shots`): `[{ index, label, framing, start, end }]`.
 */
export function sceneShots(data, durationSec) {
  const directed = data.direction?.shots || [];
  const out = [];
  for (const shot of directed) {
    if (shot.start >= durationSec || (out.length && shot.start <= out.at(-1).start)) continue;
    if (out.length) out.at(-1).end = shot.start;
    out.push({ index: out.length, label: shot.label, framing: shot.framing, start: shot.start, end: durationSec });
  }
  if (out.length) return out;
  return DEFAULT_SHOTS.map(([framing, label], i) => ({ index: i, label, framing, start: (durationSec * i) / 3, end: (durationSec * (i + 1)) / 3 }));
}

const LIGHTS_IN_A_ROOM = 'key light (through the window side), fill (from the ceiling) and rim (behind, toward the camera)';
const LIGHTS_OUTDOORS = 'key light (the sun or moon), fill (the light of the sky) and rim (a light from behind)';

/** What happens in the scene, one line a beat. */
function actionLines({ data }) {
  const beats = data.beats?.length ? planBeats(data).beats : [];
  return [
    beats.length ? 'What happens (the beats, which the direction does not change):' : 'Nothing moves in the scene yet.',
    ...beats.map((b) => `- ${fixed(b.start)} to ${fixed(b.end)} s: ${[b.actor, b.kind, b.action, b.prop, b.anchor].filter(Boolean).join(' ')}`),
  ];
}

const directionText = (data) => (data.direction ? JSON.stringify(data.direction) : 'none yet: the scene is shot Wide, Plan and Hero in three equal parts, in plain light.');

/** The director prompt. `findings` are the checks the last answer failed; `reviewFindings` what the reviewer saw in `sheets`, the last direction's shots. */
export function buildDirectorPrompt(context, { findings = [], reviewFindings = [], sheets = [] } = {}) {
  const { data } = context;
  return [
    'You are directing how a 3D scene in Blender is shot and lit: its shots, their framing and camera moves, and its lighting.',
    ...sceneLines(context),
    `The scene's timeline is ${fixed(context.durationSec)} s long.`,
    ...actionLines(context),
    `The scene's direction now: ${directionText(data)}`,
    ...(sheets.length ? ['', 'The attached images are contact sheets of your last direction, each shot at its start, middle and end:', imageList(sheets)] : []),
    '',
    'The direction is JSON with two optional parts:',
    `- "shots": a list of {"id","label","start","framing","subject"?,"anchor"?,"over"?,"fovDeg"?,"move"?}. Each shot runs from its start to the next shot's start, the last to the end of the timeline; the first starts at 0 and each starts at least ${MIN_SHOT_SECONDS} s after the one before. id is lowercase letters, digits, "_" or "-". framing is one of ${SHOT_FRAMINGS.join(', ')}: wide, plan (straight down) and hero frame the whole scene; full (all of it), medium, close_up (the face), over_shoulder and dolly (tracking beside it) frame a subject (a placed asset's slug, followed as the beats move it) or an anchor, as large in the frame whatever its size, from the side with a clear view. over_shoulder also names "over", the cast member whose shoulder the camera looks past. fovDeg (5-120) sets the lens; move is ${CAMERA_MOVES.join(', ')}. Leave "shots" out to keep the scene's Wide, Plan and Hero shots.`,
    `- "lighting": {"preset","key"?,"fill"?,"rim"?,"colorTempK"?,"worldStrength"?,"practicals"?}. preset is one of ${LIGHTING_PRESETS.join(', ')}. key, fill and rim (0-4) scale the preset's ${data.room.outdoors ? LIGHTS_OUTDOORS : LIGHTS_IN_A_ROOM}; colorTempK (1500-12000) colors the key; worldStrength (0-5) is how bright the sky is, about 1 as it comes; practicals are lamps just above placed assets: [{"slug","watts"?,"colorTempK"?}]. Leave "lighting" out for plain light.`,
    'Cut on the action: put a shot\'s start where the beats make something worth seeing, and frame the one doing it. Keep what the instruction does not ask to change.',
    '',
    `The instruction: ${context.brief}`,
    ...(findings.length ? ['', 'Your last direction failed these checks; fix every one:', ...findings.map((f) => `- ${f.message}`)] : []),
    ...(reviewFindings.length ? ['', 'A reviewer looked at contact sheets of the last direction and found:', findingsBrief(reviewFindings)] : []),
    '',
    'Answer with JSON only: {"direction":{"shots":[…],"lighting":{…}},"notes":"<one or two sentences on the direction>"}. The direction replaces the scene\'s; answer "direction": null to go back to the scene\'s own shots and lights.',
  ].join('\n');
}

/** The reviewer prompt for contact sheets of the saved direction's shots. */
export function buildDirectionReviewPrompt(context, shots, items, sheets) {
  return [
    'You are reviewing how a 3D scene built in Blender is shot and lit.',
    ...sceneLines(context),
    ...actionLines(context),
    '',
    `The instruction: ${context.brief}`,
    `The direction: ${directionText(context.data)}`,
    'The shots, in order:',
    ...shots.map((s) => `Shot ${s.index + 1}: ${s.label} (${s.framing}, ${fixed(s.start)} to ${fixed(s.end)} s)`),
    '',
    'The attached images, in order:',
    imageList(sheets),
    '',
    `Each image is a contact sheet of one shot: its start, middle and end, left to right.${shots.length > items.length
      ? ` Only shots ${items.map((item) => item.shot).join(', ')} of ${shots.length} are shown; judge only what they show.` : ''}`,
    'Check that the shots and light do what the instruction asks and look really filmed: the subject in frame and readable, the camera not inside a wall or furniture, the light\'s mood and color as asked, nothing black or blown out, and the cuts landing on the action. Name the shot in each finding\'s target, such as "shot 2".',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"shot <n>","summary":"<what is wrong>","suggestedFix":"<what to change in the direction>"}]}. Use an empty findings list when the direction is right.',
  ].join('\n');
}

const shotItem = (shot) => ({
  name: `Shot ${shot.index + 1}`, file: `shot-${shot.index + 1}.png`, start: shot.start, end: shot.end, shot: shot.index + 1,
  label: `shot ${shot.index + 1}, ${shot.label} (${shot.framing}, ${fixed(shot.start)} to ${fixed(shot.end)} s)`,
});

/**
 * Direct the scene from the instruction, check it, render and review it. `ask(prompt, screenshots)` returns the
 * director's parsed answer and `review(prompt, screenshots)` the reviewer's; `record(patch)` keeps progress.
 */
export function runSceneDirection({ projectId, context, ask, review, record, signal, render }) {
  const shotsOf = (current) => sceneShots(current.data, context.durationSec);
  return runSceneReviewLoop({
    projectId, context, ask, review, record, signal, render,
    prompt: buildDirectorPrompt,
    save: (answer, options) => applyWorldDirection(projectId, answer.direction, options),
    reviewItems: (current) => {
      const shots = shotsOf(current);
      return { items: spreadSample(shots, MAX_REVIEW_SHEETS).map(shotItem), total: shots.length };
    },
    reviewPrompt: (current, items, sheets) => buildDirectionReviewPrompt(current, shotsOf(current), items, sheets),
    coverage: (items, total) => ({ shotsShown: items.map((item) => item.shot), shotCount: total }),
  });
}
