/**
 * The Assembler (#25621): an agent lays out the world's scene (where each
 * asset stands, the named anchors later stages aim at, and the wide camera)
 * as data for src/world.json, never as code.
 *
 * Each answer is checked by `checkSceneLayout` before it is saved; a layout
 * that fails goes back to the agent with the findings, up to
 * MAX_ASSEMBLE_ATTEMPTS times. A saved layout is rendered (the scene film's
 * Wide, Plan and Hero shots, one still each) and the reviewer compares the
 * stills with the environment's views; blocker or major findings send the
 * layout back for up to MAX_REVIEW_ROUNDS more rounds. The last layout that
 * passed the checks is what stays. Prompts are built here and nowhere else, so
 * the compose preview and the run send the same text.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { viewImages } from '../../lib/catalog/catalogSurfaceMaps.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { MAX_ASSEMBLE_ATTEMPTS, MAX_REVIEW_ROUNDS, findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { conceptContext, worldLines } from './reviewLoop.js';
import { applyWorldLayout, readWorldScene, sceneStills, sceneStillsAt } from './sceneAssembly.js';

// Assets whose front view is attached, so the agent sees which way each faces.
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

/**
 * What the assembler works from: the world, the scene's data, each asset's
 * description, and the images in order: the environment's views and depth
 * map, then each asset's front view. `revision` is the world.json the layout is made from,
 * `brief` what the person asked for, if anything.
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
  for (const asset of data.assets.filter((a) => a.slug !== data.room.shell).slice(0, MAX_ASSET_IMAGES)) {
    const front = viewImages(await listMediaForIngredient(asset.catalogId).catch(() => [])).front;
    const path = front ? resolveImageInputPath(front.mediaKey) : null;
    if (path) images.push({ label: `${asset.slug} front view`, mediaKey: front.mediaKey, path });
  }
  return { project, owner, data, revision, items, images, brief };
}

const imageList = (images) => images.map((image, i) => `Image ${i + 1}: ${image.label}`).join('\n');

const openingText = (o) => `a ${o.kind} in the ${o.wall} wall, ${fixed(o.widthM)} m wide and ${fixed(o.heightM)} m high, centered ${fixed(o.offsetM)} m along it${o.sillM ? `, ${fixed(o.sillM)} m above the floor` : ''}`;
const plainRoom = (room) => `Plain floor and back, left and right walls; the front (-Y) is open for the camera. ${
  room.openings?.length ? `Openings: ${room.openings.map(openingText).join('; ')}.` : 'No doors or windows yet.'} ${room.ceiling ? 'It has a ceiling.' : 'No ceiling yet.'}`;

export function sceneLines({ project, data, items }) {
  const { room } = data;
  const placed = new Map(data.placements.map((p) => [p.slug, p]));
  return [
    ...worldLines(project),
    `Room: ${fixed(room.widthM)} m wide (X), ${fixed(room.depthM)} m deep (Y), ${fixed(room.heightM)} m high (Z). `
      + (room.shell ? `The environment model "${room.shell}" is the room itself: it stays at [0, 0, 0], rotation 0.` : plainRoom(room)),
    `Wide camera: ${fixed(room.cameraHeightM)} m high, ${fixed(room.fovDeg)} degree field of view, standing at the open front looking toward +Y.`,
    'Coordinates are meters with Z up. The floor is Z = 0, centered on X = Y = 0: X runs from the left wall (-width/2) to the right wall (+width/2), Y from the open front (-depth/2) to the back wall (+depth/2).',
    'A placement\'s position is the center of the asset\'s footprint at its base. rotationDeg turns it about Z, counterclockwise from above: 0 faces its front toward -Y (the camera), 90 toward +X, 180 toward the back wall, -90 toward -X.',
    'Assets (slug, name, type, size X by Y by Z when unturned, current placement, description):',
    ...data.assets.map((asset) => {
      const p = placed.get(asset.slug);
      const where = p ? `at [${p.position.map(fixed).join(', ')}] turned ${p.rotationDeg}` : 'not placed';
      const text = describe(items.get(asset.catalogId));
      return `- ${asset.slug}: ${asset.name} (${asset.type}), ${fixed(asset.sizeMeters.x)} x ${fixed(asset.sizeMeters.y)} x ${fixed(asset.sizeMeters.z)} m, ${where}${text ? `. ${text}` : ''}`;
    }),
    data.anchors.length ? `Current anchors: ${data.anchors.map((a) => a.id).join(', ')}.` : 'No anchors yet.',
  ];
}

/**
 * The assembler prompt. `layoutFindings` are the checks the last answer failed;
 * `reviewFindings` are what the reviewer saw in renders of the last saved layout.
 */
