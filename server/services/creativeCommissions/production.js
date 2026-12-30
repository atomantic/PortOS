/** Resolve the chosen catalog identities at fire time and file a validated commission's cast and renders. */

import { randomInt } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { payloadSnippet, getCatalogType } from '../../lib/catalog/catalogTypes.js';
import { productionIssue } from '../../lib/creative/commissionProduction.js';

function refuse(message) {
  throw new ServerError(message, { status: 409, code: 'COMMISSION_PRODUCTION' });
}

// Pick once per slot, then keep the sampled pin on the project through retries.
// Only notes, analysis and local assets are inputs. A remote URL is never fetched.
async function sampleSubjects(subjects) {
  const boardIds = new Set(subjects.map(s => s.sampleBoardId).filter(Boolean));
  if (!boardIds.size) return;
  const [{ getBoard }, { boardItemLocalImage }, { subjectSampleWords }, { styleReferenceImagePaths }] = await Promise.all([
    import('../moodBoard/db.js'), import('../moodBoard/logic.js'), import('../../lib/moodBoardStyleContext.js'), import('../creativeStyleSources.js'),
  ]);
  for (const id of boardIds) {
    const board = await getBoard(id);
    const options = (board?.items || []).flatMap(item => {
      const asset = boardItemLocalImage(item);
      const image = asset && styleReferenceImagePaths([asset]).length ? { kind: asset.kind, filename: asset.filename } : null;
      const words = subjectSampleWords(item);
      if (!words && !image) return [];
      return [{ board: board.name, itemId: item.id, words, image }];
    });
    if (!options.length) refuse('A subject mood board has no usable items. Choose another board or add a local image, note or analysis.');
    for (const subject of subjects.filter(s => s.sampleBoardId === id)) {
      const usable = options.filter(o => o.words || subject.sheet);
      if (!usable.length) refuse('This board only has pictures. Enable a reference sheet or add captions so the designer can use a sample.');
      subject.sample = usable[randomInt(usable.length)];
    }
  }
}

export async function resolveCommissionProduction(commission, styleSource) {
  const { production, constraints } = commission.brief;
  const issue = productionIssue(production, { ...commission, universeId: constraints?.universeId });
  if (issue) refuse(issue);
  if (production.fileInUniverse && !styleSource?.universeId) refuse('The destination universe is missing. Choose another universe in the commission.');
  if (constraints?.moodBoardId && !styleSource?.moodBoardId) refuse('The selected style board is missing. Choose another board in the commission.');
  if (production.trackId) {
    const { getTrack } = await import('../tracks/index.js');
    const track = await getTrack(production.trackId);
    if (!track?.audioFilename) refuse('The selected song is missing or has no audio. Choose another track.');
  }
  if (production.model3dTarget) {
    const [{ detectHostCapabilities }, { assertTargetReady }] = await Promise.all([
      import('../imageTo3d/targets.js'), import('../imageTo3d/models.js'),
    ]);
    assertTargetReady(production.model3dTarget, await detectHostCapabilities());
  }
  const ids = production.subjects.filter(s => s.source === 'existing').map(s => s.ingredientId);
  const cards = ids.length ? await (await import('../catalogDB/ingredients.js')).getIngredientCards(ids) : [];
  const seen = new Set();
  const subjects = production.subjects.flatMap(({ count, ...subject }) => {
    if (subject.source !== 'existing') return Array.from({ length: count }, () => ({ ...subject }));
    const card = cards.find(row => row.id === subject.ingredientId);
    if (!card || card.type !== subject.type) refuse(`A selected ${subject.type} is missing or has changed type. Pick it again in the commission.`);
    const ingredientId = card.canonicalId || card.id;
    if (seen.has(ingredientId)) refuse('Two selections now refer to the same catalog entry. Remove one in the commission.');
    seen.add(ingredientId);
    return [{
      ...subject, ingredientId, name: card.name, description: payloadSnippet(card.payload, card.type, Infinity),
      thumbnail: card.thumbnailKey || null,
    }];
  });
  await sampleSubjects(subjects);
  return {
    ...production, subjects, title: commission.name, intent: commission.brief.intent,
    ...(styleSource?.moodBoardId ? { moodBoardId: styleSource.moodBoardId } : {}),
    ...(production.fileInUniverse ? {
      universeId: styleSource.universeId, universeName: styleSource.universeName, canon: styleSource.canon,
    } : {}),
  };
}

// Once the plan has committed, each new record already has its own server-minted id.
// Re-entering a partially filed plan links those same rows instead of casting a second set.
export async function fileCommissionCast(project, checkActive) {
  const production = project.commissionProduction;
  if (production.castFiled || !production.subjects.some(s => s.ingredientId)) return;
  const [{ getIngredientsByRequestedIds, createIngredient }, { linkIngredientsToCreativeDirector }, { buildCastFromIngredients }] = await Promise.all([
    import('../catalogDB/ingredients.js'), import('../catalogDB/refs.js'), import('../creativeDirector/catalogSeed.js'),
  ]);
  const saved = production.subjects.filter(s => s.ingredientId);
  const current = await getIngredientsByRequestedIds(saved.map(s => s.ingredientId));
  const records = [];
  for (const subject of saved) {
    checkActive?.();
    const { type, ingredientId: id, name, description } = subject;
    let entry = current.get(id);
    if (!entry && subject.source === 'new') {
      const input = { id, type, name, payload: { [getCatalogType(type).primaryContentKey]: description } };
      if (production.universeId) {
        const { createOwnedPrimitive } = await import('../catalog/catalogPrimitives.js');
        checkActive?.();
        entry = await createOwnedPrimitive(input, production.universeId, `commission:${project.id}:${id}`);
      } else {
        const { catalogEvents } = await import('../catalog/catalogEvents.js');
        checkActive?.();
        entry = await createIngredient(input);
        catalogEvents.emit('primitive-changed', { ingredientId: id });
      }
    }
    if (entry?.type !== type || entry.id !== id) refuse(`The catalog identity for ${name} changed during production. Start a fresh run.`);
    records.push(entry);
  }
  checkActive?.();
  await linkIngredientsToCreativeDirector(project.id, records);
  const { updateProject } = await import('../creativeDirector/local.js');
  await updateProject(project.id, { cast: buildCastFromIngredients(records), commissionProduction: { ...production, castFiled: true } });
}

/** File actual outputs, including the clip, without replacing the commission's own collection. */
export async function fileCommissionRenders(project) {
  const { universeId, universeName } = project.commissionProduction;
  const { findOrCreateUniverseCollection, bulkUpdateCollectionItems } = await import('../mediaCollections.js');
  const add = project.plan.steps.filter(step => step.status === 'done' && step.result?.jobId).map(step =>
    step.toolName === 'media_enqueueVideoJob' ? { kind: 'video', ref: step.result.jobId }
      : { kind: 'image', ref: step.result.filename || `${step.result.jobId}.png` });
  if (!add.length) return [];
  const destinations = [project.collectionId];
  if (universeId) {
    const collection = await findOrCreateUniverseCollection({ universeId, universeName });
    destinations.push(collection.id);
  }
  for (const id of destinations) await bulkUpdateCollectionItems(id, { add }, { preserveRemovals: true });
  return add;
}
