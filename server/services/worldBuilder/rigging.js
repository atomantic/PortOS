/**
 * World Builder rigging (#25622): the rigger gives a built cast member or
 * object its moving parts and the named actions scenes are made of.
 *
 * A World Builder model is a model.py of separate parts, so its rig is the
 * Blender model motion contract: controls (hinges, slides, wheels) on the
 * parts that move, and actions posed by `pose(ctx, action, t)`. The rigger
 * answers with the published model.py again, with those added; PortOS builds
 * it like any build (the bones, every pose swept for parts passing through
 * each other, the GLB re-imported), checks what World Builder needs on top
 * (a cast member's actions and hands, the size kept), and the reviewer
 * compares its renders with the views. Only a clean rig is published, so a
 * failed one leaves the last good model in place.
 *
 * The shared auto-skinning lane (services/rigging/) skins one organic mesh to
 * a humanoid skeleton; a model built from parts has none to skin.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { modelMedia } from '../../lib/catalog/catalogSurfaceMaps.js';
import { CAST_ACTIONS, HAND_PARTS, findingsBrief, rigFindings } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { modelerContext } from './assetBuilder.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { subjectLines } from './reviewLoop.js';

/** Concept types a rig run takes; an environment is the scene's shell and does not move. */
export const RIGGABLE_TYPES = Object.freeze(['character', 'object']);

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

/**
 * What a rig run starts from: the concept's views, its published Blender
 * model's model.py and declared size. Refuses an environment, a concept with
 * no published model, and a model whose source changed since it was published
 * (the rig would start from code that is not the model).
 */
export async function rigContext(project, catalogId) {
  const concept = project.concepts.find((c) => c.catalogId === catalogId);
  if (!RIGGABLE_TYPES.includes(concept?.type)) {
    throw refuse('An environment is the scene\'s shell and is not rigged. Rig its cast and objects.', 'WORLD_RIG_TYPE', 400);
  }
  const [models, { readBuildReport }, { walkSourceTree }, { hashSourceEntries }, { blenderModelSrcDir }] = await Promise.all([
    import('../blenderModels/models.js'), import('../blenderModels/review.js'), import('../blenderWorkspace/sourceTree.js'),
    import('../blenderWorkspace/treeHash.js'), import('../blenderModels/workspace.js'),
  ]);
  const model = concept.blenderModelId ? await models.requireBlenderModel(concept.blenderModelId).catch(() => null) : null;
  const published = model?.publishedBuildId ? (model.builds || []).find((b) => b.id === model.publishedBuildId) : null;
  if (!published) throw refuse('Build this concept\'s model before rigging it.', 'WORLD_RIG_NO_MODEL');
  const { tree } = await hashSourceEntries(await walkSourceTree(blenderModelSrcDir(model.id)));
  if (published.srcHash !== tree) {
    throw refuse('Its Blender model\'s source changed after the published build. Build it again (or publish a build of the current source), then rig it.',
      'WORLD_RIG_SOURCE_CHANGED');
  }
  const [{ content: modelPy }, report, base, media] = await Promise.all([
    models.readBlenderModelFile(model.id, 'model.py'),
    readBuildReport(model.id, published.id).catch(() => null),
    modelerContext(catalogId),
    listMediaForIngredient(catalogId),
  ]);
  return {
    ...base,
    // The rigger works from the views; the maps were for the shape, which is built.
    images: base.images.filter((image) => !image.type),
    type: concept.type,
    blenderModelId: model.id,
    // Made elsewhere (#25624): the rig goes into a model of this concept's own, never this one.
    modelShared: concept.modelShared === true,
    ownModelId: concept.ownModelId ?? null,
    publishedBuildId: published.id,
    modelPy,
    size: report?.describe?.sizeMeters ?? null,
    builtFrom: publishedProvenance(project, concept, published.id, media),
  };
}

/**
 * The view images the published model was built from, so the rig is as up to
 * date as that model was: the catalog media the run that published it saved.
 * Null (unknown, never flagged out of date) when that run or media is gone or
 * published another build.
 */
function publishedProvenance(project, concept, publishedBuildId, media) {
  const run = project.runs.find((r) => r.id === concept.modelBuildId);
  if (!run?.modelMediaKey || run.publishedBuildId !== publishedBuildId) return null;
  return modelMedia(media).find((m) => m.mediaKey === run.modelMediaKey)?.library?.builtFrom ?? null;
}

