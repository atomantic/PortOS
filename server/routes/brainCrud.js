/**
 * Brain CRUD Routes
 *
 * Create/read/update/delete for the four brain entity collections
 * (People, Projects, Ideas, Admin) plus standalone Memories.
 */

import { Router } from '../lib/http/index.js';
import * as brainService from '../services/brain/brain.js';
import * as brainStorage from '../services/brain/brainStorage.js';
import { openConversationStory } from '../services/brain/conversationStory.js';
import { searchMemoryPage } from '../services/brain/conversationText.js';
import { listOwnWriting } from '../services/chatgptImport.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { partialWithoutDefaults } from '../lib/zodCompat.js';
import {
  peopleInputSchema,
  projectInputSchema,
  ideaInputSchema,
  adminInputSchema,
  memoryInputSchema,
  entityQuerySchema,
  yourWritingQuerySchema,
  conversationStorySchema,
  entityLegacyListQuerySchema
} from '../lib/brainValidation.js';
import { isPaginationRequested, paginateArray } from '../lib/queryValidation.js';

const router = Router();

async function handleEntityList(req, res, { type, fetchLegacy, fallbackKey, alwaysPaged = false }) {
  // If cursor or search is passed, use stable cursor pagination
  const isCursorOrSearch = req.query.cursor !== undefined || req.query.search !== undefined;
  if (isCursorOrSearch) {
    const query = validateRequest(entityQuerySchema, req.query);
    const result = await brainStorage.getEntityPage(type, query);
    return res.json({
      items: result.items,
      total: result.total,
      nextCursor: result.nextCursor
    });
  }

  // Legacy paths: unpaginated or offset/limit envelope
  const legacyQuery = validateRequest(entityLegacyListQuerySchema, req.query);
  const records = await fetchLegacy(legacyQuery);
  if (!alwaysPaged && !isPaginationRequested(legacyQuery)) {
    return res.json(records);
  }

  const { items, total, limit, offset } = paginateArray(records, legacyQuery, { defaultLimit: 50, maxLimit: 500 });
  return res.json({
    [fallbackKey]: items,
    total,
    limit,
    offset
  });
}

function registerEntityCrudRoutes({
  type,
  notFoundLabel,
  schema,
  supportsStatusFilter,
  list,
  getById,
  create,
  update,
  remove
}) {
  const basePath = `/${type}`;
  const updateSchema = partialWithoutDefaults(schema);
  const notFound = () => new ServerError(`${notFoundLabel} not found`, { status: 404, code: 'NOT_FOUND' });

  router.get(basePath, asyncHandler(async (req, res) => {
    await handleEntityList(req, res, {
      type,
      fetchLegacy: supportsStatusFilter
        ? (query) => list(query.status ? { status: query.status } : undefined)
        : () => list(),
      fallbackKey: type
    });
  }));

  router.get(`${basePath}/:id`, asyncHandler(async (req, res) => {
    const record = await getById(req.params.id);
    if (!record) throw notFound();
    res.json(record);
  }));

  router.post(basePath, asyncHandler(async (req, res) => {
    const data = validateRequest(schema, req.body);
    const record = await create(data);
    res.status(201).json(record);
  }));

  router.put(`${basePath}/:id`, asyncHandler(async (req, res) => {
    const data = validateRequest(updateSchema, req.body);
    const record = await update(req.params.id, data);
    if (!record) throw notFound();
    res.json(record);
  }));

  router.delete(`${basePath}/:id`, asyncHandler(async (req, res) => {
    const deleted = await remove(req.params.id);
    if (!deleted) throw notFound();
    res.status(204).send();
  }));
}

registerEntityCrudRoutes({
  type: 'people',
  notFoundLabel: 'Person',
  schema: peopleInputSchema,
  supportsStatusFilter: false,
  list: () => brainStorage.getPeople(),
  getById: (id) => brainStorage.getPersonById(id),
  create: (data) => brainStorage.createPerson(data),
  update: (id, data) => brainStorage.updatePerson(id, data),
  remove: (id) => brainStorage.deletePerson(id)
});

