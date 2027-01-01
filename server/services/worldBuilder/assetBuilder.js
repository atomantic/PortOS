/**
 * World Builder asset build (#25620): one modeler agent turns a concept into
 * a PortOS Blender model.
 *
 * The modeler sees the concept's view images and every candidate depth map,
 * normal map and mask that passed its format check, picks the ones it trusts
 * per view, and answers with the whole src/model.py (the Blender model
 * contract). PortOS writes it into the concept's Blender model workspace and
 * builds it there (Trusted local Blender, as any Blender model build). A build
 * with errors goes back to the modeler with its report, up to
 * MAX_BUILD_ATTEMPTS. A build without errors is published and its GLB saved on
 * the catalog item with the view images it was built from, so it goes out of
 * date when one of them is replaced.
 *
 * The modeler runs one-shot with no host tools, but the script it writes is
 * then run by Blender on this machine with the user's permissions (Trusted
 * local mode, as every Blender model build). The prompt asks for no files,
 * processes or network; nothing enforces that. So a build starts only from a
 * person's click, and the page says what the click runs.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { REFERENCE_SLOTS, REFERENCE_SLOT_LABELS } from '../../lib/catalog/catalogSurfaceMaps.js';
import { MAX_BUILD_ATTEMPTS, MAX_REVIEW_ROUNDS, findingsBrief, parseModelerAnswer } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { MOTION_CONTRACT, motionLines } from './motionContract.js';
import { publishedModel } from './publishedModel.js';
import { conceptContext, sheetLines, subjectLines, worldLines } from './reviewLoop.js';

const STARTER_MODEL = join(import.meta.dirname, '../blenderModels/py/starter/model.py');
// Candidates per view and map type the modeler is shown, newest first.
const MODELER_MAPS_PER_TYPE = 3;
const MAX_FINDINGS_SENT = 12;
// Review renders the reviewer compares with the views: the fixed directions plus one three-quarter look.
const RENDER_VIEWS = ['front', 'right', 'back', 'left', 'three-quarter'];
const needsWork = (review) => review.verdict === 'needs-work' && review.findings.some((f) => f.severity !== 'minor');

/** The concept's item, its world and the images the modeler sees: every view, then its passing map candidates. */
export const modelerContext = async (catalogId, project, { needsViews = true } = {}) => ({
  ...await conceptContext(catalogId, { mapsPerType: MODELER_MAPS_PER_TYPE, skipFailed: true, needsViews }), project,
});

/**
 * What work on a finished model starts from: the published model (`missing` says what to do without one),
 * its views if it has any, and pictures of it as it is, named `asItIs`.
 */
export async function revisionContext(project, catalogId, { missing, asItIs }) {
  const [base, model] = await Promise.all([modelerContext(catalogId, project, { needsViews: false }), publishedModel(project, catalogId, missing)]);
  const renders = await readRenders(model.blenderModelId, model.publishedBuildId, asItIs);
  // The maps were for the shape, which is built.
  return { ...base, ...model, images: [...base.images.filter((image) => !image.type), ...renders] };
}

/** What a change starts from: the model, and the person's words. */
export const changeContext = async (project, catalogId, change) => ({
  ...await revisionContext(project, catalogId, { missing: 'Make the model before changing it.', asItIs: 'the model before the change' }), change,
});

/** The images of one request: the run's own, then renders of the last build when a reviewer sent it back. */
export const workImages = (context, previous) => [...context.images, ...(previous?.renders || [])];
export const imageLines = (images) => images.map(({ label, mediaKey }, index) => `${index + 1}. ${label}${mediaKey ? ` [${mediaKey}]` : ''}`);

