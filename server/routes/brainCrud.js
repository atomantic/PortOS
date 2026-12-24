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

// =============================================================================
// PEOPLE CRUD
// =============================================================================

router.get('/people', asyncHandler(async (req, res) => {
  await handleEntityList(req, res, {
    type: 'people',
    fetchLegacy: () => brainStorage.getPeople(),
    fallbackKey: 'people'
  });
}));

router.get('/people/:id', asyncHandler(async (req, res) => {
  const person = await brainStorage.getPersonById(req.params.id);
  if (!person) {
    throw new ServerError('Person not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(person);
}));

router.post('/people', asyncHandler(async (req, res) => {
  const data = validateRequest(peopleInputSchema, req.body);
  const person = await brainStorage.createPerson(data);
  res.status(201).json(person);
}));

router.put('/people/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(peopleInputSchema.partial(), req.body);
  const person = await brainStorage.updatePerson(req.params.id, data);
  if (!person) {
    throw new ServerError('Person not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(person);
}));

router.delete('/people/:id', asyncHandler(async (req, res) => {
  const deleted = await brainStorage.deletePerson(req.params.id);
  if (!deleted) {
    throw new ServerError('Person not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
}));

// =============================================================================
// PROJECTS CRUD
// =============================================================================

router.get('/projects', asyncHandler(async (req, res) => {
  await handleEntityList(req, res, {
    type: 'projects',
    fetchLegacy: (query) => {
      const status = query.status;
      return brainStorage.getProjects(status ? { status } : undefined);
    },
    fallbackKey: 'projects'
  });
}));

router.get('/projects/:id', asyncHandler(async (req, res) => {
  const project = await brainStorage.getProjectById(req.params.id);
  if (!project) {
    throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(project);
}));

router.post('/projects', asyncHandler(async (req, res) => {
  const data = validateRequest(projectInputSchema, req.body);
  const project = await brainStorage.createProject(data);
  res.status(201).json(project);
}));

router.put('/projects/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(partialWithoutDefaults(projectInputSchema), req.body);
  const project = await brainStorage.updateProject(req.params.id, data);
  if (!project) {
    throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(project);
}));

router.delete('/projects/:id', asyncHandler(async (req, res) => {
  const deleted = await brainStorage.deleteProject(req.params.id);
  if (!deleted) {
    throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
}));

// =============================================================================
// IDEAS CRUD
// =============================================================================

router.get('/ideas', asyncHandler(async (req, res) => {
  await handleEntityList(req, res, {
    type: 'ideas',
    fetchLegacy: (query) => {
      const status = query.status;
      return brainStorage.getIdeas(status ? { status } : undefined);
    },
    fallbackKey: 'ideas'
  });
}));

router.get('/ideas/:id', asyncHandler(async (req, res) => {
  const idea = await brainStorage.getIdeaById(req.params.id);
  if (!idea) {
    throw new ServerError('Idea not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(idea);
}));

router.post('/ideas', asyncHandler(async (req, res) => {
  const data = validateRequest(ideaInputSchema, req.body);
  const idea = await brainStorage.createIdea(data);
  res.status(201).json(idea);
}));

router.put('/ideas/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(partialWithoutDefaults(ideaInputSchema), req.body);
  const idea = await brainStorage.updateIdea(req.params.id, data);
  if (!idea) {
    throw new ServerError('Idea not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(idea);
}));

router.delete('/ideas/:id', asyncHandler(async (req, res) => {
  const deleted = await brainStorage.deleteIdea(req.params.id);
  if (!deleted) {
    throw new ServerError('Idea not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
}));

// =============================================================================
// ADMIN CRUD
// =============================================================================

router.get('/admin', asyncHandler(async (req, res) => {
  await handleEntityList(req, res, {
    type: 'admin',
    fetchLegacy: (query) => {
      const status = query.status;
      return brainStorage.getAdminItems(status ? { status } : undefined);
    },
    fallbackKey: 'admin'
  });
}));

router.get('/admin/:id', asyncHandler(async (req, res) => {
  const item = await brainStorage.getAdminById(req.params.id);
  if (!item) {
    throw new ServerError('Admin item not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(item);
}));

router.post('/admin', asyncHandler(async (req, res) => {
  const data = validateRequest(adminInputSchema, req.body);
  const item = await brainStorage.createAdminItem(data);
  res.status(201).json(item);
}));

router.put('/admin/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(partialWithoutDefaults(adminInputSchema), req.body);
  const item = await brainStorage.updateAdminItem(req.params.id, data);
  if (!item) {
    throw new ServerError('Admin item not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(item);
}));

router.delete('/admin/:id', asyncHandler(async (req, res) => {
  const deleted = await brainStorage.deleteAdminItem(req.params.id);
  if (!deleted) {
    throw new ServerError('Admin item not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
}));

// =============================================================================
// MEMORIES CRUD
// =============================================================================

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
  const data = validateRequest(memoryInputSchema.partial(), req.body);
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
