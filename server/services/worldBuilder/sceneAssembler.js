/**
 * The Assembler (#25621): an agent lays out the world's scene (where each
 * asset stands, the named anchors later stages aim at, and the wide camera)
 * as data for src/world.json, never as code.
 *
 * It runs the shared scene loop (sceneReviewLoop.js): each answer is checked by
 * `checkSceneLayout` before it is saved, and the saved layout is rendered from
 * three sides for the reviewer, who compares it with the environment's views;
 * blocker or major findings send it back. Prompts are built here and nowhere
 * else, so the compose preview and the run send the same text.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { viewImages } from '../../lib/catalog/catalogSurfaceMaps.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { heldByHand } from '../../lib/worldBuilder/sceneLayout.js';
import { findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { readMotion, readRenders } from './assetBuilder.js';
import { placeMap } from './placeMap.js';
import { conceptContext, worldLines } from './reviewLoop.js';
import { applyWorldLayout, readWorldScene } from './sceneAssembly.js';
import { renderSceneLooks } from './sceneRenders.js';
import { runSceneReviewLoop } from './sceneReviewLoop.js';

// Assets shown from the front, so the agent sees what each is and which way it faces.
const MAX_ASSET_IMAGES = 8;
const DESCRIPTION_CHARS = 400;

const describe = (item) => String(item?.payload?.description || item?.payload?.physicalDescription || '').trim().slice(0, DESCRIPTION_CHARS);
const fixed = (n) => Number(n.toFixed(2));

/** Each scene asset's catalog item by catalog id (null when it is gone), for the asset descriptions. */
export async function sceneItems(data) {
  const items = new Map();
  for (const asset of data.assets) items.set(asset.catalogId, await getIngredient(asset.catalogId).catch(() => null));
  return items;
}

/** What `read(modelId, buildId)` gives for the model an asset's item has now, or null without one. */
async function ofModel(project, asset, read) {
  const id = project.concepts.find((c) => c.catalogId === asset.catalogId)?.blenderModelId;
  if (!id) return null;
  const { requireBlenderModel } = await import('../blenderModels/models.js');
  const buildId = (await requireBlenderModel(id).catch(() => null))?.publishedBuildId;
  return buildId ? read(id, buildId) : null;
}

/** The map of the scene's place from above, for a prompt, or null: a room from above is its ceiling. */
export async function scenePlaceMap(project, { assets, room }) {
  const shell = room.outdoors === false ? null : assets.find((a) => a.slug === room.shell);
  return shell ? ofModel(project, shell, (id, buildId) => placeMap(id, buildId, shell.sizeMeters)) : null;
}

/** What the scene's assets look like playing the actions they have there, as images for a prompt. */
export async function assetsInMotion(project, { assets }) {
  const sheets = await Promise.all(assets.filter((a) => a.actions?.length).slice(0, MAX_ASSET_IMAGES).map(async (asset) => {
    const sheet = await ofModel(project, asset, (id, buildId) => readMotion(id, buildId, asset.slug));
    // The item's model can be newer than the scene's copy of it, and play more.
    return sheet?.actions.every((id) => asset.actions.includes(id)) ? sheet : null;
  }));
  return sheets.filter(Boolean);
}

/** What a prompt says about reading that map. */
export const READ_THE_MAP = 'Read where the place\'s water, open ground, rocks and plants are off the map, and take every position from it.';

/** What an anchor is made of, for the agents that write one. */
export const ANCHOR_FIELDS = 'an id in lowercase snake_case (such as desk_chair or shelf_front), a short label, a position (Z = 0 for a standing spot, below 0 for one in the water, as deep as whoever goes there stands or swims, the surface height for an item spot or a bed), facingDeg (the way a figure there faces, same convention as rotationDeg) and the slug of the asset it belongs to, or null';

/**
 * What the assembler works from: the world, the scene's data, each asset's
 * description, and the images in order: the environment's views and depth
 * map, the map of a place outdoors, then each asset from the front (its view, or a picture of
 * its model). `revision` is the world.json the layout is made from, `brief` what the person
 * asked for, if anything.
 */
export async function assemblerContext(projectId, brief) {
  const { project, owner, data, revision } = await readWorldScene(projectId);
  const items = await sceneItems(data);
  const images = [];
  const place = project.concepts.find((c) => c.type === 'place');
  if (place) {
    const room = await conceptContext(place.catalogId, { mapsPerType: 1, skipFailed: true }).catch(() => null);
    for (const image of room?.images || []) {
      if (image.type && image.type !== 'depth') continue;
      images.push({ label: `environment ${image.label}`, mediaKey: image.mediaKey, path: image.path });
    }
  }
  const map = await scenePlaceMap(project, data);
  if (map) images.push(map);
  for (const asset of data.assets.filter((a) => a.slug !== data.room.shell).slice(0, MAX_ASSET_IMAGES)) {
    const front = viewImages(await listMediaForIngredient(asset.catalogId).catch(() => [])).front;
    const path = front ? resolveImageInputPath(front.mediaKey) : null;
    if (path) images.push({ label: `${asset.slug} front view`, mediaKey: front.mediaKey, path });
    else images.push(...await ofModel(project, asset, (id, buildId) => readRenders(id, buildId, `${asset.slug}, its model`, ['front'])) || []);
  }
  return { project, owner, data, revision, items, images, map: Boolean(map), brief };
}

