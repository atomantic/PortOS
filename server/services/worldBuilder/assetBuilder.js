/**
 * World Builder asset build (#25620): one modeler agent turns an approved
 * concept into a PortOS Blender model.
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
import { fileURLToPath } from 'node:url';
import { ServerError } from '../../lib/errorHandler.js';
import { VIEW_SLOTS } from '../../lib/catalog/catalogSurfaceMaps.js';
import { MAX_BUILD_ATTEMPTS, parseModelerAnswer } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { conceptContext, subjectLines } from './reviewLoop.js';

const STARTER_MODEL = fileURLToPath(new URL('../blenderModels/py/starter/model.py', import.meta.url));
// Candidates per view and map type the modeler is shown, newest first.
const MODELER_MAPS_PER_TYPE = 3;
const MAX_FINDINGS_SENT = 12;

/** The concept's item and the images the modeler sees: every view, then its passing map candidates. */
export const modelerContext = (catalogId) => conceptContext(catalogId, { mapsPerType: MODELER_MAPS_PER_TYPE, skipFailed: true });

const CONTRACT = [
  'Write src/model.py for a PortOS Blender model. PortOS runs it in Blender, measures it, exports model.glb and re-imports it to check it.',
  'Contract:',
  '- def describe(ctx) -> dict: {"title", "sizeMeters": {"x", "y", "z"}, "triangleBudget", "parts": [{"id", "label", "parent"?}]}.',
  '- def build(ctx) -> None: one mesh object per declared part, named exactly by its id, parented as describe says (set matrix_parent_inverse to the parent\'s inverted world matrix).',
  '- Meters, Z up, front facing -Y, standing on Z = 0, centered on X = Y = 0. sizeMeters is the bounding box you intend and the build is held to it, so use the real-world size.',
  '- Apply scale or build at size; never mirror with a negative scale. The scene starts empty. ctx has workspace, src, out_dir, quality ("draft" or "full"), log(message).',
  '- Use only bpy, bmesh, mathutils and the Python standard library math. Read and write no files, start no processes and use no network.',
  '- Give parts plain Principled BSDF materials with the colours of the reference views. Keep the triangle budget modest (a prop a few thousand, a figure under 30000).',
  'Use the depth maps (nearer is lighter) and normal maps for the shape and depth of each view, and the masks for the silhouette. Some candidates are poor: compare them with the view and use the ones that agree with it.',
].join('\n');

/** The modeler prompt; a retry adds the previous script and its build report's errors. */
export async function buildModelerPrompt(context, { previous = null } = {}) {
  const starter = await readFile(STARTER_MODEL, 'utf8');
  const lines = [
    'You are the modeler for a 3D world. Build this subject as a Blender model.',
    ...subjectLines(context),
    `Views with an image: ${VIEW_SLOTS.filter((slot) => context.views[slot]).join(', ')}.`,
    'Attached images, in order:',
    ...context.images.map((image, index) => `${index + 1}. ${image.label} [${image.mediaKey}]`),
    '',
    CONTRACT,
    '',
    'A working example (a three-part desk lamp):',
    '```python',
    starter.trim(),
    '```',
  ];
  if (previous) {
    lines.push('', 'Your previous model.py did not build cleanly.', previous.error ? `Build error: ${previous.error}` : '',
      'Errors from its build report:', ...previous.findings.map((f) => `- ${f.code}: ${f.message}`),
      'Previous model.py:', '```python', previous.modelPy.trim(), '```', 'Fix every error and keep what was right.');
  }
  lines.push('', 'Answer with the whole model.py in one ```python fence, then a ```json fence:',
    '{"mapsUsed":{"front":{"depth":"<file of the candidate you used, or null>","normals":"…","mask":"…"},"side":{…},"back":{…}},"notes":"<one or two sentences on what you chose and why>"}');
  return lines.filter((line) => line !== '').join('\n');
}