// Without this an agent that has a shell spends minutes trying to start Blender and to save the file itself.
export const ANSWER_ONLY = 'You have no Blender and cannot write files here, so do not try either: work the model out and answer. PortOS saves your script, builds it, checks it and sends you the errors and pictures of the result.';
const CONTRACT = [
  'Write model.py for a PortOS Blender model. PortOS runs it in Blender, measures it, exports model.glb and re-imports it to check it.',
  'Contract:',
  '- def describe(ctx) -> dict: {"title", "sizeMeters": {"x", "y", "z"}, "triangleBudget", "parts": [{"id", "label", "parent"?}]}.',
  '- def build(ctx) -> None: one mesh object per declared part, named exactly by its id, parented as describe says (set matrix_parent_inverse to the parent\'s inverted world matrix).',
  '- Meters, Z up, front facing -Y, standing on Z = 0, centered on X = Y = 0. sizeMeters is the bounding box you intend and the build is held to it, so use the real-world size.',
  '- Apply scale or build at size; never mirror with a negative scale. The scene starts empty. ctx has workspace, src, out_dir, quality ("draft" or "full"), log(message).',
  '- Use only bpy, bmesh, mathutils and the Python standard library math. Read and write no files, start no processes and use no network.',
  '- Give parts plain Principled BSDF materials with the colours of the reference views. Keep the triangle budget modest (a prop a few thousand, a figure under 30000).',
].join('\n');
const PLACE = 'If the place is outdoors, let its ground run plain to its edge on every side: the scene gives it a sky and carries the ground on to the horizon from there.';
const MAPS = 'Use the depth maps (nearer is lighter) and normal maps for the shape and depth of each view, and the masks for the silhouette. Registration aligned means only that measurable silhouettes agree, not that geometry is calibrated. For unchecked or uncertain registration, compare the map with its source visually; omit it if it does not agree. A map the person chose in spite of its verdict is their decision: use it where it helps and note where it disagrees with its view. Use the original views instead where maps are unverified or absent.';

/** The modeler prompt; a retry adds the previous script and its build report's errors. */
export async function buildModelerPrompt(context, { previous = null } = {}) {
  const { change } = context;
  const lines = [
    `You are the modeler for a 3D world. ${change ? 'Change this Blender model the way the person asks.' : 'Build this subject as a Blender model.'}`,
    ...worldLines(context.project),
    ...subjectLines(context),
    `Views with an image: ${REFERENCE_SLOTS.filter((slot) => context.views[slot]).map((slot) => REFERENCE_SLOT_LABELS[slot]).join(', ') || 'none'}.`,
    ...sheetLines(context),
    'Attached images, in order:',
    ...imageLines(workImages(context, previous)),
    '',
    CONTRACT,
    ...(context.item.type === 'place' ? [PLACE] : []),
    ...(context.images.some((image) => image.type) ? [MAPS] : []),
    '',
  ];
  if (change) {
    lines.push(`What to change: ${change}`,
      'Change only that. Keep everything else as it is: the other parts, their ids and materials, the size unless the change needs another, and any controls, actions and pose(ctx, action, t).');
    if (context.item.type !== 'place') {
      lines.push('', 'Only if the change is about how it moves, or it moves already:', ...motionLines(context.item.type), MOTION_CONTRACT, '');
    }
    if (!previous) lines.push('The model.py that builds it now:', '```python', context.modelPy.trim(), '```');
  } else {
    lines.push('A working example (a three-part desk lamp):', '```python', (await readFile(STARTER_MODEL, 'utf8')).trim(), '```');
  }
  if (previous?.review) {
    lines.push('', 'Your previous model.py built, and a reviewer compared renders of it with the views. The last images are those renders, so look at your model yourself. The findings, most severe first:',
      findingsBrief(previous.review), 'Previous model.py:', '```python', previous.modelPy.trim(), '```',
      'Fix the blocker and major findings and keep what was right.');
  } else if (previous) {
    lines.push('', 'Your previous model.py did not build cleanly.', previous.error ? `Build error: ${previous.error}` : '',
      'Errors from its build report:', ...previous.findings.map((f) => `- ${f.code}: ${f.message}`),
      'Previous model.py:', '```python', previous.modelPy.trim(), '```', 'Fix every error and keep what was right.');
  }
  lines.push('', ANSWER_ONLY, 'Answer with the whole model.py in one ```python fence, then a ```json fence:',
    '{"mapsUsed":{"front":{"depth":"<file of the candidate you used, or null>","normals":"…","mask":"…"},"side":{…},"back":{…},"sheet":{…}},"notes":"<one or two sentences on what you chose and why>"}');
  return lines.filter((line) => line !== '').join('\n');
}

