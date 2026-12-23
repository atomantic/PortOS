import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorEvents } from '../lib/errorHandler.js';
import tribeRoutes from './tribe.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set; an
// EventEmitter with no 'error' listener would rethrow and hang the response, so
// swallow it (matches routes/voice.test.js, routes/localLlm.test.js).
errorEvents.on('error', () => {});

vi.mock('../services/tribe.js', () => ({
  listPeople: vi.fn(),
  getCareSummary: vi.fn(),
  checkDuplicateTribeIdentifiers: vi.fn(),
  getPerson: vi.fn(),
  createPerson: vi.fn(),
  updatePerson: vi.fn(),
  deletePerson: vi.fn(),
  listTouchpoints: vi.fn(),
  createTouchpoint: vi.fn(),
  updateTouchpoint: vi.fn(),
  deleteTouchpoint: vi.fn(),
  listMemoryLinks: vi.fn(),
  linkMemory: vi.fn(),
  unlinkMemory: vi.fn(),
}));

vi.mock('../services/tribeOutreach.js', () => ({
  findUnansweredTribeThreads: vi.fn(),
  findUnansweredTribeOutreach: vi.fn(),
  generateOutreachDraft: vi.fn(),
}));

vi.mock('../services/tribe/outreachCache.js', () => ({
  invalidateUnansweredThreadsCache: vi.fn(),
}));

import * as tribe from '../services/tribe.js';
import * as tribeOutreach from '../services/tribeOutreach.js';
import { invalidateUnansweredThreadsCache } from '../services/tribe/outreachCache.js';

const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const MEMORY_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';

