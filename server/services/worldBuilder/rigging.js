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
import { changeFindings, findingsBrief, rigFindings } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { imageLines, modelerContext, workImages } from './assetBuilder.js';
import { MOTION_CONTRACT, motionLines } from './motionContract.js';
import { publishedModel } from './publishedModel.js';
import { subjectLines } from './reviewLoop.js';

/** Concept types a rig run takes; an environment is the scene's shell and does not move. */
export const RIGGABLE_TYPES = Object.freeze(['character', 'object']);

/** What a rig run starts from: the concept's views, its published Blender model and that model's declared size. Refuses an environment. */
export async function rigContext(project, catalogId) {
  const { type } = project.concepts.find((c) => c.catalogId === catalogId) || {};
  if (!RIGGABLE_TYPES.includes(type)) {
    throw new ServerError('An environment is the scene\'s shell and is not rigged. Rig its cast and objects.', { status: 400, code: 'WORLD_RIG_TYPE' });
  }
  const [base, model] = await Promise.all([modelerContext(catalogId, project), publishedModel(project, catalogId, 'Make the model before adding movement.')]);
  return {
    ...base,
    ...model,
    // The rigger works from the views; the maps were for the shape, which is built.
    images: base.images.filter((image) => !image.type),
    type,
    size: model.report?.describe?.sizeMeters ?? null,
  };
}

/** The rigger prompt; a retry adds the previous script and its build errors or review findings. */
export function buildRiggerPrompt(context, { previous = null } = {}) {
  const lines = [
    'You are the rigger for a 3D world. Give this built model its moving parts and actions.',
    ...subjectLines(context),
    'Attached images, in order:',
    ...imageLines(workImages(context, previous)),
    '',
    ...motionLines(context.type),
    '',
    MOTION_CONTRACT,
    '',
    'The model.py that builds it now:',
    '```python',
    context.modelPy.trim(),
    '```',
  ];
  if (previous?.review) {
    lines.push('', 'Your rigged model.py built, and a reviewer compared renders of it with the views. The last images are those renders. The findings, most severe first:',
      findingsBrief(previous.review), 'Your rigged model.py:', '```python', previous.modelPy.trim(), '```',
      'Fix the blocker and major findings and keep the rig.');
  } else if (previous) {
    lines.push('', 'Your rigged model.py did not build cleanly.', previous.error ? `Build error: ${previous.error}` : '',
      'Errors from its build:', ...previous.findings.map((f) => `- ${f.code}: ${f.message}`),
      'Your rigged model.py:', '```python', previous.modelPy.trim(), '```', 'Fix every error and keep what was right.');
  }
  lines.push('', 'Answer with the whole model.py in one ```python fence, then a ```json fence:',
    `{${context.type === 'character' ? '"hands":true|false,' : ''}"notes":"<one or two sentences on the joints and actions you gave it>"}`);
  return lines.filter((line) => line !== '').join('\n');
}

/** The rig's World Builder errors on a clean build: a cast member's actions and hands (when it has any), and the size kept. */
export async function rigBuildFindings(context, modelId, build, { hands } = {}) {
  const { readBuildReport } = await import('../blenderModels/review.js');
  const report = await readBuildReport(modelId, build.id).catch(() => null);
  if (!report) return [{ severity: 'error', code: 'rig-report-missing', message: 'The build left no report, so the rig could not be checked.' }];
  return rigFindings({ type: context.type, report, size: context.size, hands });
}

/** The World Builder errors on a clean build of a changed model: it must still play what it played. */
export async function changeBuildFindings(context, modelId, build) {
  const { readBuildReport } = await import('../blenderModels/review.js');
  return changeFindings(context.report, await readBuildReport(modelId, build.id).catch(() => null));
}

/** What the model can play, saved with it on the catalog item. */
export async function rigMotion(modelId, build) {
  const { readBuildReport } = await import('../blenderModels/review.js');
  const motion = (await readBuildReport(modelId, build.id).catch(() => null))?.checks?.motion;
  return {
    controls: (motion?.controls || []).map((control) => control.id),
    actions: (motion?.actions || []).filter((action) => !action.error).map((action) => action.id),
  };
}