export const imageList = (images) => images.map((image, i) => `Image ${i + 1}: ${image.label}`).join('\n');

const openingText = (o) => `a ${o.kind} in the ${o.wall} wall, ${fixed(o.widthM)} m wide and ${fixed(o.heightM)} m high, centered ${fixed(o.offsetM)} m along it${o.sillM ? `, ${fixed(o.sillM)} m above the floor` : ''}`;
const plainRoom = (room) => `Plain floor and back, left and right walls; the front (-Y) is open for the camera. ${
  room.openings?.length ? `Openings: ${room.openings.map(openingText).join('; ')}.` : 'No doors or windows yet.'} ${room.ceiling ? 'It has a ceiling.' : 'No ceiling yet.'}`;

/** The place the assets stand in: a room, or outdoors. */
const placeLines = (room) => (room.outdoors ? [
  `The scene is outdoors, about ${fixed(room.widthM)} m wide (X) and ${fixed(room.depthM)} m deep (Y), under an open sky: no walls, no ceiling. `
    + (room.shell ? `The environment model "${room.shell}" is the place itself: it stays at [0, 0, 0], rotation 0, and its land goes on past its edge to the horizon. Its water, rocks, hills and plants are part of it, not assets.`
      : 'The ground is plain and flat and goes on to the horizon.'),
  `Wide camera: ${fixed(room.cameraHeightM)} m above the ground, ${fixed(room.fovDeg)} degree field of view, in front of the scene looking toward +Y, back far enough to frame everything placed. Where something hides a placed asset, it goes up to 30 degrees round or higher.`,
  'Coordinates are meters with Z up, centered on X = Y = 0: X runs from left (-width/2) to right (+width/2), Y from the front, where the camera is (-depth/2), to the back (+depth/2). Z is the height above the ground right there: 0 stands on it, however high the land rises.',
] : [
  `Room: ${fixed(room.widthM)} m wide (X), ${fixed(room.depthM)} m deep (Y), ${fixed(room.heightM)} m high (Z). `
    + (room.shell ? `The environment model "${room.shell}" is the room itself: it stays at [0, 0, 0], rotation 0.` : plainRoom(room)),
  `Wide camera: ${fixed(room.cameraHeightM)} m high, ${fixed(room.fovDeg)} degree field of view, standing at the open front looking toward +Y.`,
  'Coordinates are meters with Z up. The floor is Z = 0, centered on X = Y = 0: X runs from the left wall (-width/2) to the right wall (+width/2), Y from the open front (-depth/2) to the back wall (+depth/2).',
]);

export function sceneLines({ project, data, items }) {
  const placed = new Map(data.placements.map((p) => [p.slug, p]));
  return [
    ...worldLines(project),
    ...placeLines(data.room),
    'A placement\'s position is the middle of the ground the asset covers, at its lowest point. rotationDeg turns it about Z, counterclockwise from above: 0 faces its front toward -Y (the camera), 90 toward +X, 180 toward the back, -90 toward -X.',
    'An asset stands upright unless its placement has a tip, which tips it over toward one of its own sides before it is turned (its left is +X at rotationDeg 0): {"toward":"back","deg":90} lies on its back, toward "front" on its face, toward "left" or "right" on that side; 5 to 20 degrees lean, 180 is upside down. It rests on whatever is lowest then, and what lies on a slope goes with the slope.',
    'Assets (slug, name, type, size X by Y by Z when upright and unturned, current placement, description):',
    ...data.assets.map((asset) => {
      const p = placed.get(asset.slug);
      const where = p ? `at [${p.position.map(fixed).join(', ')}] turned ${p.rotationDeg}${p.tip ? `, tipped ${fixed(p.tip.deg)} toward its ${p.tip.toward}` : ''}` : 'not placed';
      const text = describe(items.get(asset.catalogId));
      return `- ${asset.slug}: ${asset.name} (${asset.type}), ${fixed(asset.sizeMeters.x)} x ${fixed(asset.sizeMeters.y)} x ${fixed(asset.sizeMeters.z)} m, ${where}${text ? `. ${text}` : ''}`;
    }),
    ...(data.anchors.length ? [
      'Anchors now (id, label, position, the way a figure there faces, the asset it belongs to):',
      ...data.anchors.map((a) => `- ${a.id}: ${a.label}, at [${a.position.map(fixed).join(', ')}], facing ${a.facingDeg}${a.slug ? `, on ${a.slug}` : ''}`),
    ] : ['No anchors yet.']),
  ];
}