/**
 * Wait until `read()` gives a value, reading again on each change of the
 * Blender model; `read` returns undefined to keep waiting and throws to fail.
 */
async function waitForModel(modelId, read, signal) {
  const [{ modelLifecycleEvents }, store] = await Promise.all([import('../modelLifecycleEvents.js'), import('../blenderModels/store.js')]);
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // A change announced while a read is in flight queues one more read, so the final one is never missed.
    let checking = false;
    let again = false;
    let done = false;
    const finish = (fn) => {
      done = true;
      modelLifecycleEvents.off(store.BLENDER_MODEL_CHANGED, onChange);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const check = async () => {
      if (checking) { again = true; return; }
      checking = true;
      do {
        again = false;
        let value;
        try {
          value = await read();
        } catch (error) {
          if (!done) finish(() => reject(error));
          break;
        }
        if (done) break;
        if (value !== undefined) finish(() => resolve(value));
      } while (again && !done);
      checking = false;
    };
    const onChange = ({ id }) => { if (id === modelId) void check(); };
    const onAbort = () => finish(() => reject(signal.reason ?? new Error('aborted')));
    modelLifecycleEvents.on(store.BLENDER_MODEL_CHANGED, onChange);
    signal?.addEventListener('abort', onAbort, { once: true });
    void check();
  });
}

/** Wait for one build of a Blender model to leave `running`; resolves to its record. */
async function waitForBlenderBuild(modelId, buildId, signal) {
  const store = await import('../blenderModels/store.js');
  return waitForModel(modelId, async () => {
    const build = (await store.getModel(modelId))?.builds?.find((b) => b.id === buildId);
    if (!build) throw new Error('The build record disappeared.');
    return build.status === 'running' ? undefined : build;
  }, signal);
}

/** The picture PortOS has of one build's `actions`, as an image for a prompt, or null. */
export async function readMotion(modelId, buildId, what) {
  const { readActionSheet } = await import('../blenderModels/review.js');
  const sheet = await readActionSheet(modelId, buildId).catch(() => null);
  return sheet && {
    label: `${what} in motion, one row for each action, from the top: ${sheet.actions.join(', ')}. Each row shows it a quarter, half, three quarters and all of the way through`,
    path: sheet.absolute, actions: sheet.actions,
  };
}

/** The pictures PortOS has of one build, as images for a prompt: from `views`, or from every side and in motion. */
export async function readRenders(modelId, buildId, what, views = null) {
  const { resolveBlenderModelReviewFile } = await import('../blenderModels/review.js');
  const renders = await Promise.all((views ?? RENDER_VIEWS).map(async (view) => {
    const file = await resolveBlenderModelReviewFile(modelId, buildId, `${view}-textured.png`).catch(() => null);
    return file ? { label: `${what} from the ${view}`, path: file.absolute } : null;
  }));
  return [...renders, views ? null : await readMotion(modelId, buildId, what)].filter(Boolean);
}

/**
 * The review renders of a completed build: PortOS renders them right after the
 * build, so wait for its jobs to settle. Returns `[{ label, path }]`, empty when
 * none rendered (no ffmpeg is fine; a failed render leaves none).
 */
async function buildRenders(modelId, buildId, signal) {
  const { blenderModelJobsSettled } = await import('../blenderModels/jobs.js');
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    blenderModelJobsSettled(modelId).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
  return readRenders(modelId, buildId, 'render of the model');
}

/** The reviewer's images: the concept's view images (and the model before a change), then renders of the built model. */
const modelReviewImages = (context, renders) => [
  ...context.images.filter((image) => !image.type).map((image) => (image.mediaKey ? { label: `${image.label} (reference)`, path: image.path } : image)),
  ...renders,
];

