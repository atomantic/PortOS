/**
 * The records outside a merged record's own children that name it: how each kind is found, and moved
 * to the kept record through its own service, so that it syncs and keeps its write order.
 */
import { isFileBackend } from '../lib/pgFileFacade.js';

const UNIVERSE_LINKS = [
  {
    label: 'Writers Room work',
    find: async (id) => (await (await import('./writersRoom/local.js')).listWorks())
      .filter((work) => work.universeId === id).map((work) => ({ id: work.id, name: work.title })),
    move: async ({ id }, universeId) => (await import('./writersRoom/local.js')).updateWork(id, { universeId }),
  },
  {
    label: 'creative commission',
    find: async (id) => (await (await import('./creativeCommissions/store.js')).listCommissions())
      .filter((commission) => commission.brief.constraints.universeId === id),
    move: async ({ id }, universeId) => (await import('./creativeCommissions/store.js'))
      .updateCommission(id, { brief: { constraints: { universeId } } }),
  },
  {
    label: 'card deck',
    // Decks have no file backend.
    find: async (id) => (isFileBackend() ? [] : (await (await import('./decks.js')).listDecks())
      .filter((deck) => deck.universeId === id)),
    move: async ({ id }, universeId) => (await import('./decks.js')).updateDeck(id, { universeId }),
  },
  {
    label: 'music video',
    find: async (id) => (await (await import('./musicVideo/projects/projects.js')).listProjects({ stored: true }))
      .filter((project) => project.concept?.universeId === id),
    // Sent along, the project's own copy of the style stays; the id alone would copy the kept universe's.
    move: async ({ id, concept: { universeStyle } }, universeId) => (await import('./musicVideo/projects/projects.js'))
      .updateProject(id, { concept: { universeId, ...(universeStyle == null ? {} : { universeStyle }) } }),
  },
  {
    label: 'storyboard',
    find: async (id) => (await (await import('./storyboards/store.js')).listRaw())
      .filter((board) => board.universeId === id && !board.deleted),
    move: async ({ id }, universeId) => (await import('./storyboards/index.js')).updateStoryboard(id, { universeId }),
  },
  {
    label: 'Story Builder session',
    find: async (id) => (await (await import('./storyBuilder/crud.js')).listStorySessions())
      .filter((session) => session.universeId === id).map((session) => ({ id: session.id, name: session.title })),
    move: async ({ id }, universeId) => (await import('./storyBuilder/crud.js')).updateStorySession(id, { universeId }),
  },
  {
    label: 'world project',
    // World Projects have no file backend.
    find: async (id) => (isFileBackend() ? [] : (await (await import('./worldBuilder/store.js')).listWorldProjectRecords())
      .filter((world) => world.style.universeId === id)),
    // The copied style stays as it was taken.
    move: async ({ id }, universeId) => (await import('./worldBuilder/store.js'))
      .mutateWorldProject(id, (world) => ({ ...world, style: { ...world.style, universeId } })),
  },
  {
    label: 'Creative Director project',
    find: async (id) => (await (await import('./creativeDirector/local.js')).listProjects())
      .filter((project) => namesInProject(project, 'universe', id)),
    move: moveInProject('universe'),
  },
  {
    label: 'scheduled task',
    find: async (id) => Object.entries((await (await import('./taskSchedule.js')).loadSchedule()).tasks)
      .filter(([, task]) => task.taskMetadata?.universeId === id)
      .map(([type, { taskMetadata }]) => ({ id: type, name: type, taskMetadata })),
    move: async ({ id, taskMetadata }, universeId) => (await import('./taskSchedule.js'))
      .updateTaskInterval(id, { taskMetadata: { ...taskMetadata, universeId } }, { existingOnly: true }),
  },
  {
    // Deleting a universe deletes these, with their bindings to shots in other projects.
    label: 'continuity entry',
    plural: 'continuity entries',
    find: async (id) => (await import('./continuityAudit/scopeLifecycle.js')).listUniverseContinuity(id),
    move: async ({ id }, universeId) => (await import('./continuityAudit/scopeLifecycle.js')).moveContinuityToUniverse(id, universeId),
  },
];

const constraintOf = (kind) => `${kind}Id`;

// Another machine owns a Video replica and ignores writes to it from here.
const namesInProject = (project, kind, id) => !project.videoReplica
  && (project.directive?.constraints?.[constraintOf(kind)] === id
    || (project.videoDraft?.sources || []).some((source) => source.kind === kind && source.id === id));

