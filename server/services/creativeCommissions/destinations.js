/** Create native, editable projects from completed commission renders and the saved, validated draft. */

import { catalogReferenceRole } from '../../lib/catalog/catalogTypes.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { destinationFor, productionReferenceIds } from '../../lib/creative/commissionProduction.js';
import { newStoryboardEntityId } from '../../lib/storyboard/storyboardVocabulary.js';
import { localImageFilename } from '../../lib/localImageFilename.js';
import { trimTo } from '../../lib/textUtils.js';

const queueDestination = createRecordWriteQueue();

function assets(project) {
  const references = productionReferenceIds(project.commissionProduction);
  const done = project.plan.steps.filter(s => s.status === 'done' && s.result?.jobId);
  return done.map(s => {
    const { jobId, durationSeconds, filename } = s.result;
    const video = s.toolName === 'media_enqueueVideoJob';
    const assetId = video ? jobId : localImageFilename(filename || `${jobId}.png`);
    if (!assetId || (video && !/^[\w-]+$/.test(jobId))) throw new Error('Missing or invalid render identifier.');
    return { assetId, kind: video ? 'video' : 'image', prompt: s.args.params.prompt, durationSeconds,
      reference: references.includes(s.stepId), stepId: s.stepId };
  });
}

function panels(images, subjects) {
  const ids = kind => subjects.filter(s => s.type === kind && s.ingredientId).map(s => s.ingredientId);
  return images.map(({ assetId, prompt }) => {
    const id = newStoryboardEntityId('take');
    return {
      id: newStoryboardEntityId('panel'), action: prompt, selectedTakeId: id, takes: [{ id, source: 'gallery', image: assetId }],
      castIds: ids('character'), environmentIds: ids('place'), objectIds: ids('object'),
    };
  });
}

async function createMusicVideo(project) {
  const [{ createProject }, { musicVideoProjectCreateRequestSchema }] = await Promise.all([
    import('../musicVideo/projects/projects.js'), import('../../lib/musicVideo/routeValidation/project.js'),
  ]);
  const { title, projectText, subjects, universeId, moodBoardId, references, trackId } = project.commissionProduction;
  const video = project.renderBackend?.video;
  const settings = video && video.mode !== 'reactor' ? { backend: video.mode } : {};
  if (settings.backend && video.modelId) settings[video.mode === 'local' ? 'modelId' : `${video.mode}ModelId`] = video.modelId;
  const input = musicVideoProjectCreateRequestSchema.parse({
    name: title, trackId, concept: {
      prompt: projectText, style: trimTo(project.styleSpec, 2000), universeId,
      subjects: subjects.map(({ type, name, description, ingredientId }, i) => ({
        id: `subject-${i + 1}`, kind: type, name: trimTo(name, 120), description: trimTo(description, 1000),
        ...(ingredientId ? { ingredientId } : { localOnly: true }),
      })),
    },
    visualSpec: { moodBoardId }, videoSettings: settings,
    ...(references ? { imageMode: references.mode, imageModelId: references.modelId } : {}),
  });
  return createProject(input);
}

async function createDestination(project, finals) {
  const { destination, title, projectText, intent, subjects, universeId, moodBoardId, model3dTarget } = project.commissionProduction;
  const name = trimTo(title, 120);
  const first = finals[0];
  switch (destination) {
    case 'film':
    case 'story': {
      const { createWork } = await import('../writersRoom/local.js');
      const film = destination === 'film';
      const seconds = first.durationSeconds || firstDuration(project);
      if (film && !(Number.isFinite(seconds) && seconds > 0)) throw new Error('Missing duration for the first take.');
      const body = film ? `[[SHOT s1 ${Number(seconds.toFixed(3))}s]]\n[[TAKE ${first.assetId}.mp4]]\n${projectText}` : projectText;
      return createWork({ title, kind: film ? 'screenplay' : 'short-story', body, universeId });
    }
    case 'music-video-project':
      return createMusicVideo(project);
    case 'storyboard': {
      const { createStoryboard } = await import('../storyboards/index.js');
      return createStoryboard({ name, logline: intent, universeId, moodBoardId, aspectRatio: project.aspectRatio, artStyle: project.styleSpec },
        { beats: [{ id: newStoryboardEntityId('beat'), title: name, what: intent, panels: panels(finals, subjects) }] });
    }
    case 'image-to-3d': {
      const [{ createModel }, { imageTo3dCreateModelSchema }, { IMAGE_TO_3D_TARGET_IDS }] = await Promise.all([
        import('../imageTo3d/models.js'), import('../../lib/image/imageTo3dValidation.js'), import('../imageTo3d/targets.js'),
      ]);
      return createModel(imageTo3dCreateModelSchema(IMAGE_TO_3D_TARGET_IDS).parse({ name, filename: first.assetId, target: model3dTarget }));
    }
    case 'blender-model': {
      const { createBlenderModel } = await import('../blenderModels/models.js');
      return createBlenderModel({ name, description: trimTo(intent.split(/\r?\n/)[0], 300) });
    }
    case 'mood-board': {
      const { createBoard } = await import('../moodBoard/index.js');
      return createBoard({ name, description: trimTo(intent, 1000) });
    }
    case 'loom': {
      const { createLoom } = await import('../fableLoom/records.js');
      return createLoom({ name, logline: intent, premise: projectText, styleNotes: project.styleSpec, universeId });
    }
    case 'tarot':
    case 'playing': {
      const { createDeck } = await import('../decks.js');
      return createDeck({ name, kind: destination, description: trimTo(intent, 2000), universeId });
    }
    default: throw new Error('Unknown commission destination.');
  }
}