// What the reviewer of a model that moves has to know.
const MOVING = [
  'This model moves. Only the render in motion shows that: in all the others it stands still. Judge its actions from the render in motion alone.',
  'Each action should look like what its name says and move the way this body would. A part that comes loose, bends the wrong way or passes through another is major, and so is an action that shows nothing but the model standing, unless its movement is too small to see there.',
  'Actions move the parts only; the scene moves, turns and lays down the whole model. So walk stays on the spot, and in lie the model stays upright while its parts go limp.',
].join('\n');

/** The reviewer prompt for `modelReviewImages(context, renders)`. */
function buildModelReviewPrompt(context, renders) {
  return [
    'You are the reviewer for a 3D world. Compare a built 3D model with the reference views it was built from.',
    ...subjectLines(context),
    'Attached images, in order:',
    ...modelReviewImages(context, renders).map((image, index) => `${index + 1}. ${image.label}`),
    '',
    'The renders use flat light and the model\'s own colours. Judge silhouette, proportions, size, part placement and colours against the references.',
    'A blocker means the model is not recognisably the subject; major means a clearly wrong shape, part or proportion; minor is a detail.',
    ...(renders.some((render) => render.actions) ? [MOVING] : []),
    ...(context.change ? [`The person asked for this change: ${context.change}`,
      'Judge first whether it was made and the rest kept as it was. Where the change departs from the references, the change is right. If it was not made, that is a blocker.'] : []),
    'Write each summary and suggested fix as a short, plain sentence for the person looking at the model. Report visible differences only. Preserve the subject’s actual anatomy.',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"<part or view>","summary":"…","suggestedFix":"…"}]}',
  ].join('\n');
}

/**
 * The Blender model a build or rig writes. A concept's own model is reused, so a rebuild continues
 * there. A shared one (made by another world or in Create > 3D, #25624) is never written: the run
 * works in a model of the concept's own (`ownModelId`, kept from an earlier try). The concept
 * keeps using the shared model until that run publishes.
 */
async function ensureBlenderModel(concept, item) {
  const models = await import('../blenderModels/models.js');
  const own = concept.modelShared ? concept.ownModelId : concept.blenderModelId;
  const existing = own ? await models.requireBlenderModel(own).catch(() => null) : null;
  return existing || models.createBlenderModel({
    name: item.name.slice(0, 120), description: `World Builder model of the catalog item ${item.name}`.slice(0, 300),
  });
}

/** The errors (and a few warnings) of a finished build, for the next attempt and the run record. */
async function buildFindings(modelId, build) {
  if (build.status !== 'complete') return [];
  const { readBuildReport } = await import('../blenderModels/review.js');
  const report = await readBuildReport(modelId, build.id).catch(() => null);
  return (report?.findings || []).filter((f) => f.severity !== 'note').slice(0, MAX_FINDINGS_SENT)
    .map(({ severity, code, message }) => ({ severity, code, message: String(message).slice(0, 500) }));
}

/**
 * Save one build's GLB on the catalog item. `builtFrom` is the view images the
 * modeler was given (the run's input snapshot), not the slots as they are now,
 * so a view replaced during the build leaves this model out of date. `extra`
 * adds library fields; a rig or a change passes the `builtFrom` of the model it started from.
 */
