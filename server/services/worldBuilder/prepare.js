/** Fill missing catalog references in order, rereading the same path the card uses after every saved step. */
import { ServerError } from '../../lib/errorHandler.js';
import { sizeEstimateSchema } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { modelerContext, buildModelerPrompt } from './assetBuilder.js';
import { describeConcept } from './concepts.js';
import { editWorldItem } from './itemEdits.js';
import { prepareImage } from './prepareImages.js';
import { getWorldProject } from './store.js';

export async function preparationItem(project, input) {
  const ref = project?.concepts.find((c) => c.catalogId === input.target.catalogId);
  const { item } = ref ? await describeConcept(ref, project.runs, input) : {};
  if (!item) throw new ServerError('This item is no longer available.', { status: 400, code: 'WORLD_CONCEPT_MISSING' });
  if (item.path.next.kind === 'input' || (input.redraw && !item.imageKey && !item.description)) {
    throw new ServerError('Add a picture or describe what the item looks like first.', { status: 400, code: 'WORLD_CONCEPT_EMPTY' });
  }
  return item;
}

async function estimateSize(projectId, catalogId, item, ask, record, signal) {
  const context = await modelerContext(catalogId);
  const screenshots = context.images.filter((image) => !image.type).map((image) => image.path);
  const prompt = [
    'Estimate a sensible real-world bounding box in meters for this subject from its reference views.',
    'Height is vertical, width is left to right and depth is front to back. Return only JSON with three positive numbers: {"heightM":1,"widthM":1,"depthM":1}.',
    `Subject: ${item.name} (${item.type})`, item.description,
  ].join('\n');
  await record({ sizePrompt: prompt });
  const dimensions = await ask(prompt, screenshots, sizeEstimateSchema);
  signal.throwIfAborted();
  await editWorldItem(projectId, catalogId, { dimensions }, { estimate: true });
  return { dimensions };
}

export async function prepareItem({ projectId, input, source, record, ask, signal }) {
  const { catalogId } = input.target;
  const completed = [];
  const read = async () => preparationItem(await getWorldProject(projectId), input);
  let item = await read();
  while (true) {
    signal.throwIfAborted();
    const step = input.redraw ? { kind: 'view', view: input.redraw, label: `Drawing the ${input.redraw} view` } : item.path.next;
    if (step.kind === 'done') return null;
    if (step.kind === 'save') throw new Error('The model changed. Save it from the item card.');
    if (step.kind === 'build') {
      const context = await modelerContext(catalogId, await getWorldProject(projectId));
      const prompt = await buildModelerPrompt(context);
      const screenshots = context.images.map((image) => image.path);
      await record({ stage: null, prompt, images: context.images.map(({ label, mediaKey }) => ({ label, mediaKey })) });
      return { context, prompt, screenshots };
    }
    // Don't spend another image call on a failed check, or chase a moving target indefinitely.
    if (completed.some((entry) => entry.label === step.label)) throw new Error('The pictures changed. Check them and try again.');
    await record({ stage: step.label });
    const result = step.kind === 'size'
      ? await estimateSize(projectId, catalogId, item, ask, record, signal)
      : await prepareImage(item, step, source, signal, input.redraw);
    signal.throwIfAborted();
    item = await read();
    if (step.kind === 'view' && !item.pictures[step.view]) throw new Error(`The ${step.view} view could not be saved. Try again.`);
    if (step.kind === 'map') {
      const map = item.maps.find((m) => m.view === step.view && m.type === step.type);
      if (!map?.ok) throw new Error(`The ${step.view} ${step.type === 'depth' ? 'depth' : 'normal'} map failed its check. ${map?.reasons.join(' ') || 'Try making it again.'}`);
    }
    completed.push({ ...step, ...result });
    await record({ preparedSteps: completed, stage: null });
    if (input.redraw) return null;
  }
}