const RIG_CONTRACT = [
  'Contract additions (the rest of the model.py contract stays as the script already follows it):',
  '- describe(ctx) also returns "controls": [{"id", "label", "type": "hinge"|"slide"|"wheel", "partId", "origin": [x, y, z], "axis": [x, y, z], "min", "max", "default", "dependsOn"?: [{"control", "atLeast"?, "atMost"?}]}].',
  '  A hinge turns its part and the part\'s children about the axis through origin, in degrees; a slide moves them along the axis, in meters; a wheel spins, in degrees. Origin and axis are in model space as built. The model is built with every control at its default.',
  '- describe(ctx) also returns "actions": [{"id", "label", "seconds"}], and the script defines def pose(ctx, action, t) -> {control id: value}: t runs 0 to 1 over the action, each value is 0 to 1 over the control\'s min to max, and a control left out stays at its default.',
  '- "allowContact": [[part id, part id]] lists parts that may touch while moving, such as the two sides of a joint.',
  '- A part that moves is its own part, parented down the chain it moves with (upper arm, forearm, hand), so split a part where a joint bends. PortOS checks every pose for parts passing through each other.',
  '- Keep the look and the size: sizeMeters and the shape stay as they are. An action moves parts, never the whole model; the scene moves the model.',
].join('\n');

function typeLines(type) {
  if (type === 'character') {
    return [
      'This is a cast member. Give it joints at the hips, knees, shoulders and elbows (more if they help), a part per hand named exactly',
      `${HAND_PARTS.join(' and ')} (scenes attach what it holds to them), and these actions (ids exactly ${CAST_ACTIONS.join(', ')}):`,
      '- walk: one full stride in place; the pose at t 1 equals the pose at t 0, so it loops.',
      '- sit: from standing at t 0 to seated at t 1, thighs level and knees bent about a right angle.',
      '- reach: from standing at t 0 to hand_right reaching forward and down to about knee height at t 1.',
      '- carry: hand_right held in front at waist height with the forearm level, the same pose for every t.',
    ];
  }
  return ['This is an object. Put controls on the parts that move when it is used (a lid, a door, a drawer, a cover) and an action for each use, such as open (closed at t 0, open at t 1).'];
}

/** The rigger prompt; a retry adds the previous script and its build errors or review findings. */
export function buildRiggerPrompt(context, { previous = null } = {}) {
  const lines = [
    'You are the rigger for a 3D world. Give this built model its moving parts and actions.',
    ...subjectLines(context),
    'Attached images, in order:',
    ...context.images.map((image, index) => `${index + 1}. ${image.label} [${image.mediaKey}]`),
    '',
    ...typeLines(context.type),
    '',
    RIG_CONTRACT,
    '',
    'The model.py that builds it now:',
    '```python',
    context.modelPy.trim(),
    '```',
  ];
  if (previous?.review) {
    lines.push('', 'Your rigged model.py built, and a reviewer compared renders of it with the views. Their findings, most severe first:',
      findingsBrief(previous.review), 'Your rigged model.py:', '```python', previous.modelPy.trim(), '```',
      'Fix the blocker and major findings and keep the rig.');
  } else if (previous) {
    lines.push('', 'Your rigged model.py did not build cleanly.', previous.error ? `Build error: ${previous.error}` : '',
      'Errors from its build:', ...previous.findings.map((f) => `- ${f.code}: ${f.message}`),
      'Your rigged model.py:', '```python', previous.modelPy.trim(), '```', 'Fix every error and keep what was right.');
  }
  lines.push('', 'Answer with the whole model.py in one ```python fence, then a ```json fence:',
    '{"notes":"<one or two sentences on the joints and actions you gave it>"}');
  return lines.filter((line) => line !== '').join('\n');
}

/** The rig's World Builder errors on a clean build: a cast member's actions and hands, and the size kept. */
export async function rigBuildFindings(context, modelId, build) {
  const { readBuildReport } = await import('../blenderModels/review.js');
  const report = await readBuildReport(modelId, build.id).catch(() => null);
  if (!report) return [{ severity: 'error', code: 'rig-report-missing', message: 'The build left no report, so the rig could not be checked.' }];
  return rigFindings({ type: context.type, report, size: context.size });
}

/** What the rigged model can play, saved with it on the catalog item. */
export async function rigMotion(modelId, build) {
  const { readBuildReport } = await import('../blenderModels/review.js');
  const motion = (await readBuildReport(modelId, build.id).catch(() => null))?.checks?.motion;
  return {
    controls: (motion?.controls || []).map((control) => control.id),
    actions: (motion?.actions || []).filter((action) => !action.error).map((action) => action.id),
  };
}