export async function saveModelToCatalog(item, views, modelId, buildId, extra = {}) {
  const [{ getBlenderModelBuildFile }, { uploadIngredientMediaFile }] = await Promise.all([
    import('../blenderModels/models.js'), import('../catalog/catalogMedia.js'),
  ]);
  const { absolute } = await getBlenderModelBuildFile(modelId, buildId, 'model.glb');
  const builtFrom = Object.fromEntries(REFERENCE_SLOTS.filter((slot) => views[slot]).map((slot) => [slot, views[slot].mediaKey]));
  const slug = String(item.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'model';
  const media = await uploadIngredientMediaFile({
    ingredientId: item.id, dataBase64: (await readFile(absolute)).toString('base64'),
    mimeType: 'model/gltf-binary', filename: `${slug}.glb`, library: { builtFrom, ...extra },
  });
  if (!media?.mediaKey) throw new Error('The file was not attached.');
  return media.mediaKey;
}

/**
 * Run the modeler → build → review loop for one concept. `ask(prompt, images)` asks
 * the modeler; `review(prompt, images)` asks the reviewer and returns
 * `{ verdict, findings }`, or is null to skip the review. `record(patch)`
 * stores progress on the run. A build with errors goes back to the modeler
 * (MAX_BUILD_ATTEMPTS in all); a clean build the reviewer finds blocker or
 * major problems in goes back too (MAX_REVIEW_ROUNDS). The last clean build
 * is published even when the review rounds run out, with its findings kept;
 * with none, nothing is published and the last good model stays, its source
 * included. A model never published keeps its last script, to be fixed by hand.
 * A rig (#25622) or a change to a model reuses the loop: `retryPrompt(previous)` writes the next
 * prompt, `checkBuild(modelId, build, answer)` adds error findings a clean build can
 * still have, `catalogLibrary(modelId, build)` adds fields to the saved
 * model's catalog media, and `seedModelPy` is the source a rig or change of a
 * shared model starts from. Returns the run's final fields; `error` is set when the
 * model was published but could not be saved on the catalog item.
 */
export async function runAssetBuild({
  concept, context, prompt, ask, review, record, signal, onModel,
  retryPrompt = (previous) => buildModelerPrompt(context, { previous }),
  checkBuild = async () => [],
  catalogLibrary = async () => ({}),
  noun = 'model',
  seedModelPy = null,
}) {
  const { startBlenderModelBuild, cancelBlenderModelBuild } = await import('../blenderModels/build.js');
  const { publishBlenderModelBuild, readBlenderModelFile, writeBlenderModelFile } = await import('../blenderModels/models.js');
  const { dropReplacedSource, keepReplacedSource } = await import('../blenderModels/replacedSource.js');
  const model = await ensureBlenderModel(concept, context.item);
  const modelId = model.id;
  await onModel(modelId);
  const readModelPy = () => readBlenderModelFile(modelId, 'model.py').then((file) => file.content, (error) => {
    if (error?.status === 404) return null;
    throw error;
  });
  // A published model's source, put back when this run publishes nothing: what the workspace held
  // before this run's writes, or a person's edit made between them. Null when there is none to keep.
  // It is also kept on disk, so a restart in the middle of the run puts it back.
  let original = null;
  let lastWrite = null;
  const writeModelPy = async (content) => {
    if (model.publishedBuildId) {
      const now = await readModelPy();
      if (now !== lastWrite) original = now;
      if (original !== null) await keepReplacedSource(modelId, { original, written: content, publishedBuildId: model.publishedBuildId });
    }
    await writeBlenderModelFile(modelId, 'model.py', content);
    lastWrite = content;
  };
  // Put that source back; true when it was. A person's edit since the last write is kept.
  const restoreSource = async () => {
    if (original === null) return false;
    try {
      const unedited = await readModelPy() === lastWrite;
      if (unedited) await writeBlenderModelFile(modelId, 'model.py', original);
      original = null;
      await dropReplacedSource(modelId);
      return unedited;
    } catch (error) {
      console.log(`⚠️ World Builder could not restore ${modelId} model.py: ${error.message}`);
      return false;
    }
  };
  let published = false;
  try {
    if (seedModelPy !== null) await writeModelPy(seedModelPy);
    return await buildLoop();
  } finally {
    await (published ? dropReplacedSource(modelId) : restoreSource());
  }

  async function buildLoop() {
    const attempts = [];
    let nextPrompt = prompt;
    let nextImages = workImages(context);
    let choice = { mapsUsed: {}, notes: '' };
    let reviewRounds = 0;
    let clean = null;
    const retry = async (previous) => {
      nextPrompt = await retryPrompt(previous);
      nextImages = workImages(context, previous);
    };
    for (let attempt = 1; attempt <= MAX_BUILD_ATTEMPTS + MAX_REVIEW_ROUNDS; attempt += 1) {
      signal.throwIfAborted();
      const answer = parseModelerAnswer(await ask(nextPrompt, nextImages.map((image) => image.path)));
      if (!answer) throw new Error('The modeler did not answer with a model.py that defines describe(ctx) and build(ctx).');
      signal.throwIfAborted();
      choice = { mapsUsed: answer.mapsUsed, notes: answer.notes };
      await writeModelPy(answer.modelPy);
      const { build: started } = await startBlenderModelBuild(modelId, { quality: 'draft' });
      // Stop may have come while the build was starting: an abort listener added now would never fire.
      const stop = () => Promise.resolve().then(() => cancelBlenderModelBuild(modelId, started.id))
        .catch((error) => console.log(`⚠️ World Builder could not stop build ${started.id}: ${error.message}`));
      if (signal.aborted) {
        await stop();
        signal.throwIfAborted();
      }
      signal.addEventListener('abort', stop, { once: true });
      const build = await waitForBlenderBuild(modelId, started.id, signal).finally(() => signal.removeEventListener('abort', stop));
      const findings = await buildFindings(modelId, build);
      // What World Builder needs beyond a clean build (a rig's actions) counts as errors too.
      const extra = build.publishable === true ? await checkBuild(modelId, build, answer) : [];
      findings.push(...extra);
      const entry = { buildId: build.id, status: build.status, publishable: build.publishable === true && !extra.length, error: build.error ?? null, findings };
      attempts.push(entry);
      await record({ attempts, ...choice });
      const errorAttempts = attempts.filter((a) => !a.publishable).length;
      if (!entry.publishable) {
        if (errorAttempts >= MAX_BUILD_ATTEMPTS) break;
        await retry({ modelPy: answer.modelPy, error: build.error, findings: findings.filter((f) => f.severity === 'error') });
        continue;
      }
      clean = { build, choice, modelPy: answer.modelPy };
      if (!review) break;
      const renders = await buildRenders(modelId, build.id, signal);
      if (!renders.length) {
        entry.review = { verdict: null, findings: [], note: 'No review renders were made, so the model was not reviewed.' };
        await record({ attempts, ...choice });
        break;
      }
      const verdict = await review(buildModelReviewPrompt(context, renders), modelReviewImages(context, renders).map((image) => image.path));
      entry.review = verdict;
      await record({ attempts, ...choice });
      if (!needsWork(verdict) || reviewRounds >= MAX_REVIEW_ROUNDS) break;
      reviewRounds += 1;
      await retry({ modelPy: answer.modelPy, review: verdict.findings, renders });
    }
    if (!clean) {
      const next = await restoreSource() ? 'The published model and its source were kept. Try again.' : 'Open it in the Blender model editor or try again.';
      throw new ServerError(`The ${noun} still had build errors after ${MAX_BUILD_ATTEMPTS} attempts. ${next}`,
        { status: 422, code: 'WORLD_BUILD_UNRESOLVED' });
    }
    signal.throwIfAborted();
    // A later round may have left another model.py in the workspace; put back the one being
    // published, so the workspace is the published model's source (a rig starts from it).
    if (clean.modelPy !== lastWrite) await writeModelPy(clean.modelPy);
    await publishBlenderModelBuild(modelId, clean.build.id);
    // Published: a Stop from here on is too late, so the run finishes and the item gets the model.
    published = true;
    const result = { attempts, ...clean.choice, blenderModelId: modelId, publishedBuildId: clean.build.id, modelMediaKey: null, error: null };
    try {
      result.modelMediaKey = await saveModelToCatalog(context.item, context.views, modelId, clean.build.id, await catalogLibrary(modelId, clean.build));
    } catch (error) {
      // Returned, not thrown: the concept has this model now, so its ownership and rig must follow it.
      console.log(`⚠️ World Builder published ${modelId} but could not save it on ${context.item.id}: ${error.message}`);
      result.error = `The ${noun} was built and published, but its file could not be saved on the item. Check the model page. ${error.message}`;
    }
    return result;
  }
}