export function buildAssemblerPrompt(context, { layoutFindings = [], reviewFindings = [] } = {}) {
  return [
    'You are laying out a 3D scene in Blender: where each asset stands in the room, and the named anchors the animation and camera stages will use.',
    ...sceneLines(context),
    '',
    context.images.length ? 'The attached images, in order:' : 'No images are attached.',
    ...(context.images.length ? [imageList(context.images)] : []),
    '',
    'Arrange the room as the environment images show and as such a place is really used: furniture against walls or where it would stand, facing the way it is used, chairs at their tables, things that sit on furniture resting on top of it, characters standing or sitting where they would be. Keep clear paths to walk.',
    'Rules: place every asset exactly once; keep each inside the room; each stands on the floor (Z = 0) or exactly on top of another asset (Z = that asset\'s top); no two assets pass through each other.',
    'Anchors are named points the later stages aim at: where a character stands or sits to use something (in front of a shelf, at a chair), spots on surfaces where an item is put down, and where characters enter or wait. Give each an id in lowercase snake_case (such as desk_chair or shelf_front), a short label, a position (Z = the floor for a standing spot, the surface height for an item spot), facingDeg (the way a figure there faces, same convention as rotationDeg) and the slug of the asset it belongs to, or null. Keep anchors that still fit and add the ones the scene needs.',
    'You may also set the wide camera\'s height and field of view so the shot shows the room as the environment\'s front view does.',
    ...(context.data.room.shell ? [] : [
      'The room is plain, so you also build its shell as the environment images show: give "openings" for every door and window in the back, left and right walls (wall, kind, offsetM = its center along the wall from the wall\'s center, toward +X on the back wall and toward the back on the side walls, widthM, heightM, sillM = its bottom edge above the floor, 0 for a door), and "ceiling": true when the room has one. Keep the floor in front of each door clear.',
    ]),
    ...(layoutFindings.length ? ['', 'Your last layout failed these checks; fix every one:', ...layoutFindings.map((f) => `- ${f.message}`)] : []),
    ...(reviewFindings.length ? ['', 'A reviewer looked at renders of the last layout and found:', findingsBrief(reviewFindings)] : []),
    ...(context.brief ? ['', `The brief: ${context.brief}`] : []),
    ...(context.brief && context.data.anchors.length ? ['Keep what neither the brief nor a finding asks to change.'] : []),
    '',
    `Answer with JSON only: {"placements":[{"slug":"…","position":[x,y,z],"rotationDeg":0}],"anchors":[{"id":"…","label":"…","position":[x,y,z],"facingDeg":0,"slug":"…"|null}],"camera":{"cameraHeightM":0,"fovDeg":0},${context.data.room.shell ? '' : '"openings":[{"wall":"back"|"left"|"right","kind":"door"|"window","offsetM":0,"widthM":0,"heightM":0,"sillM":0}],"ceiling":true,'}"notes":"<one or two sentences on the arrangement>"}. Omit camera${context.data.room.shell ? '' : ', openings or ceiling'} to keep it as it is.`,
  ].join('\n');
}

/** The reviewer prompt for renders of a laid-out scene. */
export function buildSceneReviewPrompt(context, references, stills) {
  return [
    'You are reviewing the layout of a 3D scene built in Blender.',
    ...sceneLines(context),
    ...(context.brief ? ['', `The brief, which goes before the references: ${context.brief}`] : []),
    '',
    'The attached images, in order:',
    imageList([...references, ...stills]),
    '',
    `The first ${references.length} image(s) are references: the environment and the assets as designed. The rest are renders of the scene: Wide from the camera, Plan from above, Hero closer in.`,
    'Check that the arrangement and the room\'s doors, windows and ceiling match the environment images and read as a real, usable place: furniture where it would stand and facing the way it is used, nothing floating, sunk into the floor, through a wall or through another asset, sizes plausible beside each other, and the wide shot framing the room. Name a missing asset as a finding too.',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"<asset slug, anchor id or camera>","summary":"<what is wrong>","suggestedFix":"<what to move and where>"}]}. Use an empty findings list when the layout is right.',
  ].join('\n');
}

const TERMINAL = new Set(['done', 'error', 'canceled']);