registerEntityCrudRoutes({
  type: 'projects',
  notFoundLabel: 'Project',
  schema: projectInputSchema,
  supportsStatusFilter: true,
  list: (filter) => brainStorage.getProjects(filter),
  getById: (id) => brainStorage.getProjectById(id),
  create: (data) => brainStorage.createProject(data),
  update: (id, data) => brainStorage.updateProject(id, data),
  remove: (id) => brainStorage.deleteProject(id)
});

registerEntityCrudRoutes({
  type: 'ideas',
  notFoundLabel: 'Idea',
  schema: ideaInputSchema,
  supportsStatusFilter: true,
  list: (filter) => brainStorage.getIdeas(filter),
  getById: (id) => brainStorage.getIdeaById(id),
  create: (data) => brainStorage.createIdea(data),
  update: (id, data) => brainStorage.updateIdea(id, data),
  remove: (id) => brainStorage.deleteIdea(id)
});

registerEntityCrudRoutes({
  type: 'admin',
  notFoundLabel: 'Admin item',
  schema: adminInputSchema,
  supportsStatusFilter: true,
  list: (filter) => brainStorage.getAdminItems(filter),
  getById: (id) => brainStorage.getAdminById(id),
  create: (data) => brainStorage.createAdminItem(data),
  update: (id, data) => brainStorage.updateAdminItem(id, data),
  remove: (id) => brainStorage.deleteAdminItem(id)
});

// =============================================================================
// MEMORIES CRUD
// =============================================================================

const memoryUpdateSchema = partialWithoutDefaults(memoryInputSchema);

router.get('/memories', asyncHandler(async (req, res) => {
  if (req.query.yourWriting !== undefined) {
    const query = validateRequest(yourWritingQuerySchema, req.query);
    const words = await listOwnWriting();
    const page = await searchMemoryPage({ ...query, sourceRefs: words });
    return res.json({ ...page, items: page.items.map((item) => ({ ...item, longestMessageWords: words.get(item.sourceRef) })) });
  }
  if (req.query.search !== undefined) return res.json(await searchMemoryPage(validateRequest(entityQuerySchema, req.query)));
  await handleEntityList(req, res, {
    type: 'memories',
    fetchLegacy: () => brainStorage.getMemoryEntries(),
    fallbackKey: 'memories',
    // Memory bodies are large: no unpaged read.
    alwaysPaged: true
  });
}));

router.get('/memories/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  // A link saved before two copies of a conversation were merged names an id that the survivor replaced.
  const memory = await brainStorage.getMemoryEntryById(id)
    ?? (await brainStorage.getMemoryEntries()).find((entry) => entry.conversationMerge?.ids?.includes(id));
  if (!memory) {
    throw new ServerError('Memory not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(memory);
}));

// Opens the chosen messages of an imported conversation as a Writers Room work, or answers 200 with the work it already has.
router.post('/memories/:id/story', asyncHandler(async (req, res) => {
  const opened = await openConversationStory(req.params.id, validateRequest(conversationStorySchema, req.body));
  res.status(opened.created ? 201 : 200).json(opened);
}));

router.post('/memories', asyncHandler(async (req, res) => {
  const data = validateRequest(memoryInputSchema, req.body);
  const memory = await brainStorage.createMemoryEntry(data);
  res.status(201).json(memory);
}));

router.put('/memories/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(memoryUpdateSchema, req.body);
  const memory = await brainStorage.updateMemoryEntry(req.params.id, data);
  if (!memory) {
    throw new ServerError('Memory not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(memory);
}));

router.delete('/memories/:id', asyncHandler(async (req, res) => {
  const deleted = await brainService.deleteMemoryEntry(req.params.id);
  if (!deleted) {
    throw new ServerError('Memory not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
}));

export default router;