/** What the person placed or took out of the scene by hand, in a sentence; null when there is nothing. */
function byHandText(data) {
  const placed = new Set(data.placements.map((p) => p.slug));
  const held = [...heldByHand(data)];
  const [there, gone] = [held.filter((slug) => placed.has(slug)).join(', '), held.filter((slug) => !placed.has(slug)).join(', ')];
  return held.length ? `By hand, the person ${[there && `placed ${there}`, gone && `took ${gone} out of the scene`].filter(Boolean).join(' and ')}.` : null;
}

const ARRANGE_ROOM = [
  'Arrange the room as the environment images show and as such a place is really used: furniture against walls or where it would stand, facing the way it is used, chairs at their tables, things that sit on furniture resting on top of it, characters standing, sitting or lying where they would be. Keep clear paths to walk.',
  'Rules: place every asset exactly once; keep each inside the room; each stands or lies on the floor (Z = 0) or exactly on top of another asset (Z = that asset\'s top); no two assets pass through each other.',
];
const ARRANGE_OUTDOORS = [
  'Arrange the assets as the environment images show and as they would really be there: on ground that carries them or in the water they swim in, clear of the place\'s own rocks, hills and plants, facing what they are busy with, near enough to each other to share a picture. Keep clear paths to walk.',
  'Rules: place every asset exactly once; each stands or lies on the ground (Z = 0) or exactly on top of another asset (Z = that asset\'s top); a Z below 0 puts it partly into the ground or water, and only what flies or hangs has air under it; no two assets pass through each other.',
];

/**
 * The assembler prompt. `findings` are the checks the last answer failed; `reviewFindings` are what the
 * reviewer saw in `sheets`, the renders of the last saved layout, which are attached after the context's images.
 */
export function buildAssemblerPrompt(context, { findings = [], reviewFindings = [], sheets = [] } = {}) {
  const { room } = context.data;
  const images = [...context.images, ...sheets.map(({ label }) => ({ label: `your last layout, ${label}` }))];
  // Decided once, by the first arrangement or the person; after that only a brief changes it.
  const undecided = room.outdoors === undefined;
  const plainWalls = !room.shell && !room.outdoors;
  const byHand = byHandText(context.data);
  return [
    'You are laying out a 3D scene in Blender: where each asset stands, and the named anchors the animation and camera stages will use.',
    ...sceneLines(context),
    '',
    images.length ? 'The attached images, in order:' : 'No images are attached.',
    ...(images.length ? [imageList(images)] : []),
    '',
    ...(undecided ? [
      'First decide whether the scene is outdoors, and answer "outdoors". true: it is in the open air, such as a beach, a street or a forest. The walls and ceiling then give way to sky and land out to the horizon, Z = 0 is the ground right there, a Z below 0 puts something partly into the ground or water, and nothing has to stay inside the room. false: it is a room.',
    ] : []),
    ...(room.outdoors ? ARRANGE_OUTDOORS : ARRANGE_ROOM),
    ...(context.map ? [READ_THE_MAP] : []),
    ...(byHand ? [`${byHand} That stays exactly so, even where a rule here says otherwise: leave these out of "placements", keep what one of them stands on under it, and arrange the rest around them.${
      context.brief ? ' Only when the brief asks to change one of them, or moves what it stands on or the walls around it, give it its new place and name it in "moved": what stands on something goes with it.' : ''}`] : []),
    `Anchors are named points the later stages aim at: where a character stands or sits to use something (in front of a shelf, at a chair), spots on surfaces where an item is put down, and where characters enter or wait. Give each ${ANCHOR_FIELDS}. Keep anchors that still fit and add the ones the scene needs.`,
    `You may also set the wide camera's height and field of view so the shot shows the ${room.outdoors ? 'place' : 'room'} as the environment's front view does.`,
    ...(plainWalls ? [
      'The room is plain, so you also build its shell as the environment images show: give "openings" for every door and window in the back, left and right walls (wall, kind, offsetM = its center along the wall from the wall\'s center, toward +X on the back wall and toward the back on the side walls, widthM, heightM, sillM = its bottom edge above the floor, 0 for a door), and "ceiling": true when the room has one. Keep the floor in front of each door clear.',
    ] : []),
    ...(findings.length ? ['', `Your last layout failed these checks; fix every one${
      !byHand ? '' : context.brief ? ', and change what the person placed or took out only as said above' : ' without changing what the person placed or took out'}:`, ...findings.map((f) => `- ${f.message}`)] : []),
    ...(reviewFindings.length ? ['', 'A reviewer looked at renders of the last layout and found:', findingsBrief(reviewFindings)] : []),
    ...(context.brief ? ['', `The brief: ${context.brief}`] : []),
    ...(context.brief && context.data.anchors.length ? ['Keep what neither the brief nor a finding asks to change.'] : []),
    '',
    `Answer with JSON only: {"placements":[{"slug":"…","position":[x,y,z],"rotationDeg":0,"tip":{"toward":"front"|"back"|"left"|"right","deg":0}}],"anchors":[{"id":"…","label":"…","position":[x,y,z],"facingDeg":0,"slug":"…"|null}],${byHand && context.brief ? '"moved":["…"],' : ''}"camera":{"cameraHeightM":0,"fovDeg":0},${undecided || context.brief ? '"outdoors":true|false,' : ''}${
      plainWalls ? '"openings":[{"wall":"back"|"left"|"right","kind":"door"|"window","offsetM":0,"widthM":0,"heightM":0,"sillM":0}],"ceiling":true,' : ''}"notes":"<one or two sentences on the arrangement>"}. ${
      `Give a tip only to what does not stand upright. Omit ${['camera', ...(!undecided && context.brief ? ['outdoors'] : []), ...(plainWalls ? ['openings', 'ceiling'] : [])].join(' or ')} to keep it as it is.`}`,
  ].join('\n');
}