/** Wait for one of the scene film's Blender jobs to finish; Stop cancels it. Throws unless it ends done. */
async function waitForFilmJob(filmId, owner, jobId, signal) {
  const [{ codeAnimationEvents }, { blenderJobEntry }, { cancelBlenderJob }] = await Promise.all([
    import('../codeAnimation/events.js'), import('../film/jobs.js'), import('../film/queue.js'),
  ]);
  const settled = await new Promise((resolve, reject) => {
    const finish = (fn) => {
      codeAnimationEvents.off('film', onEvent);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const check = (job) => { if (job && TERMINAL.has(job.status)) finish(() => resolve(job)); };
    const onEvent = (event) => { if (event.projectId === filmId && event.kind === 'job' && event.job?.id === jobId) check(event.job); };
    const onAbort = () => {
      Promise.resolve().then(() => cancelBlenderJob(owner, jobId)).catch(() => {});
      finish(() => reject(signal.reason ?? new Error('aborted')));
    };
    if (signal.aborted) { onAbort(); return; }
    codeAnimationEvents.on('film', onEvent);
    signal.addEventListener('abort', onAbort, { once: true });
    // A job that finished before the listener was added is read from the registry.
    const entry = blenderJobEntry(owner, jobId);
    if (!entry) finish(() => reject(new Error('The scene render job was lost.')));
    else check(entry.job);
  });
  if (settled.status !== 'done') throw new Error(settled.error || `The scene ${settled.kind} was ${settled.status === 'canceled' ? 'canceled' : 'not finished'}.`);
}

/**
 * Sync the scene film and render one still of each shot; returns `[{ label, path }]`.
 * With `times` (song seconds) it renders those moments instead, in whichever shot holds
 * each, and returns `sceneStillsAt` for them.
 */
export async function renderSceneStills(filmId, owner, signal, { times = null } = {}) {
  const [{ startBlenderSync }, { enqueueBlenderRenders }] = await Promise.all([import('../film/sync.js'), import('../film/queue.js')]);
  signal.throwIfAborted();
  const sync = await startBlenderSync(owner);
  await waitForFilmJob(filmId, owner, sync.job.id, signal);
  signal.throwIfAborted();
  const { jobs } = await enqueueBlenderRenders(owner, { quality: 'still', ...(times ? { times } : {}) });
  await Promise.all(jobs.map((job) => waitForFilmJob(filmId, owner, job.id, signal)));
  if (times) return sceneStillsAt(owner, times);
  const stills = (await sceneStills(owner)).map(({ label, absolute }) => ({ label: `${label} render`, path: absolute }));
  if (!stills.length) throw new Error('The scene rendered no stills to review.');
  return stills;
}

const blocking = (findings) => findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');

/**
 * Lay out the scene, check it, render and review it. `ask(prompt, screenshots)`
 * returns the assembler's parsed answer and `review(prompt, screenshots)` the
 * reviewer's; `record(patch)` keeps progress on the run. Returns the run's result.
 *
 * Each answer is saved only onto the world.json it was made from: when the file
 * changed meanwhile (a person's edit, or models added), the agent is asked again
 * from the scene as it is now. A review counts only for the layout its stills
 * show: when world.json changes while they render or are reviewed, the run stops.
 */
export async function runSceneAssembly({ projectId, context, ask, review, record, signal, render = renderSceneStills }) {
  const references = context.images.map(({ label, path }) => ({ label, path }));
  const attempts = [];
  const reviews = [];
  let reviewFindings = [];
  let saved = false;
  let current = context;
  for (let round = 0; round <= MAX_REVIEW_ROUNDS; round += 1) {
    let layoutFindings = [];
    let savedRevision = null;
    for (let attempt = 1; attempt <= MAX_ASSEMBLE_ATTEMPTS && !savedRevision; attempt += 1) {
      signal.throwIfAborted();
      const answer = await ask(buildAssemblerPrompt(current, { layoutFindings, reviewFindings }), references.map((image) => image.path));
      signal.throwIfAborted();
      const result = await applyWorldLayout(projectId, answer, { expectedRevision: current.revision, signal });
      attempts.push({ round, attempt, saved: result.saved, changed: result.changed, notes: answer.notes || '', findings: result.findings });
      await record({ attempts });
      if (result.saved) savedRevision = result.revision;
      // The scene changed under the answer: work from it as it is now, with nothing to fix in it yet.
      if (result.changed) layoutFindings = [];
      else if (!result.saved) layoutFindings = result.findings.filter((f) => f.severity === 'error');
      if (!result.saved) current = { ...context, ...(await readWorldScene(projectId)) };
    }
    if (!savedRevision) {
      if (saved) break;
      throw new Error(layoutFindings.length
        ? `Every arrangement failed the checks: ${layoutFindings.map((f) => f.message).join(' ')}`.slice(0, 1500)
        : 'The scene kept changing while it was being arranged. Arrange it again when nothing else changes it.');
    }
    saved = true;
    signal.throwIfAborted();
    const stills = await render(context.project.scene.filmId, context.owner, signal);
    current = { ...context, ...(await readWorldScene(projectId)) };
    const unchanged = () => {
      if (current.revision !== savedRevision) {
        throw new Error('The scene changed while its pictures were made or checked, so the check would not match it. Arrange it again.');
      }
    };
    unchanged();
    const verdict = await review(buildSceneReviewPrompt(current, references, stills), [...references, ...stills].map((image) => image.path));
    signal.throwIfAborted();
    current = { ...context, ...(await readWorldScene(projectId)) };
    unchanged();
    reviews.push({ round, verdict: verdict.verdict, findings: verdict.findings });
    await record({ reviews });
    reviewFindings = blocking(verdict.findings);
    if (!reviewFindings.length) break;
  }
  return { attempts, reviews, verdict: reviews.at(-1)?.verdict ?? null, findings: reviews.at(-1)?.findings ?? [] };
}

/** Refuse an assemble run without a scene to lay out. */
export function requireSceneForAssembly(project) {
  if (!project.scene?.filmId) throw new ServerError('Make the scene first, on the Scene tab.', { status: 409, code: 'WORLD_SCENE_MISSING' });
}