describe('Tribe Routes', () => {
  it('rejects a repeated query key with 400 (touchpoints, #16428)', async () => {
    const res = await request(app).get('/api/tribe/people/00000000-0000-4000-8000-000000000001/touchpoints?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  it('rejects a repeated query key with 400 (outreach, #16428)', async () => {
    const res = await request(app).get('/api/tribe/outreach?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  it('rejects a repeated query key with 400 (care, #16428)', async () => {
    const res = await request(app).get('/api/tribe/care?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  let app;
  let emit;

  beforeEach(() => {
    emit = vi.fn();
    app = express();
    app.use(express.json());
    app.set('io', recordingOperatorIo(emit));
    app.use('/api/tribe', tribeRoutes);
    vi.clearAllMocks();
  });

  it.each(['2026-13-45', '2026-02-30', '0000-00-00', '2025-02-29'])(
    'rejects invalid contact dates (%s) before creating or updating a person', async (lastContact) => {
      const created = await request(app).post('/api/tribe/people').send({ name: 'Example', lastContact });
      const updated = await request(app).put('/api/tribe/people/' + PERSON_ID).send({ lastContact });
      for (const response of [created, updated]) {
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('VALIDATION_ERROR');
      }
      expect(tribe.createPerson).not.toHaveBeenCalled();
      expect(tribe.updatePerson).not.toHaveBeenCalled();
    },
  );

  it.each([
    { localDate: '2026-13-45' },
    { happenedAt: '0000-01-01T00:00:00Z' },
  ])('rejects an invalid touchpoint date before writing (%j)', async (body) => {
    const response = await request(app).post('/api/tribe/people/' + PERSON_ID + '/touchpoints').send(body);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(tribe.createTouchpoint).not.toHaveBeenCalled();
  });

  it('lists people with search and ring filters', async () => {
    tribe.listPeople.mockResolvedValue([{ id: PERSON_ID, name: 'Ada' }]);

    const response = await request(app).get('/api/tribe/people?search=ada&ring=core');

    expect(response.status).toBe(200);
    expect(response.body.people).toEqual([{ id: PERSON_ID, name: 'Ada' }]);
    expect(tribe.listPeople).toHaveBeenCalledWith({ search: 'ada', ring: 'core' });
  });

  it('returns the legacy list or a page when requested', async () => {
    const records = [{ id: 'first' }, { id: 'second' }, { id: 'third' }];
    tribe.listPeople.mockResolvedValueOnce(records).mockResolvedValueOnce(records);
    const list = await request(app).get('/api/tribe/people?search=test&ring=core');
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ people: records });
    const page = await request(app).get('/api/tribe/people?search=test&ring=core&limit=1&offset=1');
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ items: [records[1]], total: 3, limit: 1, offset: 1 });
    expect(tribe.listPeople).toHaveBeenLastCalledWith({ search: 'test', ring: 'core' });
    expect((await request(app).get('/api/tribe/people?limit=1&limit=2')).status).toBe(400);
  });

  it('returns the care summary with a clamped limit', async () => {
    tribe.getCareSummary.mockResolvedValue({ hasPeople: true, peopleCount: 2, overdueCount: 1, overdue: [] });

    const response = await request(app).get('/api/tribe/care?limit=999');

    expect(response.status).toBe(200);
    expect(response.body.overdueCount).toBe(1);
    expect(tribe.getCareSummary).toHaveBeenCalledWith(50); // clamped from 999
  });

  it('creates a person and emits tribe changes', async () => {
    tribe.createPerson.mockResolvedValue({ id: PERSON_ID, name: 'Ada', ring: 'core' });

    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: 'Ada', ring: 'core', tags: ['mentor'] });

    expect(response.status).toBe(201);
    expect(response.body.id).toBe(PERSON_ID);
    expect(tribe.createPerson).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Ada',
      ring: 'core',
      tags: ['mentor'],
    }));
    expect(emit).toHaveBeenCalledWith('tribe:changed', { personId: PERSON_ID });
    expect(invalidateUnansweredThreadsCache).toHaveBeenCalledTimes(1);
  });

  it('accepts and forwards an emails array on create', async () => {
    tribe.createPerson.mockResolvedValue({ id: PERSON_ID, name: 'Ada' });

    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: 'Ada', emails: ['ada@work.com', 'ada@home.com'] });

    expect(response.status).toBe(201);
    expect(tribe.createPerson).toHaveBeenCalledWith(expect.objectContaining({
      emails: ['ada@work.com', 'ada@home.com'],
    }));
  });

  it('updates a person with partial fields', async () => {
    tribe.updatePerson.mockResolvedValue({ id: PERSON_ID, name: 'Ada', nextMove: 'Coffee' });

    const response = await request(app)
      .put(`/api/tribe/people/${PERSON_ID}`)
      .send({ nextMove: 'Coffee' });

    expect(response.status).toBe(200);
    expect(tribe.updatePerson).toHaveBeenCalledWith(PERSON_ID, { nextMove: 'Coffee' });
    expect(emit).toHaveBeenCalledWith('tribe:changed', { personId: PERSON_ID });
  });

  it('edits and deletes a touchpoint, answering with the person and announcing the change', async () => {
    const path = `/api/tribe/people/${PERSON_ID}/touchpoints/${MEMORY_ID}`;
    tribe.updateTouchpoint.mockResolvedValue({ id: MEMORY_ID });
    tribe.deleteTouchpoint.mockResolvedValue(true);
    tribe.getPerson.mockResolvedValue({ id: PERSON_ID, lastContact: '2026-04-01' });

    const edited = await request(app).patch(path).send({ summary: 'Edited note' });
    expect(edited.body.person.lastContact).toBe('2026-04-01');
    expect(tribe.updateTouchpoint).toHaveBeenCalledWith(PERSON_ID, MEMORY_ID, { summary: 'Edited note' });
    expect(emit).toHaveBeenCalledWith('tribe:changed', { personId: PERSON_ID });

    emit.mockClear();
    const removed = await request(app).delete(path);
    expect(removed.status).toBe(200);
    expect(removed.body.person.lastContact).toBe('2026-04-01');
    expect(emit).toHaveBeenCalledWith('tribe:changed', { personId: PERSON_ID });

    tribe.deleteTouchpoint.mockResolvedValue(false);
    expect((await request(app).delete(path)).status).toBe(404);
    expect((await request(app).patch(path).send({ localDate: '2026-04-01' })).status).toBe(400);
  });

  it('rejects a future time or an impossible calendar day on log and edit, and an unknown id', async () => {
    const list = `/api/tribe/people/${PERSON_ID}/touchpoints`;
    const item = `${list}/${MEMORY_ID}`;
    tribe.createTouchpoint.mockClear();
    tribe.updateTouchpoint.mockClear();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const mismatched = { happenedAt: '2026-01-10T12:00:00.000Z', localDate: '2026-01-20' };
    for (const body of [{ happenedAt: tomorrow }, mismatched]) {
      expect((await request(app).post(list).send(body)).status).toBe(400);
      expect((await request(app).patch(item).send(body)).status).toBe(400);
    }
    expect(tribe.createTouchpoint).not.toHaveBeenCalled();
    expect(tribe.updateTouchpoint).not.toHaveBeenCalled();

    tribe.updateTouchpoint.mockResolvedValue(null);
    expect((await request(app).patch(item).send({ summary: 'x' })).status).toBe(404);
  });

  it('pages touchpoints by cursor', async () => {
    const path = `/api/tribe/people/${PERSON_ID}/touchpoints`;
    const row = (n) => ({ id: `${n}1111111-1111-4111-8111-111111111111`, happenedAt: `2026-01-0${9 - n}T12:00:00.000Z` });
    tribe.listTouchpoints.mockResolvedValue([row(1), row(2), row(3)]);
    const first = await request(app).get(`${path}?limit=2`);
    expect(first.body.touchpoints).toHaveLength(2);
    expect(tribe.listTouchpoints).toHaveBeenLastCalledWith(PERSON_ID, 3, null);

    tribe.listTouchpoints.mockResolvedValue([row(3)]);
    const second = await request(app).get(`${path}?limit=2&before=${encodeURIComponent(first.body.nextCursor)}`);
    expect(second.body.nextCursor).toBeNull();
    expect(tribe.listTouchpoints).toHaveBeenLastCalledWith(PERSON_ID, 3, { happenedAt: row(2).happenedAt, id: row(2).id });
    expect((await request(app).get(`${path}?before=nonsense`)).status).toBe(400);
  });

  it('forwards calendar fields on a manual touchpoint', async () => {
    const touchpoint = {
      id: 'touch-1',
      personId: PERSON_ID,
      source: 'calendar',
      calendarAccountId: ACCOUNT_ID,
      calendarEventId: 'event-1',
    };
    tribe.createTouchpoint.mockResolvedValue(touchpoint);

    const response = await request(app)
      .post(`/api/tribe/people/${PERSON_ID}/touchpoints`)
      .send({
        happenedAt: '2026-06-18T15:00:00.000Z',
        localDate: '2026-06-19',
        source: 'calendar',
        calendarAccountId: ACCOUNT_ID,
        calendarEventId: 'event-1',
        metadata: { title: 'Walk' },
      });

    expect(response.status).toBe(201);
    expect(response.body.calendarEventId).toBe('event-1');
    expect(tribe.createTouchpoint).toHaveBeenCalledWith(PERSON_ID, expect.objectContaining({
      source: 'calendar',
      localDate: '2026-06-19',
      calendarAccountId: ACCOUNT_ID,
      calendarEventId: 'event-1',
      metadata: { title: 'Walk' },
    }));
  });

  it('rejects an invalid local date on a manual touchpoint', async () => {
    const response = await request(app)
      .post(`/api/tribe/people/${PERSON_ID}/touchpoints`)
      .send({ localDate: '06/19/2026' });

    expect(response.status).toBe(400);
    expect(tribe.createTouchpoint).not.toHaveBeenCalled();
  });

  it('links and unlinks brain memories for a person', async () => {
    tribe.linkMemory.mockResolvedValue({ personId: PERSON_ID, memoryId: MEMORY_ID });
    tribe.listMemoryLinks.mockResolvedValue([{ personId: PERSON_ID, memoryId: MEMORY_ID }]);

    const createResponse = await request(app)
      .post(`/api/tribe/people/${PERSON_ID}/memories`)
      .send({ memoryId: MEMORY_ID, note: 'Birthday context' });

    expect(createResponse.status).toBe(201);
    expect(createResponse.body.links).toEqual([{ personId: PERSON_ID, memoryId: MEMORY_ID }]);
    expect(tribe.linkMemory).toHaveBeenCalledWith(PERSON_ID, MEMORY_ID, 'Birthday context');

    tribe.unlinkMemory.mockResolvedValue(true);
    const deleteResponse = await request(app)
      .delete(`/api/tribe/people/${PERSON_ID}/memories/${MEMORY_ID}`);

    expect(deleteResponse.status).toBe(200);
    expect(deleteResponse.body.success).toBe(true);
    expect(tribe.unlinkMemory).toHaveBeenCalledWith(PERSON_ID, MEMORY_ID);
  });

  it('rejects an empty name before service calls', async () => {
    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: '', ring: 'core' });

    expect(response.status).toBe(400);
    expect(tribe.createPerson).not.toHaveBeenCalled();
  });

  it('rejects an out-of-enum ring before service calls', async () => {
    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: 'Ada', ring: 'outer-space' });

    expect(response.status).toBe(400);
    expect(tribe.createPerson).not.toHaveBeenCalled();
  });

  it('rejects a blank lastContact (must be a date or null, not "")', async () => {
    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: 'Ada', ring: 'core', lastContact: '' });

    expect(response.status).toBe(400);
    expect(tribe.createPerson).not.toHaveBeenCalled();
  });

  it('accepts a create payload with lastContact: null', async () => {
    tribe.createPerson.mockResolvedValue({ id: PERSON_ID, name: 'Ada' });

    const response = await request(app)
      .post('/api/tribe/people')
      .send({ name: 'Ada', ring: 'core', lastContact: null });

    expect(response.status).toBe(201);
    expect(tribe.createPerson).toHaveBeenCalledWith(expect.objectContaining({ lastContact: null }));
  });

  it('rejects a PUT body that carries an id (id comes from the URL)', async () => {
    const response = await request(app)
      .put(`/api/tribe/people/${PERSON_ID}`)
      .send({ id: PERSON_ID, name: 'Ada' });

    expect(response.status).toBe(400);
    expect(tribe.updatePerson).not.toHaveBeenCalled();
  });

  it('rejects a non-UUID person id path param with 400 on every surviving id route', async () => {
    for (const [method, path] of [['put', ''], ['delete', ''], ['get', '/touchpoints'], ['get', '/memories']]) {
      const response = await request(app)[method](`/api/tribe/people/not-a-uuid${path}`);
      expect(response.status, `${method} ${path}`).toBe(400);
    }
    expect(tribe.updatePerson).not.toHaveBeenCalled();
  });

  it('rejects an out-of-enum ring query param with 400', async () => {
    const response = await request(app).get('/api/tribe/people?ring=outer-space');

    expect(response.status).toBe(400);
    expect(tribe.listPeople).not.toHaveBeenCalled();
  });

  it('returns 404 when updating a missing person', async () => {
    tribe.updatePerson.mockResolvedValue(null);

    const response = await request(app)
      .put(`/api/tribe/people/${PERSON_ID}`)
      .send({ nextMove: 'Coffee' });

    expect(response.status).toBe(404);
    expect(emit).not.toHaveBeenCalledWith('tribe:changed', expect.anything());
  });

  it('returns 404 when deleting a missing person', async () => {
    tribe.deletePerson.mockResolvedValue(false);

    const response = await request(app).delete(`/api/tribe/people/${PERSON_ID}`);

    expect(response.status).toBe(404);
    expect(emit).not.toHaveBeenCalledWith('tribe:changed', expect.anything());
  });

  it('lists unanswered outreach threads with a clamped limit', async () => {
    tribeOutreach.findUnansweredTribeOutreach.mockResolvedValue({
      threads: [{ conversationKey: 'chat:1', personId: PERSON_ID, personName: 'Ada', daysAgo: 3 }],
      skippedScopes: [{ source: 'imessage', reason: 'more than 10000 messages in the last 14 days' }],
    });

    const response = await request(app).get('/api/tribe/outreach?limit=999');

    expect(response.status).toBe(200);
    expect(response.body.threads).toHaveLength(1);
    expect(response.body.skippedScopes).toEqual([{ source: 'imessage', reason: 'more than 10000 messages in the last 14 days' }]);
    expect(tribeOutreach.findUnansweredTribeOutreach).toHaveBeenCalledWith({ limit: 50 }); // clamped
  });

  it('passes a reply provider failure through with its status, message and code', async () => {
    const { ServerError } = await import('../lib/errorHandler.js');
    tribeOutreach.generateOutreachDraft.mockRejectedValue(
      new ServerError('Provider rejected the request: model unavailable', { status: 422, code: 'PROVIDER_REJECTED' }),
    );

    const response = await request(app)
      .post('/api/tribe/outreach/draft')
      .send({ personId: PERSON_ID, source: 'imessage', chatGuid: 'chat-1' });

    expect(response.status).toBe(422);
    expect(response.body.code).toBe('PROVIDER_REJECTED');
    expect(response.body.error).toBe('Provider rejected the request: model unavailable');
  });

  it('generates an outreach draft and announces the new draft', async () => {
    tribeOutreach.generateOutreachDraft.mockResolvedValue({
      draft: { id: '44444444-4444-4444-8444-444444444444', body: 'Hey Ada!' },
      person: { id: PERSON_ID, name: 'Ada' },
    });

    const response = await request(app)
      .post('/api/tribe/outreach/draft')
      .send({ personId: PERSON_ID, source: 'imessage', chatGuid: 'chat-1' });

    expect(response.status).toBe(201);
    expect(response.body.draft.body).toBe('Hey Ada!');
    expect(tribeOutreach.generateOutreachDraft).toHaveBeenCalledWith(
      expect.objectContaining({ personId: PERSON_ID, source: 'imessage', chatGuid: 'chat-1' }),
    );
    expect(emit).toHaveBeenCalledWith('messages:draft:created', { draftId: '44444444-4444-4444-8444-444444444444' });
  });

  it('rejects an outreach draft request with a non-UUID personId', async () => {
    const response = await request(app)
      .post('/api/tribe/outreach/draft')
      .send({ personId: 'not-a-uuid', chatGuid: 'chat-1' });

    expect(response.status).toBe(400);
    expect(tribeOutreach.generateOutreachDraft).not.toHaveBeenCalled();
  });

  it('rejects an outreach draft request with no conversation key', async () => {
    const response = await request(app)
      .post('/api/tribe/outreach/draft')
      .send({ personId: PERSON_ID }); // valid person, but no thread/chat/convo/handle

    expect(response.status).toBe(400);
    expect(tribeOutreach.generateOutreachDraft).not.toHaveBeenCalled();
  });
});