/** The reviewer prompt for renders of a laid-out scene. */
function buildSceneReviewPrompt(context, references, renders) {
  const byHand = byHandText(context.data);
  return [
    'You are reviewing the layout of a 3D scene built in Blender.',
    ...sceneLines(context),
    ...(context.brief ? ['', `The brief, which goes before the references: ${context.brief}`] : []),
    ...(byHand ? ['', `${byHand} That is their choice, so it is no finding${context.brief ? ' unless the brief is about it' : ''}.`] : []),
    '',
    'The attached images, in order:',
    imageList([...references, ...renders]),
    '',
    `The first ${references.length} image(s) are references: the environment and the assets as designed. The rest are renders of the scene: Wide from the camera, Plan from above, Hero closer in.`,
    `${context.data.room.outdoors
      ? 'Check that the arrangement matches the environment images and reads as a real place: assets where they would be, on ground that carries them or in the water they swim in, facing what they are busy with, nothing floating that does not fly or hang, nothing inside a rock, a hill, a plant or another asset, sizes plausible beside each other, and the wide shot framing them all.'
      : 'Check that the arrangement and the room\'s doors, windows and ceiling match the environment images and read as a real, usable place: furniture where it would stand and facing the way it is used, nothing floating, sunk into the floor, through a wall or through another asset, sizes plausible beside each other, and the wide shot framing the room.'
    } Name a missing asset as a finding too.`,
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"<asset slug, anchor id or camera>","summary":"<what is wrong>","suggestedFix":"<what to move and where>"}]}. Use an empty findings list when the layout is right.',
  ].join('\n');
}

// The whole scene from three sides, before anything in it moves.
const LAYOUT_VIEWS = [['wide', 'Wide'], ['plan', 'Plan'], ['hero', 'Hero']]
  .map(([framing, name]) => ({ id: framing, watch: { framing }, start: 0, end: 1, times: [0], label: `${name} render` }));

/** Render those views from cameras of their own, since the film's shots follow the action or a direction. */
async function renderLayoutViews(filmId, owner, signal, views, dir) {
  const files = await renderSceneLooks(filmId, owner, signal, views, dir);
  return views.map(({ label }, i) => ({ label, path: files[i][0] }));
}

/**
 * Lay out the scene, check it, render and review it (`runSceneReviewLoop`). `ask(prompt, screenshots)`
 * returns the assembler's parsed answer and `review(prompt, screenshots)` the reviewer's, who sees the
 * environment and the assets first; `record(patch)` keeps progress on the run.
 */
export function runSceneAssembly({ projectId, context, ask, review, record, signal }) {
  return runSceneReviewLoop({
    projectId, context: { ...context, sees: true }, references: context.images, ask, review, record, signal, render: renderLayoutViews,
    prompt: buildAssemblerPrompt,
    // Only the person's words can ask to change what they placed by hand.
    save: (answer, options) => applyWorldLayout(projectId, { ...answer, moved: context.brief ? answer.moved ?? [] : undefined }, options),
    reviewItems: () => ({ items: LAYOUT_VIEWS, total: LAYOUT_VIEWS.length }),
    reviewPrompt: (current, _views, renders) => buildSceneReviewPrompt(current, context.images, renders),
    coverage: () => null,
  });
}

/** Refuse an assemble run without a scene to lay out. */
export function requireSceneForAssembly(project) {
  if (!project.scene?.filmId) throw new ServerError('Make the scene first, on the Scene tab.', { status: 409, code: 'WORLD_SCENE_MISSING' });
}