// Below the edit path, which refuses a running Video and drops its cuts: the link moves, the work stays.
function moveInProject(kind) {
  return async ({ id, fromId }, toId) => (await import('./creativeDirector/local.js')).mutateVideoProject(id, (project) => {
    const next = { ...project, updatedAt: new Date().toISOString() };
    if (project.directive?.constraints?.[constraintOf(kind)] === fromId) {
      next.directive = { ...project.directive, constraints: { ...project.directive.constraints, [constraintOf(kind)]: toId } };
    }
    const sources = project.videoDraft?.sources;
    if (sources?.some((source) => source.kind === kind && source.id === fromId)) {
      const kept = sources.some((source) => source.kind === kind && source.id === toId);
      next.videoDraft = {
        ...project.videoDraft,
        sources: sources.flatMap((source) => (source.kind !== kind || source.id !== fromId ? [source] : kept ? [] : [{ ...source, id: toId }])),
      };
    }
    return { project: next };
  });
}

const SERIES_LINKS = [
  {
    label: 'Writers Room work',
    find: async (id) => (await (await import('./writersRoom/local.js')).listWorks())
      .filter((work) => work.pipelineSeriesId === id).map((work) => ({ id: work.id, name: work.title, issueId: work.pipelineIssueId })),
    move: async ({ id, issueId }, seriesId) => (await import('./writersRoom/local.js')).linkToPipeline(id, { seriesId, issueId }),
  },
  {
    label: 'FableLoom story',
    plural: 'FableLoom stories',
    find: async (id) => (await import('./fableLoom/records.js')).listLoomSummaries({ seriesId: id }),
    move: async ({ id }, seriesId) => (await import('./fableLoom/records.js')).updateLoom(id, { seriesId }),
  },
  {
    label: 'creative commission',
    find: async (id) => (await (await import('./creativeCommissions/store.js')).listCommissions())
      .filter((commission) => commission.brief.constraints.seriesId === id),
    move: async ({ id }, seriesId) => (await import('./creativeCommissions/store.js'))
      .updateCommission(id, { brief: { constraints: { seriesId } } }),
  },
  {
    label: 'Story Builder session',
    find: async (id) => (await (await import('./storyBuilder/crud.js')).listStorySessions())
      .filter((session) => session.seriesId === id).map((session) => ({ id: session.id, name: session.title })),
    move: async ({ id }, seriesId) => (await import('./storyBuilder/crud.js')).updateStorySession(id, { seriesId }),
  },
  {
    label: 'Creative Director project',
    find: async (id) => (await (await import('./creativeDirector/local.js')).listProjects())
      .filter((project) => namesInProject(project, 'series', id)),
    move: moveInProject('series'),
  },
  {
    label: 'Autopilot schedule',
    find: async (id) => ((await (await import('./settings.js')).getSettings()).seriesAutopilot?.schedules || [])
      .filter((schedule) => schedule.seriesId === id).map(() => ({ id, name: 'Autopilot schedule' })),
    // A series has one schedule, so the kept one's own stays.
    move: async ({ fromId }, seriesId) => (await import('./settings.js')).updateSettingsWith((settings) => {
      const { schedules } = settings.seriesAutopilot;
      const taken = schedules.some((schedule) => schedule.seriesId === seriesId);
      return { ...settings, seriesAutopilot: { ...settings.seriesAutopilot,
        schedules: schedules.flatMap((schedule) => (schedule.seriesId !== fromId ? [schedule] : taken ? [] : [{ ...schedule, seriesId }])) } };
    }),
  },
  {
    label: 'Catalog link',
    // The catalog has no file backend.
    find: async (id) => (isFileBackend() ? [] : (await (await import('./catalogDB/refs.js')).listIngredientsForRef('series', id))
      .map(({ ingredient, role }) => ({ id: ingredient.id, name: ingredient.name, role }))),
    move: async ({ id, role, fromId }, seriesId) => {
      const { linkIngredientToRef, unlinkIngredientFromRef } = await import('./catalogDB/refs.js');
      await linkIngredientToRef(id, 'series', seriesId, role);
      await unlinkIngredientFromRef(id, 'series', fromId, role);
    },
  },
];

const LINKS = { universe: UNIVERSE_LINKS, series: SERIES_LINKS };

/** Every live record that names `id`, as rows for `countLinks` and `moveLinks`. */
export async function findLinks(kind, id) {
  const found = await Promise.all(LINKS[kind].map(async (link) => (await link.find(id)).map((row) => ({ link, row: { ...row, fromId: id } }))));
  return found.flat();
}

/** `[{ label, plural?, count }]` per kind that has any, for the merge preview. */
export const countLinks = (links) => [...Map.groupBy(links, ({ link }) => link)]
  .map(([{ label, plural }, rows]) => ({ label, ...(plural ? { plural } : {}), count: rows.length }));

/** Move each record to `toId`. Returns the ones that could not be moved, as `{ id, name, error }`. */
export async function moveLinks(links, toId) {
  const failed = [];
  for (const { link, row } of links) {
    await link.move(row, toId)
      .catch((err) => failed.push({ id: row.id, name: row.name, error: err?.message || String(err) }));
  }
  return failed;
}