/** Wait for one build of a Blender model to leave `running`; resolves to its record. */
export async function waitForBlenderBuild(modelId, buildId, signal) {
  const [{ modelLifecycleEvents }, store] = await Promise.all([import('../modelLifecycleEvents.js'), import('../blenderModels/store.js')]);
  const current = async () => (await store.getModel(modelId))?.builds?.find((b) => b.id === buildId) ?? null;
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
        const build = await current().catch(() => null);
        if (done) break;
        if (!build) finish(() => reject(new Error('The build record disappeared.')));
        else if (build.status !== 'running') finish(() => resolve(build));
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

async function ensureBlenderModel(concept, item) {
  const models = await import('../blenderModels/models.js');
  if (concept.blenderModelId) {
    const existing = await models.requireBlenderModel(concept.blenderModelId).catch(() => null);
    if (existing) return existing.id;
  }
  const created = await models.createBlenderModel({ name: item.name.slice(0, 120), description: `World Builder model of the catalog item ${item.name}`.slice(0, 300) });
  return created.id;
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
 * so a view replaced during the build leaves this model out of date.
 */
async function saveModelToCatalog(item, views, modelId, buildId) {
  const [{ getBlenderModelBuildFile }, { uploadIngredientMediaFile }] = await Promise.all([
    import('../blenderModels/models.js'), import('../catalog/catalogMedia.js'),
  ]);
  const { absolute } = await getBlenderModelBuildFile(modelId, buildId, 'model.glb');
  const builtFrom = Object.fromEntries(VIEW_SLOTS.filter((slot) => views[slot]).map((slot) => [slot, views[slot].mediaKey]));
  const slug = String(item.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'model';
  const media = await uploadIngredientMediaFile({
    ingredientId: item.id, dataBase64: (await readFile(absolute)).toString('base64'),
    mimeType: 'model/gltf-binary', filename: `${slug}.glb`, library: { builtFrom },
  });
  return media?.mediaKey ?? null;
}

/**
 * Run the modeler → build loop for one concept. `ask(prompt)` asks the run's
 * agent and returns its text; `record(patch)` stores progress on the run.
 * Returns the run's final fields.
 */
export async function runAssetBuild({ concept, context, prompt, ask, record, signal, onModel }) {
  const { startBlenderModelBuild, cancelBlenderModelBuild } = await import('../blenderModels/build.js');
  const { publishBlenderModelBuild, writeBlenderModelFile } = await import('../blenderModels/models.js');
  const modelId = await ensureBlenderModel(concept, context.item);
  await onModel(modelId);
  const attempts = [];
  let nextPrompt = prompt;
  let choice = { mapsUsed: {}, notes: '' };
  for (let attempt = 1; attempt <= MAX_BUILD_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const answer = parseModelerAnswer(await ask(nextPrompt));
    if (!answer) throw new Error('The modeler did not answer with a model.py that defines describe(ctx) and build(ctx).');
    signal.throwIfAborted();
    choice = { mapsUsed: answer.mapsUsed, notes: answer.notes };
    await writeBlenderModelFile(modelId, 'model.py', answer.modelPy);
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
    attempts.push({ buildId: build.id, status: build.status, publishable: build.publishable === true, error: build.error ?? null, findings });
    await record({ attempts, ...choice });
    if (build.status === 'complete' && build.publishable) {
      signal.throwIfAborted();
      await publishBlenderModelBuild(modelId, build.id);
      signal.throwIfAborted();
      const modelMediaKey = await saveModelToCatalog(context.item, context.views, modelId, build.id);
      return { attempts, ...choice, blenderModelId: modelId, publishedBuildId: build.id, modelMediaKey };
    }
    nextPrompt = await buildModelerPrompt(context, { previous: {
      modelPy: answer.modelPy, error: build.error, findings: findings.filter((f) => f.severity === 'error'),
    } });
  }
  throw new ServerError(`The model still had build errors after ${MAX_BUILD_ATTEMPTS} attempts. Open it in the Blender model editor, or run the build again.`,
    { status: 422, code: 'WORLD_BUILD_UNRESOLVED' });
}
