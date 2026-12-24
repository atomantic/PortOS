/** The published Blender model a rig or a change starts from: its model.py, its build's report and the views it was built from. */
import { ServerError } from '../../lib/errorHandler.js';
import { modelMedia } from '../../lib/catalog/catalogSurfaceMaps.js';
import { listMediaForIngredient } from '../catalogDB/media.js';

const refuse = (message, code) => new ServerError(message, { status: 409, code });

/**
 * The view images the published model was built from, so what is made from it is as up to
 * date as that model was: the catalog media the run that published it saved.
 * Null (unknown, never flagged out of date) when that run or media is gone or
 * published another build.
 */
function publishedProvenance(project, concept, publishedBuildId, media) {
  const run = project.runs.find((r) => r.id === concept.modelBuildId);
  if (!run?.modelMediaKey || run.publishedBuildId !== publishedBuildId) return null;
  return modelMedia(media).find((m) => m.mediaKey === run.modelMediaKey)?.library?.builtFrom ?? null;
}

/**
 * Refuses a concept with no published model (`missing` says what to do first), and a model whose
 * source changed since it was published: the run would start from code that is not the model.
 */
export async function publishedModel(project, catalogId, missing) {
  const concept = project.concepts.find((c) => c.catalogId === catalogId);
  const [models, { readBuildReport }, { walkSourceTree }, { hashSourceEntries }, { blenderModelSrcDir }] = await Promise.all([
    import('../blenderModels/models.js'), import('../blenderModels/review.js'), import('../blenderWorkspace/sourceTree.js'),
    import('../blenderWorkspace/treeHash.js'), import('../blenderModels/workspace.js'),
  ]);
  const model = concept?.blenderModelId ? await models.requireBlenderModel(concept.blenderModelId).catch(() => null) : null;
  const published = model?.publishedBuildId ? (model.builds || []).find((b) => b.id === model.publishedBuildId) : null;
  if (!published) throw refuse(missing, 'WORLD_MODEL_MISSING');
  const { tree } = await hashSourceEntries(await walkSourceTree(blenderModelSrcDir(model.id)));
  if (published.srcHash !== tree) {
    throw refuse('Its Blender model\'s source changed after the published build. Build it again (or publish a build of the current source), then try again.',
      'WORLD_MODEL_SOURCE_CHANGED');
  }
  const [{ content: modelPy }, report, media] = await Promise.all([
    models.readBlenderModelFile(model.id, 'model.py'),
    readBuildReport(model.id, published.id).catch(() => null),
    listMediaForIngredient(catalogId),
  ]);
  return {
    blenderModelId: model.id,
    // Made elsewhere (#25624): the run works in a model of this concept's own, never in this one.
    modelShared: concept.modelShared === true,
    ownModelId: concept.ownModelId ?? null,
    publishedBuildId: published.id,
    modelPy,
    report,
    builtFrom: publishedProvenance(project, concept, published.id, media),
  };
}
