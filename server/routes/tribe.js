import {
  personSchema,
  personUpdateSchema,
  touchpointSchema,
  touchpointListQuerySchema,
  touchpointUpdateSchema,
  memoryLinkSchema,
  outreachDraftSchema,
  listQuerySchema,
  tribeGuidSchema,
} from '../lib/tribeValidation.js';
import { emitToOperatorsOn } from '../services/socketIo.js';
import { Router } from '../lib/http/index.js';
import { isPaginationRequested, paginateArray, paginationQuerySchema, parsePagination } from '../lib/queryValidation.js';

import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import * as tribe from '../services/tribe.js';
import * as tribeOutreach from '../services/tribeOutreach.js';
import { invalidateUnansweredThreadsCache } from '../services/tribe/outreachCache.js';

const router = Router();

// Validate UUID path params before they hit the UUID-typed columns; otherwise a
// non-UUID segment raises a raw Postgres "invalid input syntax for type uuid"
// 500 (leaking the column type) instead of a clean 400.
const guidParam = (label) => (req, res, next, value) => {
  if (!tribeGuidSchema.safeParse(value).success) {
    return next(new ServerError(`Invalid ${label}`, { status: 400 }));
  }
  return next();
};
router.param('id', guidParam('person id'));
router.param('memoryId', guidParam('memory id'));
router.param('touchpointId', guidParam('touchpoint id'));

router.get('/people', asyncHandler(async (req, res) => {
  const query = validateRequest(listQuerySchema, req.query);
  const { search, ring } = query;
  const people = await tribe.listPeople({
    search: search || undefined,
    ring: ring || undefined,
  });
  res.json(isPaginationRequested(query) ? paginateArray(people, query, { maxLimit: 500 }) : { people });
}));

// Care summary — overdue-contact status computed server-side (single source of
// truth) for the dashboard widget and proactive-alerts check.
router.get('/care', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(paginationQuerySchema, req.query), { defaultLimit: 5, maxLimit: 50 });
  const summary = await tribe.getCareSummary(limit);
  res.json(summary);
}));

// Report of emails/phones shared by more than one person (#5908). `tribe_people` has
// no uniqueness on those columns, so a routine sync can silently re-target a shared
// identifier from one person to the other. Detection only — never merges or writes.
router.get('/duplicate-identifiers', asyncHandler(async (req, res) => {
  res.json(await tribe.checkDuplicateTribeIdentifiers());
}));

// Unanswered inbound threads from Tribe people, detected from the activity
// timeline (#2158). Detection only — NO LLM. Feeds the Tribe Outreach panel and
// mirrors the `tribe_unanswered` proactive alert.
router.get('/outreach', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(paginationQuerySchema, req.query), { defaultLimit: 8, maxLimit: 50 });
  const { threads, skippedScopes } = await tribeOutreach.findUnansweredTribeOutreach({ limit });
  res.json({ threads, skippedScopes });
}));

// Generate a grounded outreach draft for one unanswered thread and file it through
// the existing draft-then-approve pipeline. This is the user-action-gated LLM step
// — it never auto-sends. The client shows the returned draft for review.
router.post('/outreach/draft', asyncHandler(async (req, res) => {
  const data = validateRequest(outreachDraftSchema, req.body);
  const result = await tribeOutreach.generateOutreachDraft(data);
  emitToOperatorsOn(req.app.get('io'), 'messages:draft:created', { draftId: result.draft.id });
  res.status(201).json(result);
}));

// Detection is cached; drop it with every change so OutreachQueue's re-read is fresh.
function notifyTribeChanged(req, payload) {
  invalidateUnansweredThreadsCache();
  emitToOperatorsOn(req.app.get('io'), 'tribe:changed', payload);
}

router.post('/people', asyncHandler(async (req, res) => {
  const data = validateRequest(personSchema, req.body);
  const person = await tribe.createPerson(data);
  notifyTribeChanged(req, { personId: person.id });
  res.status(201).json(person);
}));

router.put('/people/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(personUpdateSchema, req.body);
  const person = await tribe.updatePerson(req.params.id, data);
  if (!person) throw new ServerError('Person not found', { status: 404 });
  notifyTribeChanged(req, { personId: person.id });
  res.json(person);
}));

router.delete('/people/:id', asyncHandler(async (req, res) => {
  const deleted = await tribe.deletePerson(req.params.id);
  if (!deleted) throw new ServerError('Person not found', { status: 404 });
  notifyTribeChanged(req, { personId: req.params.id });
  res.json({ success: true });
}));

router.get('/people/:id/touchpoints', asyncHandler(async (req, res) => {
  const query = validateRequest(touchpointListQuerySchema, req.query);
  const { limit } = parsePagination(query, { defaultLimit: 50, maxLimit: 200 });
  const [happenedAt, id] = query.before?.split('_') ?? [];
  // One row past the page tells whether there is a next one.
  const rows = await tribe.listTouchpoints(req.params.id, limit + 1, query.before ? { happenedAt, id } : null);
  const touchpoints = rows.slice(0, limit);
  const last = touchpoints.at(-1);
  res.json({ touchpoints, nextCursor: rows.length > limit ? `${last.happenedAt}_${last.id}` : null });
}));

// Each touchpoint write answers with the person it changed (last contact, count),
// so the client applies it without a re-read.
router.post('/people/:id/touchpoints', asyncHandler(async (req, res) => {
  const data = validateRequest(touchpointSchema, req.body);
  const touchpoint = await tribe.createTouchpoint(req.params.id, data);
  notifyTribeChanged(req, { personId: req.params.id });
  res.status(201).json({ ...touchpoint, person: await tribe.getPerson(req.params.id) });
}));

router.patch('/people/:id/touchpoints/:touchpointId', asyncHandler(async (req, res) => {
  const data = validateRequest(touchpointUpdateSchema, req.body);
  const touchpoint = await tribe.updateTouchpoint(req.params.id, req.params.touchpointId, data);
  if (!touchpoint) throw new ServerError('Touchpoint not found', { status: 404 });
  notifyTribeChanged(req, { personId: req.params.id });
  res.json({ touchpoint, person: await tribe.getPerson(req.params.id) });
}));

router.delete('/people/:id/touchpoints/:touchpointId', asyncHandler(async (req, res) => {
  const deleted = await tribe.deleteTouchpoint(req.params.id, req.params.touchpointId);
  if (!deleted) throw new ServerError('Touchpoint not found', { status: 404 });
  notifyTribeChanged(req, { personId: req.params.id });
  res.json({ success: true, person: await tribe.getPerson(req.params.id) });
}));

router.get('/people/:id/memories', asyncHandler(async (req, res) => {
  const links = await tribe.listMemoryLinks(req.params.id);
  res.json({ links });
}));

router.post('/people/:id/memories', asyncHandler(async (req, res) => {
  const { memoryId, note } = validateRequest(memoryLinkSchema, req.body);
  await tribe.linkMemory(req.params.id, memoryId, note);
  const links = await tribe.listMemoryLinks(req.params.id);
  notifyTribeChanged(req, { personId: req.params.id });
  res.status(201).json({ links });
}));

router.delete('/people/:id/memories/:memoryId', asyncHandler(async (req, res) => {
  await tribe.unlinkMemory(req.params.id, req.params.memoryId);
  notifyTribeChanged(req, { personId: req.params.id });
  res.json({ success: true });
}));

export default router;