function firstDuration(project) {
  return project.plan.steps.find(s => s.toolName === 'media_enqueueVideoJob')?.args?.params?.durationSeconds || project.targetDurationSeconds;
}

// Attachment calls can fail after the native record exists. Save its id first
// so Resume repairs that project and never creates a second project for the run.
async function attachAssets({ kind, id }, project, renders, finals) {
  // Film's Cast tab and the storyboard library read their own associations.
  // Temporary subjects stay in the prompt even when the project has saved cast.
  const refKind = kind === 'film' || kind === 'story' ? 'work' : kind === 'storyboard' ? 'storyboard' : null;
  if (refKind) {
    const links = project.commissionProduction.subjects.filter(s => s.ingredientId).map(({ ingredientId, type }) => ({
      ingredientId, refKind, refId: id, role: catalogReferenceRole(type, refKind),
    }));
    if (links.length) {
      const { linkIngredientsToRefsBatch } = await import('../catalogDB/refs.js');
      await linkIngredientsToRefsBatch(links);
    }
  }
  switch (kind) {
    case 'film':
    case 'story': {
      const { updateWork, linkToCreativeDirector } = await import('../writersRoom/local.js');
      await linkToCreativeDirector(id, { projectId: project.id });
      const { moodBoardId } = project.commissionProduction;
      const posterFile = kind === 'story' ? finals[0].assetId : renders.find(r => r.stepId === 'opening-frame')?.assetId;
      if (posterFile || moodBoardId) await updateWork(id, { ...(posterFile && { posterFile }), ...(moodBoardId && { moodBoardId }) });
      break;
    }
    case 'music-video-project': {
      const { addLibraryMediaToPool } = await import('../musicVideo/mediaPool.js');
      await addLibraryMediaToPool({ id, name: project.commissionProduction.title }, renders.map(({ kind, assetId }) => ({ kind, assetId })));
      break;
    }
    case 'blender-model': {
      const { updateBlenderModelReferenceSource } = await import('../blenderModels/references.js');
      const object = project.commissionProduction.subjects.find(s => s.type === 'object' && s.ingredientId);
      await updateBlenderModelReferenceSource(id, {
        ...(object && { ingredientId: object.ingredientId }), images: finals.map(({ assetId }) => ({ filename: assetId })),
      });
      break;
    }
    case 'mood-board': {
      const { addBoardItem } = await import('../moodBoard/index.js');
      for (const { assetId, prompt } of finals) await addBoardItem(id, {
        type: 'image', mediaKey: `image:${assetId}`, imageUrl: `/data/images/${encodeURIComponent(assetId)}`, caption: trimTo(prompt, 500),
      });
      break;
    }
    case 'tarot':
    case 'playing': {
      const { getDeck, updateCard } = await import('../decks.js');
      const { cards } = await getDeck(id);
      for (const [index, { assetId, prompt }] of finals.entries()) {
        const card = cards[index];
        if (card.imageRefs.includes(assetId)) continue;
        await updateCard(id, card.id, { imageRefs: [...card.imageRefs, assetId], prompt: trimTo(prompt, 4000) });
      }
      break;
    }
  }
}

export function finishCommissionDestination(projectId) {
  return queueDestination(projectId, async () => {
    const { getProject, updateProject } = await import('../creativeDirector/local.js');
    const project = await getProject(projectId);
    const kind = project?.commissionProduction?.destination;
    if (!project?.commissionId || !kind || project.status !== 'rendering' || project.commissionOutput?.ready) return;
    const renders = assets(project);
    // Re-planning keeps completed steps at the front. Restore the slot order for panels and cards.
    const finals = renders.filter(r => !r.reference).sort((a, b) => Number(a.stepId.slice(7)) - Number(b.stepId.slice(7)));
    if (!finals.length || finals.some(r => r.kind !== destinationFor(kind)?.ability)) throw new Error('A required render is missing.');
    let output = project.commissionOutput;
    if (!output) {
      const created = await createDestination(project, finals);
      if (!created?.id) throw new Error('The project did not return an identifier.');
      output = { kind, id: created.id };
      await updateProject(projectId, { commissionOutput: output });
    }
    if ((await getProject(projectId))?.status !== 'rendering') return;
    await attachAssets(output, project, renders, finals);
    await updateProject(projectId, { commissionOutput: { ...output, ready: true } });
  });
}
