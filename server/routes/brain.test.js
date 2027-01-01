import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { ServerError } from '../lib/errorHandler.js';
import brainRoutes from './brain.js';

// Mock the brain service
const recordUserAction = vi.hoisted(() => vi.fn(async () => ({ id: 'evt' })));
vi.mock('../services/userActions.js', () => ({ recordUserAction }));

vi.mock('../services/brain/brain.js', () => ({
  captureThought: vi.fn(),
  resolveReview: vi.fn(),
  fixClassification: vi.fn(),
  retryClassification: vi.fn(),
  deleteMemoryEntry: vi.fn()
}));
vi.mock('../services/brain/brainStorage.js', async (importOriginal) => ({
  ...await importOriginal(),
  getInboxLog: vi.fn(),
  getInboxPage: vi.fn(),
  getInboxLogById: vi.fn(),
  getInboxLogCounts: vi.fn(),
  getEntityPage: vi.fn(),
  toMemoryListItem: vi.fn((m) => m),
  getPeople: vi.fn(),
  getPersonById: vi.fn(),
  createPerson: vi.fn(),
  updatePerson: vi.fn(),
  deletePerson: vi.fn(),
  getProjects: vi.fn(),
  getProjectById: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  getIdeas: vi.fn(),
  getIdeaById: vi.fn(),
  createIdea: vi.fn(),
  updateIdea: vi.fn(),
  deleteIdea: vi.fn(),
  getAdminItems: vi.fn(),
  getAdminById: vi.fn(),
  createAdminItem: vi.fn(),
  updateAdminItem: vi.fn(),
  deleteAdminItem: vi.fn(),
  getMemoryEntries: vi.fn(),
  getMemoryEntryById: vi.fn(),
  createMemoryEntry: vi.fn(),
  updateMemoryEntry: vi.fn(),
  loadMeta: vi.fn(),
  updateMeta: vi.fn(),
  getSummary: vi.fn(),
  getLinks: vi.fn(),
  getLinksPage: vi.fn(),
  listLinkIds: vi.fn(),
  getLinkById: vi.fn(),
  getLinkByUrl: vi.fn(),
  updateLink: vi.fn(),
  reorderLinks: vi.fn(),
  deleteLink: vi.fn(),
  getBuckets: vi.fn(),
  getBucketById: vi.fn(),
  createBucket: vi.fn(),
  updateBucket: vi.fn(),
  reorderBuckets: vi.fn(),
  deleteBucket: vi.fn()
}));
vi.mock('../services/brain/brainLinks.js', () => ({
  createLinkFromUrl: vi.fn(),
  cloneRepoInBackground: vi.fn(),
  createBucketAppended: vi.fn(),
  deleteBucketAndUnlinkChildren: vi.fn()
}));

vi.mock('../services/idealoomLists.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  listLists: vi.fn(),
  getList: vi.fn(),
  createList: vi.fn(),
  updateList: vi.fn(),
  deleteList: vi.fn()
}));

vi.mock('../services/idealoomAutoSync.js', () => ({ scheduleAutoSync: vi.fn() }));

vi.mock('../services/idealoomObsidian.js', () => ({
  importFromObsidian: vi.fn(),
  exportToObsidian: vi.fn(),
}));

// Mock the brain graph service
vi.mock('../services/brain/brainGraph.js', () => ({
  getBrainGraphSearchIndex: vi.fn(),
  getBrainGraphOverview: vi.fn(),
  getBrainGraphNeighborhood: vi.fn()
}));

// Mock the brain memory bridge
vi.mock('../services/brain/brainMemoryBridge.js', () => ({
  syncAllBrainData: vi.fn(),
  getEmbeddingCoverage: vi.fn()
}));

// Mock the brain sync log service
vi.mock('../services/brain/brainSyncLog.js', () => ({
  getChangesSince: vi.fn()
}));

// Mock the brain anti-entropy reconcile service (#1077). Only the two read
// endpoints are exposed over HTTP; applyBrainSnapshot is orchestrator-only.
vi.mock('../services/brain/brainReconcile.js', () => ({
  getBrainChecksum: vi.fn(),
  getBrainSnapshot: vi.fn()
}));

// Route tests stay hermetic against host-local federation settings (#26e83f71)
vi.mock('../services/sharing/peerPullAuthorization.js', () => ({
  authorizePeerPull: vi.fn(async () => ({ allowed: true }))
}));

// Mock the brain journal service
vi.mock('../services/brain/brainJournal.js', () => ({
  listJournals: vi.fn(),
  getJournal: vi.fn(),
  appendJournal: vi.fn(),
  setJournalContent: vi.fn(),
  deleteJournal: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  resyncAllToObsidian: vi.fn(),
  getToday: vi.fn(() => Promise.resolve('2026-04-17')),
  resolveDate: vi.fn((d) => Promise.resolve(d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '2026-04-17')),
  isIsoDate: vi.fn((date) => {
    if (typeof date !== 'string') return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) return false;
    const [, y, m, d] = match.map((v, i) => (i === 0 ? v : Number(v)));
    const parsed = new Date(Date.UTC(y, m - 1, d));
    return parsed.getUTCFullYear() === y
      && parsed.getUTCMonth() === m - 1
      && parsed.getUTCDate() === d;
  })
}));

// Import mocked modules
import * as brainService from '../services/brain/brain.js';
import * as brainStorage from '../services/brain/brainStorage.js';
import * as brainLinks from '../services/brain/brainLinks.js';
import * as ideaLoomLists from '../services/idealoomLists.js';
import * as ideaLoomObsidian from '../services/idealoomObsidian.js';
import { scheduleAutoSync } from '../services/idealoomAutoSync.js';
import { getBrainGraphSearchIndex, getBrainGraphOverview, getBrainGraphNeighborhood } from '../services/brain/brainGraph.js';
import { syncAllBrainData, getEmbeddingCoverage } from '../services/brain/brainMemoryBridge.js';
import { getChangesSince } from '../services/brain/brainSyncLog.js';
import { getBrainChecksum, getBrainSnapshot } from '../services/brain/brainReconcile.js';
import * as journal from '../services/brain/brainJournal.js';

describe('Brain Routes', () => {
  let app;
  const LIST_ID = 'c17c0284-b7de-4db6-a09c-7f735f0fd501';

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/brain', brainRoutes);
    vi.clearAllMocks();
  });

  describe('IdeaLoom local lists', () => {
    const listInput = {
      prompt: 'Find practical improvements', title: 'Practical improvements',
      category: 'product', ideas: ['Improve empty states']
    };

    it('uses the static settings route before the native idea id route', async () => {
      ideaLoomLists.getSettings.mockResolvedValue({ enabled: false, obsidianVaultId: null, autoSync: false });
      const response = await request(app).get('/api/brain/ideas/idealoom/settings');
      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(false);
      expect(brainStorage.getIdeaById).not.toHaveBeenCalled();
    });

    it('validates local list CRUD input and preserves native Brain ideas', async () => {
      ideaLoomLists.createList.mockResolvedValue({ id: LIST_ID, ...listInput, status: 'draft' });
      const created = await request(app).post('/api/brain/ideas/idealoom/lists').send(listInput);
      expect(created.status).toBe(201);
      expect(ideaLoomLists.createList).toHaveBeenCalledWith({ ...listInput, status: 'draft' });
      expect(brainStorage.createIdea).not.toHaveBeenCalled();

      const rejected = await request(app).post('/api/brain/ideas/idealoom/lists').send({ ...listInput, ideas: [''] });
      expect(rejected.status).toBe(400);
    });

    it('updates and deletes a list by id', async () => {
      const stored = { id: LIST_ID, ...listInput, status: 'draft' };

      ideaLoomLists.updateList.mockResolvedValue({ ...stored, title: 'Renamed' });
      const updated = await request(app)
        .put(`/api/brain/ideas/idealoom/lists/${LIST_ID}`)
        .send({ title: 'Renamed' });
      expect(updated.status).toBe(200);
      expect(ideaLoomLists.updateList).toHaveBeenCalledWith(LIST_ID, { title: 'Renamed' });
      expect(brainStorage.updateIdea).not.toHaveBeenCalled();

      // deleteList resolving true is what makes this a 204 rather than a 404 —
      // the service must report whether the record actually existed.
      ideaLoomLists.deleteList.mockResolvedValue(true);
      const removed = await request(app).delete(`/api/brain/ideas/idealoom/lists/${LIST_ID}`);
      expect(removed.status).toBe(204);
      expect(ideaLoomLists.deleteList).toHaveBeenCalledWith(LIST_ID);
      expect(brainStorage.deleteIdea).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown id on every id-addressed route', async () => {
      ideaLoomLists.getList.mockResolvedValue(null);
      ideaLoomLists.updateList.mockResolvedValue(null);
      ideaLoomLists.deleteList.mockResolvedValue(false);

      // The service is mocked here, so this pins the ROUTE contract: a falsy
      // service result becomes a 404 on every id-addressed verb, for a
      // well-formed id and a malformed one alike. That the service itself
      // returns falsy for a bad id is covered against the live store in
      // services/idealoomLists.test.js.
      for (const id of [LIST_ID, 'not-a-uuid']) {
        expect((await request(app).put(`/api/brain/ideas/idealoom/lists/${id}`).send({ title: 'x' })).status).toBe(404);
        expect((await request(app).delete(`/api/brain/ideas/idealoom/lists/${id}`)).status).toBe(404);
      }
    });
  });

  describe('IdeaLoom Obsidian exchange', () => {
    it('validates explicit import and export actions and returns their results', async () => {
      ideaLoomObsidian.importFromObsidian.mockResolvedValue({ counts: { imported: 1 } });
      ideaLoomObsidian.exportToObsidian.mockResolvedValue({ counts: { exported: 1 } });

      const imported = await request(app).post('/api/brain/ideas/idealoom/import').send({});
      expect(imported.status).toBe(200);
      expect(imported.body.counts.imported).toBe(1);
      expect(ideaLoomObsidian.importFromObsidian).toHaveBeenCalledOnce();

      const exported = await request(app)
        .post('/api/brain/ideas/idealoom/sync')
        .send({ listId: LIST_ID });
      expect(exported.status).toBe(200);
      expect(exported.body.counts.exported).toBe(1);
      // recreateMissing defaults to false: an export that does not ASK to
      // recover a deleted note must never be handed a truthy switch.
      expect(ideaLoomObsidian.exportToObsidian).toHaveBeenCalledWith({ listId: LIST_ID, recreateMissing: false });

      const recovered = await request(app)
        .post('/api/brain/ideas/idealoom/sync')
        .send({ listId: LIST_ID, recreateMissing: true });
      expect(recovered.status).toBe(200);
      expect(ideaLoomObsidian.exportToObsidian).toHaveBeenLastCalledWith({ listId: LIST_ID, recreateMissing: true });
    });

    it('schedules automatic sync from local edits only, never from an exchange', async () => {
      const input = {
        prompt: 'Find practical improvements', title: 'Practical improvements',
        category: 'product', ideas: ['Improve empty states']
      };
      ideaLoomLists.createList.mockResolvedValue({ id: LIST_ID, ...input });
      ideaLoomLists.updateList.mockResolvedValue({ id: LIST_ID, ...input, title: 'Renamed' });
      ideaLoomLists.deleteList.mockResolvedValue(true);
      ideaLoomObsidian.importFromObsidian.mockResolvedValue({ counts: { imported: 1 } });
      ideaLoomObsidian.exportToObsidian.mockResolvedValue({ counts: { exported: 1 } });

      await request(app).post('/api/brain/ideas/idealoom/lists').send(input);
      await request(app).put(`/api/brain/ideas/idealoom/lists/${LIST_ID}`).send({ title: 'Renamed' });
      expect(scheduleAutoSync).toHaveBeenCalledTimes(2);
      expect(scheduleAutoSync).toHaveBeenCalledWith(LIST_ID);

      scheduleAutoSync.mockClear();
      // Deleting a list must not schedule a write — the vault note is the
      // user's to remove. Import/export must not either, or the two halves of
      // the exchange would keep re-triggering each other.
      await request(app).delete(`/api/brain/ideas/idealoom/lists/${LIST_ID}`);
      await request(app).post('/api/brain/ideas/idealoom/import').send({});
      await request(app).post('/api/brain/ideas/idealoom/sync').send({});
      expect(scheduleAutoSync).not.toHaveBeenCalled();
    });

    it('rejects unknown exchange request fields', async () => {
      expect((await request(app).post('/api/brain/ideas/idealoom/import').send({ force: true })).status).toBe(400);
      expect((await request(app).post('/api/brain/ideas/idealoom/sync').send({ direction: 'both' })).status).toBe(400);
      expect(ideaLoomObsidian.importFromObsidian).not.toHaveBeenCalled();
      expect(ideaLoomObsidian.exportToObsidian).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // CAPTURE & INBOX
  // ===========================================================================

  describe('POST /api/brain/capture', () => {
    it('should capture a thought and return result', async () => {
      const mockResult = {
        inboxLog: {
          id: 'inbox-001',
          capturedText: 'Test thought',
          status: 'filed',
          classification: {
            destination: 'ideas',
            confidence: 0.9,
            title: 'Test Idea'
          }
        },
        filedRecord: { id: 'idea-001', title: 'Test Idea' },
        message: 'Filed to ideas: Test Idea'
      };
      brainService.captureThought.mockResolvedValue(mockResult);

      const response = await request(app)
        .post('/api/brain/capture')
        .send({ text: 'Test thought' });

      expect(response.status).toBe(200);
      expect(response.body.inboxLog.id).toBe('inbox-001');
      expect(brainService.captureThought).toHaveBeenCalledWith('Test thought', undefined, undefined, { creative: undefined });
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        type: 'brain.capture',
        target: 'inbox-001',
        summary: 'captured thought',
        payload: { id: 'inbox-001' },
      }));
      expect(JSON.stringify(recordUserAction.mock.calls[0][0])).not.toContain('Test thought');
    });

    it('should return 400 if text is missing', async () => {
      const response = await request(app)
        .post('/api/brain/capture')
        .send({});

      expect(response.status).toBe(400);
    });

    it('should pass provider and model overrides', async () => {
      brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'inbox-002' } });

      await request(app)
        .post('/api/brain/capture')
        .send({ text: 'Test', providerOverride: 'openai', modelOverride: 'gpt-4' });

      expect(brainService.captureThought).toHaveBeenCalledWith('Test', 'openai', 'gpt-4', { creative: undefined });
    });

    it('should forward the creative flag when set', async () => {
      brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'inbox-003' } });

      await request(app)
        .post('/api/brain/capture')
        .send({ text: 'a sentient city', creative: true });

      expect(brainService.captureThought).toHaveBeenCalledWith('a sentient city', undefined, undefined, { creative: true });
    });

    it('should forward a URL note to the capture service', async () => {
      brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'inbox-004' } });

      await request(app)
        .post('/api/brain/capture')
        .send({ text: 'https://example.com', note: 'Share this with the team' });

      expect(brainService.captureThought).toHaveBeenCalledWith(
        'https://example.com', undefined, undefined,
        { creative: undefined, note: 'Share this with the team' }
      );
    });
  });

  describe('GET /api/brain/inbox', () => {
    it('should return inbox entries with counts', async () => {
      const mockEntries = [
        { id: 'inbox-001', status: 'filed' },
        { id: 'inbox-002', status: 'needs_review' }
      ];
      const mockCounts = { total: 2, filed: 1, needs_review: 1 };
      brainStorage.getInboxLog.mockResolvedValue(mockEntries);
      brainStorage.getInboxLogCounts.mockResolvedValue(mockCounts);

      const response = await request(app).get('/api/brain/inbox');

      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(2);
      expect(response.body.counts.total).toBe(2);
    });

    it('should pass filters to service', async () => {
      brainStorage.getInboxLog.mockResolvedValue([]);
      brainStorage.getInboxLogCounts.mockResolvedValue({});

      await request(app).get('/api/brain/inbox?status=needs_review&limit=50');

      expect(brainStorage.getInboxLog).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'needs_review', limit: 50 })
      );
    });
  });

  describe('GET /api/brain/inbox/:id', () => {
    it('should return inbox entry by ID', async () => {
      brainStorage.getInboxLogById.mockResolvedValue({ id: 'inbox-001', capturedText: 'Test' });

      const response = await request(app).get('/api/brain/inbox/inbox-001');

      expect(response.status).toBe(200);
      expect(brainStorage.getInboxLogById.mock.calls[0][0]).toBe('inbox-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getInboxLogById.mockResolvedValue(null);

      const response = await request(app).get('/api/brain/inbox/inbox-999');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/brain/review/resolve', () => {
    it('should resolve a needs_review item', async () => {
      const testUuid = '550e8400-e29b-41d4-a716-446655440000';
      brainService.resolveReview.mockResolvedValue({
        inboxLog: { id: testUuid, status: 'filed' },
        filedRecord: { id: 'project-001' }
      });

      const response = await request(app)
        .post('/api/brain/review/resolve')
        .send({
          inboxLogId: testUuid,
          destination: 'projects',
          editedExtracted: { name: 'Test Project' }
        });

      expect(response.status).toBe(200);
      expect(brainService.resolveReview.mock.calls[0][0]).toBe(testUuid);
    });

    it('should return 400 if required fields are missing', async () => {
      const response = await request(app)
        .post('/api/brain/review/resolve')
        .send({ inboxLogId: '550e8400-e29b-41d4-a716-446655440000' });

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/brain/fix', () => {
    it('should fix a filed classification', async () => {
      const testUuid = '550e8400-e29b-41d4-a716-446655440001';
      brainService.fixClassification.mockResolvedValue({
        inboxLog: { id: testUuid, status: 'corrected' },
        newRecord: { id: 'people-001' }
      });

      const response = await request(app)
        .post('/api/brain/fix')
        .send({
          inboxLogId: testUuid,
          newDestination: 'people',
          updatedFields: { name: 'John Doe' },
          note: 'Wrong category'
        });

      expect(response.status).toBe(200);
      expect(brainService.fixClassification.mock.calls[0][0]).toBe(testUuid);
    });

    it('should return 400 if required fields are missing', async () => {
      const response = await request(app)
        .post('/api/brain/fix')
        .send({ inboxLogId: '550e8400-e29b-41d4-a716-446655440001' });

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/brain/inbox/:id/retry', () => {
    it('should retry classification', async () => {
      brainService.retryClassification.mockResolvedValue({
        inboxLog: { id: 'inbox-001', status: 'filed' }
      });

      const response = await request(app)
        .post('/api/brain/inbox/inbox-001/retry')
        .send({});

      expect(response.status).toBe(200);
      expect(brainService.retryClassification).toHaveBeenCalledWith('inbox-001', undefined, undefined);
    });
  });

  // ===========================================================================
  // PEOPLE CRUD
  // ===========================================================================

  describe('GET /api/brain/people', () => {
    it('should return all people as a raw array when no pagination params are passed', async () => {
      brainStorage.getPeople.mockResolvedValue([
        { id: 'people-001', name: 'John' },
        { id: 'people-002', name: 'Jane' }
      ]);

      const response = await request(app).get('/api/brain/people');

      expect(response.status).toBe(200);
      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body).toHaveLength(2);
    });

    it('should return a bounded envelope when limit/offset are passed', async () => {
      brainStorage.getPeople.mockResolvedValue([
        { id: 'people-001', name: 'John' },
        { id: 'people-002', name: 'Jane' },
        { id: 'people-003', name: 'Jim' }
      ]);

      const response = await request(app).get('/api/brain/people?limit=1&offset=1');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        people: [{ id: 'people-002', name: 'Jane' }],
        total: 3,
        limit: 1,
        offset: 1
      });
    });

    it('should treat limit=0 as a pagination request and clamp to the default limit', async () => {
      brainStorage.getPeople.mockResolvedValue([
        { id: 'people-001', name: 'John' },
        { id: 'people-002', name: 'Jane' }
      ]);

      const response = await request(app).get('/api/brain/people?limit=0');

      expect(response.status).toBe(200);
      // limit=0 is invalid → falls back to the default (50), so all rows return
      // inside the envelope (not the raw array, since pagination was requested).
      expect(response.body.people).toHaveLength(2);
      expect(response.body.total).toBe(2);
      expect(response.body.limit).toBe(50);
    });

    it('does not forward status filter to getPeople', async () => {
      brainStorage.getPeople.mockResolvedValue([]);

      const response = await request(app).get('/api/brain/people?status=active');

      expect(response.status).toBe(200);
      expect(brainStorage.getPeople).toHaveBeenCalledWith();
    });
  });

  describe('GET /api/brain/people/:id', () => {
    it('should return person by ID', async () => {
      brainStorage.getPersonById.mockResolvedValue({ id: 'people-001', name: 'John' });

      const response = await request(app).get('/api/brain/people/people-001');

      expect(response.status).toBe(200);
      expect(brainStorage.getPersonById.mock.calls[0][0]).toBe('people-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getPersonById.mockResolvedValue(null);

      const response = await request(app).get('/api/brain/people/people-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Person not found', code: 'NOT_FOUND' });
    });
  });

  describe('POST /api/brain/people', () => {
    it('should create a person', async () => {
      brainStorage.createPerson.mockResolvedValue({
        id: 'people-001',
        name: 'John Doe',
        context: 'Work colleague'
      });

      const response = await request(app)
        .post('/api/brain/people')
        .send({ name: 'John Doe', context: 'Work colleague' });

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('people-001');
    });

    it('should return 400 if name is missing', async () => {
      const response = await request(app)
        .post('/api/brain/people')
        .send({ context: 'Test' });

      expect(response.status).toBe(400);
    });
  });

  describe('PUT /api/brain/people/:id', () => {
    it('should update a person', async () => {
      brainStorage.updatePerson.mockResolvedValue({ id: 'people-001', name: 'John Updated' });

      const response = await request(app)
        .put('/api/brain/people/people-001')
        .send({ name: 'John Updated' });

      expect(response.status).toBe(200);
      expect(brainStorage.updatePerson).toHaveBeenCalledWith('people-001', { name: 'John Updated' });
    });

    it('accepts a filed person with a null last-touched value', async () => {
      brainStorage.updatePerson.mockResolvedValue({ id: 'people-001', name: 'John', lastTouched: null });
      const response = await request(app).put('/api/brain/people/people-001')
        .send({ name: 'John', lastTouched: null });
      expect(response.status).toBe(200);
      expect(brainStorage.updatePerson.mock.calls[0][1].lastTouched).toBeNull();
    });

    it('should return 404 if not found', async () => {
      brainStorage.updatePerson.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/brain/people/people-999')
        .send({ name: 'Test' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Person not found', code: 'NOT_FOUND' });
    });
  });

  describe('DELETE /api/brain/people/:id', () => {
    it('should delete a person', async () => {
      brainStorage.deletePerson.mockResolvedValue(true);

      const response = await request(app).delete('/api/brain/people/people-001');

      expect(response.status).toBe(204);
      expect(brainStorage.deletePerson.mock.calls[0][0]).toBe('people-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.deletePerson.mockResolvedValue(false);

      const response = await request(app).delete('/api/brain/people/people-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Person not found', code: 'NOT_FOUND' });
    });
  });

  // ===========================================================================
  // PROJECTS CRUD
  // ===========================================================================

  describe('GET /api/brain/projects', () => {
    it('should return all projects', async () => {
      brainStorage.getProjects.mockResolvedValue([
        { id: 'proj-001', name: 'Project A' }
      ]);

      const response = await request(app).get('/api/brain/projects');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(brainStorage.getProjects).toHaveBeenCalledWith(undefined);
    });

    it('should forward status filter to getProjects', async () => {
      brainStorage.getProjects.mockResolvedValue([
        { id: 'proj-001', name: 'Project A', status: 'active' }
      ]);

      const response = await request(app).get('/api/brain/projects?status=active');

      expect(response.status).toBe(200);
      expect(brainStorage.getProjects).toHaveBeenCalledWith({ status: 'active' });
    });
  });

  describe('GET /api/brain/projects/:id', () => {
    it('should return project by ID', async () => {
      brainStorage.getProjectById.mockResolvedValue({ id: 'proj-001', name: 'Project A' });

      const response = await request(app).get('/api/brain/projects/proj-001');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe('proj-001');
      expect(brainStorage.getProjectById).toHaveBeenCalledWith('proj-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getProjectById.mockResolvedValue(null);

      const response = await request(app).get('/api/brain/projects/proj-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Project not found', code: 'NOT_FOUND' });
    });
  });

  describe('POST /api/brain/projects', () => {
    it('should create a project', async () => {
      brainStorage.createProject.mockResolvedValue({
        id: 'proj-001',
        name: 'New Project',
        status: 'active'
      });

      const response = await request(app)
        .post('/api/brain/projects')
        .send({ name: 'New Project', status: 'active', nextAction: 'Define scope' });

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('proj-001');
    });

    it('should return 400 if name is missing', async () => {
      const response = await request(app)
        .post('/api/brain/projects')
        .send({ status: 'active' });

      expect(response.status).toBe(400);
    });
  });

  describe('PUT /api/brain/projects/:id', () => {
    it('should partially update a project without injecting default status', async () => {
      brainStorage.updateProject.mockResolvedValue({ id: 'proj-001', name: 'Renamed Project', status: 'waiting' });

      const response = await request(app)
        .put('/api/brain/projects/proj-001')
        .send({ name: 'Renamed Project' });

      expect(response.status).toBe(200);
      expect(brainStorage.updateProject).toHaveBeenCalledWith('proj-001', { name: 'Renamed Project' });
    });

    it('should return 400 for invalid status', async () => {
      const response = await request(app)
        .put('/api/brain/projects/proj-001')
        .send({ status: 'invalid-status' });

      expect(response.status).toBe(400);
    });

    it('should return 404 if not found', async () => {
      brainStorage.updateProject.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/brain/projects/proj-999')
        .send({ name: 'Renamed Project' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Project not found', code: 'NOT_FOUND' });
    });
  });

  describe('DELETE /api/brain/projects/:id', () => {
    it('should delete a project', async () => {
      brainStorage.deleteProject.mockResolvedValue(true);

      const response = await request(app).delete('/api/brain/projects/proj-001');

      expect(response.status).toBe(204);
      expect(brainStorage.deleteProject).toHaveBeenCalledWith('proj-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.deleteProject.mockResolvedValue(false);

      const response = await request(app).delete('/api/brain/projects/proj-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Project not found', code: 'NOT_FOUND' });
    });
  });

  // ===========================================================================
  // IDEAS CRUD
  // ===========================================================================

  describe('GET /api/brain/ideas', () => {
    it('should return all ideas', async () => {
      brainStorage.getIdeas.mockResolvedValue([
        { id: 'idea-001', title: 'Great Idea' }
      ]);

      const response = await request(app).get('/api/brain/ideas');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(brainStorage.getIdeas).toHaveBeenCalledWith(undefined);
    });

    it('should forward status filter to getIdeas', async () => {
      brainStorage.getIdeas.mockResolvedValue([
        { id: 'idea-001', title: 'Great Idea', status: 'archived' }
      ]);

      const response = await request(app).get('/api/brain/ideas?status=archived');

      expect(response.status).toBe(200);
      expect(brainStorage.getIdeas).toHaveBeenCalledWith({ status: 'archived' });
    });
  });

  describe('GET /api/brain/ideas/:id', () => {
    it('should return idea by ID', async () => {
      brainStorage.getIdeaById.mockResolvedValue({ id: 'idea-001', title: 'Great Idea' });

      const response = await request(app).get('/api/brain/ideas/idea-001');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe('idea-001');
      expect(brainStorage.getIdeaById).toHaveBeenCalledWith('idea-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getIdeaById.mockResolvedValue(null);

      const response = await request(app).get('/api/brain/ideas/idea-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Idea not found', code: 'NOT_FOUND' });
    });
  });

  describe('POST /api/brain/ideas', () => {
    it('should create an idea', async () => {
      brainStorage.createIdea.mockResolvedValue({
        id: 'idea-001',
        title: 'New Idea',
        oneLiner: 'A brief description'
      });

      const response = await request(app)
        .post('/api/brain/ideas')
        .send({ title: 'New Idea', oneLiner: 'A brief description' });

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('idea-001');
    });

    it('should return 400 if title is missing', async () => {
      const response = await request(app)
        .post('/api/brain/ideas')
        .send({ oneLiner: 'Test' });

      expect(response.status).toBe(400);
    });
  });

  describe('PUT /api/brain/ideas/:id', () => {
    it('should partially update an idea without injecting default status', async () => {
      brainStorage.updateIdea.mockResolvedValue({ id: 'idea-001', title: 'Updated Idea', status: 'archived' });

      const response = await request(app)
        .put('/api/brain/ideas/idea-001')
        .send({ title: 'Updated Idea' });

      expect(response.status).toBe(200);
      expect(brainStorage.updateIdea).toHaveBeenCalledWith('idea-001', { title: 'Updated Idea' });
    });

    it('should return 400 for invalid status', async () => {
      const response = await request(app)
        .put('/api/brain/ideas/idea-001')
        .send({ status: 'invalid-status' });

      expect(response.status).toBe(400);
    });

    it('should return 404 if not found', async () => {
      brainStorage.updateIdea.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/brain/ideas/idea-999')
        .send({ title: 'Updated Idea' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Idea not found', code: 'NOT_FOUND' });
    });
  });

  describe('DELETE /api/brain/ideas/:id', () => {
    it('should delete an idea', async () => {
      brainStorage.deleteIdea.mockResolvedValue(true);

      const response = await request(app).delete('/api/brain/ideas/idea-001');

      expect(response.status).toBe(204);
      expect(brainStorage.deleteIdea).toHaveBeenCalledWith('idea-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.deleteIdea.mockResolvedValue(false);

      const response = await request(app).delete('/api/brain/ideas/idea-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Idea not found', code: 'NOT_FOUND' });
    });
  });

  // ===========================================================================
  // ADMIN CRUD
  // ===========================================================================

  describe('GET /api/brain/admin', () => {
    it('should return all admin items', async () => {
      brainStorage.getAdminItems.mockResolvedValue([
        { id: 'admin-001', title: 'Renew license' }
      ]);

      const response = await request(app).get('/api/brain/admin');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(brainStorage.getAdminItems).toHaveBeenCalledWith(undefined);
    });

    it('should forward status filter to getAdminItems', async () => {
      brainStorage.getAdminItems.mockResolvedValue([
        { id: 'admin-001', title: 'Renew license', status: 'open' }
      ]);

      const response = await request(app).get('/api/brain/admin?status=open');

      expect(response.status).toBe(200);
      expect(brainStorage.getAdminItems).toHaveBeenCalledWith({ status: 'open' });
    });
  });

  describe('GET /api/brain/admin/:id', () => {
    it('should return admin item by ID', async () => {
      brainStorage.getAdminById.mockResolvedValue({ id: 'admin-001', title: 'Renew license' });

      const response = await request(app).get('/api/brain/admin/admin-001');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe('admin-001');
      expect(brainStorage.getAdminById).toHaveBeenCalledWith('admin-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getAdminById.mockResolvedValue(null);

      const response = await request(app).get('/api/brain/admin/admin-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Admin item not found', code: 'NOT_FOUND' });
    });
  });

  describe('POST /api/brain/admin', () => {
    it('should create an admin item', async () => {
      brainStorage.createAdminItem.mockResolvedValue({
        id: 'admin-001',
        title: 'Renew license',
        status: 'open'
      });

      const response = await request(app)
        .post('/api/brain/admin')
        .send({ title: 'Renew license', status: 'open' });

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('admin-001');
    });

    it('should return 400 if title is missing', async () => {
      const response = await request(app)
        .post('/api/brain/admin')
        .send({ status: 'open' });

      expect(response.status).toBe(400);
    });

    it('accepts a cleared due date', async () => {
      brainStorage.createAdminItem.mockResolvedValue({ id: 'admin-001', title: 'Task', dueDate: null });
      const response = await request(app).post('/api/brain/admin').send({ title: 'Task', dueDate: null });
      expect(response.status).toBe(201);
      expect(brainStorage.createAdminItem.mock.calls[0][0].dueDate).toBeNull();
    });
  });

  describe('PUT /api/brain/admin/:id', () => {
    it('should partially update an admin item without injecting default status', async () => {
      brainStorage.updateAdminItem.mockResolvedValue({ id: 'admin-001', title: 'Updated task', status: 'done' });

      const response = await request(app)
        .put('/api/brain/admin/admin-001')
        .send({ title: 'Updated task' });

      expect(response.status).toBe(200);
      expect(brainStorage.updateAdminItem).toHaveBeenCalledWith('admin-001', { title: 'Updated task' });
    });

    it('accepts and stores filed null fields and clears due date', async () => {
      brainStorage.updateAdminItem.mockResolvedValue({ id: 'admin-001', title: 'Task', dueDate: null, nextAction: null });
      const response = await request(app).put('/api/brain/admin/admin-001')
        .send({ title: 'Task', dueDate: null, nextAction: null });
      expect(response.status).toBe(200);
      expect(brainStorage.updateAdminItem.mock.calls[0][1]).toMatchObject({ dueDate: null, nextAction: null });
    });

    it('still rejects an invalid due date', async () => {
      const response = await request(app).put('/api/brain/admin/admin-001')
        .send({ dueDate: 'not-a-date' });
      expect(response.status).toBe(400);
    });

    it('should return 404 if not found', async () => {
      brainStorage.updateAdminItem.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/brain/admin/admin-999')
        .send({ title: 'Updated task' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Admin item not found', code: 'NOT_FOUND' });
    });
  });

  describe('DELETE /api/brain/admin/:id', () => {
    it('should delete an admin item', async () => {
      brainStorage.deleteAdminItem.mockResolvedValue(true);

      const response = await request(app).delete('/api/brain/admin/admin-001');

      expect(response.status).toBe(204);
      expect(brainStorage.deleteAdminItem).toHaveBeenCalledWith('admin-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.deleteAdminItem.mockResolvedValue(false);

      const response = await request(app).delete('/api/brain/admin/admin-999');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Admin item not found', code: 'NOT_FOUND' });
    });
  });

  // ===========================================================================
  // MEMORIES CRUD
  // ===========================================================================

  describe('GET /api/brain/memories', () => {
    it('should answer a first page of 50, under 400 KB, without parameters', async () => {
      brainStorage.getMemoryEntries.mockResolvedValue(Array.from({ length: 1200 }, (_, i) => (
        { id: `mem-${i}`, title: `Example memory ${i}`, content: 'm'.repeat(5_600) }
      )));

      const response = await request(app).get('/api/brain/memories');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ total: 1200, limit: 50, offset: 0 });
      expect(response.body.memories).toHaveLength(50);
      expect(Buffer.byteLength(response.text)).toBeLessThan(400_000);
    });

    it('should return a bounded envelope when limit/offset are passed', async () => {
      brainStorage.getMemoryEntries.mockResolvedValue([
        { id: 'mem-001', title: 'Morning jog' },
        { id: 'mem-002', title: 'Dinner with family' },
        { id: 'mem-003', title: 'Late-night idea' }
      ]);

      const response = await request(app).get('/api/brain/memories?limit=2');

      expect(response.status).toBe(200);
      expect(response.body.memories).toHaveLength(2);
      expect(response.body).toMatchObject({ total: 3, limit: 2, offset: 0 });
    });
  });

  describe('GET /api/brain/memories/:id', () => {
    it('should return memory by ID', async () => {
      brainStorage.getMemoryEntryById.mockResolvedValue({
        id: 'mem-001',
        title: 'Morning jog',
        content: 'Ran 5k in the park',
        mood: 'energized',
        tags: ['fitness']
      });

      const response = await request(app).get('/api/brain/memories/mem-001');

      expect(response.status).toBe(200);
      expect(brainStorage.getMemoryEntryById.mock.calls[0][0]).toBe('mem-001');
    });

    it('should return 404 if not found', async () => {
      brainStorage.getMemoryEntryById.mockResolvedValue(null);
      brainStorage.getMemoryEntries.mockResolvedValue([]);

      const response = await request(app).get('/api/brain/memories/mem-999');

      expect(response.status).toBe(404);
    });
    it('answers an id that a merge replaced with the entry that holds it now', async () => {
      brainStorage.getMemoryEntryById.mockResolvedValue(null);
      brainStorage.getMemoryEntries.mockResolvedValue([{ id: 'kept', conversationMerge: { ids: ['old'] } }]);

      const response = await request(app).get('/api/brain/memories/old');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe('kept');
    });

  });

  describe('POST /api/brain/memories', () => {
    it('should create a memory', async () => {
      brainStorage.createMemoryEntry.mockResolvedValue({
        id: 'mem-001',
        title: 'Morning jog',
        content: 'Ran 5k in the park',
        mood: 'energized',
        tags: ['fitness']
      });

      const response = await request(app)
        .post('/api/brain/memories')
        .send({ title: 'Morning jog', content: 'Ran 5k in the park', mood: 'energized', tags: ['fitness'] });

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('mem-001');
    });

    it('should return 400 if title is missing', async () => {
      const response = await request(app)
        .post('/api/brain/memories')
        .send({ content: 'No title provided' });

      expect(response.status).toBe(400);
    });
  });

  describe('PUT /api/brain/memories/:id', () => {
    it('should update a memory', async () => {
      brainStorage.updateMemoryEntry.mockResolvedValue({
        id: 'mem-001',
        title: 'Morning jog updated',
        content: 'Ran 10k today'
      });

      const response = await request(app)
        .put('/api/brain/memories/mem-001')
        .send({ title: 'Morning jog updated' });

      expect(response.status).toBe(200);
      expect(brainStorage.updateMemoryEntry).toHaveBeenCalledWith('mem-001', { title: 'Morning jog updated' });
    });

    it('accepts filed memory null mood', async () => {
      brainStorage.updateMemoryEntry.mockResolvedValue({ id: 'mem-001', title: 'Memory', mood: null });
      const response = await request(app).put('/api/brain/memories/mem-001')
        .send({ title: 'Memory', mood: null });
      expect(response.status).toBe(200);
      expect(brainStorage.updateMemoryEntry.mock.calls[0][1].mood).toBeNull();
    });

    it('should return 404 if not found', async () => {
      brainStorage.updateMemoryEntry.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/brain/memories/mem-999')
        .send({ title: 'Test' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: 'Memory not found', code: 'NOT_FOUND' });
    });
  });

  describe('DELETE /api/brain/memories/:id', () => {
    it('should delete a memory', async () => {
      brainService.deleteMemoryEntry.mockResolvedValue(true);

      const response = await request(app).delete('/api/brain/memories/mem-001');

      expect(response.status).toBe(204);
      expect(brainService.deleteMemoryEntry.mock.calls[0][0]).toBe('mem-001');
    });

    it('should return 404 if not found', async () => {
      brainService.deleteMemoryEntry.mockResolvedValue(false);

      const response = await request(app).delete('/api/brain/memories/mem-999');

      expect(response.status).toBe(404);
    });
  });

  // ===========================================================================
  // SETTINGS & SUMMARY
  // ===========================================================================

  describe('GET /api/brain/settings', () => {
    it('should return brain settings', async () => {
      brainStorage.loadMeta.mockResolvedValue({
        confidenceThreshold: 0.6,
        defaultProvider: 'lmstudio'
      });

      const response = await request(app).get('/api/brain/settings');

      expect(response.status).toBe(200);
      expect(response.body.confidenceThreshold).toBe(0.6);
    });
  });

  describe('PUT /api/brain/settings', () => {
    it('should update brain settings', async () => {
      brainStorage.updateMeta.mockResolvedValue({
        confidenceThreshold: 0.8
      });

      const response = await request(app)
        .put('/api/brain/settings')
        .send({ confidenceThreshold: 0.8 });

      expect(response.status).toBe(200);
      expect(brainStorage.updateMeta).toHaveBeenCalledWith(
        expect.objectContaining({ confidenceThreshold: 0.8 })
      );
    });
  });

  describe('GET /api/brain/summary', () => {
    it('should return brain summary', async () => {
      brainStorage.getSummary.mockResolvedValue({
        peopleCount: 5,
        projectsCount: 3,
        ideasCount: 10,
        adminCount: 2,
        needsReviewCount: 1
      });

      const response = await request(app).get('/api/brain/summary');

      expect(response.status).toBe(200);
      expect(response.body.peopleCount).toBe(5);
    });
  });

  // ===========================================================================
  // CAPTURE FLOW - ALWAYS CREATES INBOX LOG
  // ===========================================================================

  describe('Capture Flow - Always Creates Inbox Log', () => {
    it('should create inbox log even when AI classification fails', async () => {
      // Simulate AI failure that still creates inbox log in needs_review state
      brainService.captureThought.mockResolvedValue({
        inboxLog: {
          id: 'inbox-001',
          capturedText: 'Test thought',
          status: 'needs_review',
          classification: {
            destination: 'unknown',
            confidence: 0
          }
        },
        message: 'Thought captured but AI unavailable. Queued for manual review.'
      });

      const response = await request(app)
        .post('/api/brain/capture')
        .send({ text: 'Test thought' });

      expect(response.status).toBe(200);
      expect(response.body.inboxLog.id).toBeDefined();
      expect(response.body.inboxLog.status).toBe('needs_review');
    });
  });

  // ===========================================================================
  // CONFIDENCE THRESHOLD GATING
  // ===========================================================================

  describe('Confidence Threshold Gating', () => {
    it('should file directly when confidence is above threshold', async () => {
      brainService.captureThought.mockResolvedValue({
        inboxLog: {
          id: 'inbox-001',
          status: 'filed',
          classification: { confidence: 0.9, destination: 'ideas' }
        },
        filedRecord: { id: 'idea-001' }
      });

      const response = await request(app)
        .post('/api/brain/capture')
        .send({ text: 'High confidence thought' });

      expect(response.status).toBe(200);
      expect(response.body.inboxLog.status).toBe('filed');
    });

    it('should send to needs_review when confidence is below threshold', async () => {
      brainService.captureThought.mockResolvedValue({
        inboxLog: {
          id: 'inbox-002',
          status: 'needs_review',
          classification: { confidence: 0.4, destination: 'ideas' }
        },
        message: 'Thought captured but needs review. Confidence: 40%'
      });

      const response = await request(app)
        .post('/api/brain/capture')
        .send({ text: 'Low confidence thought' });

      expect(response.status).toBe(200);
      expect(response.body.inboxLog.status).toBe('needs_review');
    });
  });

  // ===========================================================================
  // FIX/MOVE BEHAVIOR
  // ===========================================================================

  describe('Fix/Move Behavior Updates Records', () => {
    it('should update inbox log status to corrected after fix', async () => {
      const testUuid = '550e8400-e29b-41d4-a716-446655440002';
      brainService.fixClassification.mockResolvedValue({
        inboxLog: {
          id: testUuid,
          status: 'corrected',
          correction: {
            previousDestination: 'ideas',
            newDestination: 'projects',
            note: 'Actually a project'
          }
        },
        newRecord: { id: 'proj-001' }
      });

      const response = await request(app)
        .post('/api/brain/fix')
        .send({
          inboxLogId: testUuid,
          newDestination: 'projects',
          updatedFields: { name: 'Test Project' },
          note: 'Actually a project'
        });

      expect(response.status).toBe(200);
      expect(response.body.inboxLog.status).toBe('corrected');
      expect(response.body.inboxLog.correction.previousDestination).toBe('ideas');
      expect(response.body.inboxLog.correction.newDestination).toBe('projects');
    });
  });

  // ===========================================================================
  // GRAPH
  // ===========================================================================

  describe('GET /api/brain/graph', () => {
    it('returns the bounded overview when no focus is given', async () => {
      const mockGraph = { nodes: [{ id: '1', label: 'Test' }], edges: [], hasEmbeddings: false, mode: 'overview' };
      getBrainGraphOverview.mockResolvedValue(mockGraph);

      const response = await request(app).get('/api/brain/graph');
      expect(response.status).toBe(200);
      expect(response.body.nodes).toHaveLength(1);
      expect(response.body.hasEmbeddings).toBe(false);
      expect(getBrainGraphOverview).toHaveBeenCalled();
      expect(getBrainGraphNeighborhood).not.toHaveBeenCalled();
    });

    it('returns a node neighborhood when a focus is given', async () => {
      getBrainGraphNeighborhood.mockResolvedValue({ nodes: [{ id: 'f' }], edges: [], hasEmbeddings: true, mode: 'neighborhood', focusId: 'f' });

      const response = await request(app).get('/api/brain/graph?focus=f&limit=20');
      expect(response.status).toBe(200);
      expect(response.body.mode).toBe('neighborhood');
      expect(getBrainGraphNeighborhood).toHaveBeenCalledWith({ focusId: 'f', limit: 20 });
    });

    it('should return 500 when service throws', async () => {
      getBrainGraphOverview.mockRejectedValue(new Error('Graph build failed'));

      const response = await request(app).get('/api/brain/graph');
      expect(response.status).toBe(500);
    });
  });

  describe('GET /api/brain/graph/search-index', () => {
    it('returns the lightweight node index', async () => {
      getBrainGraphSearchIndex.mockResolvedValue({ nodes: [{ id: '1', label: 'A', brainType: 'memories' }] });
      const response = await request(app).get('/api/brain/graph/search-index');
      expect(response.status).toBe(200);
      expect(response.body.nodes).toHaveLength(1);
    });
  });

  describe('GET /api/brain/embeddings/status', () => {
    it('returns embedding coverage', async () => {
      getEmbeddingCoverage.mockResolvedValue({ total: 10, missing: 3 });
      const response = await request(app).get('/api/brain/embeddings/status');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ total: 10, missing: 3 });
    });
  });

  // ===========================================================================
  // BRIDGE SYNC (renamed from /sync)
  // ===========================================================================

  describe('POST /api/brain/bridge-sync', () => {
    it('should return sync stats', async () => {
      const mockStats = { synced: 5, skipped: 2, errors: 0 };
      syncAllBrainData.mockResolvedValue(mockStats);

      const response = await request(app).post('/api/brain/bridge-sync');
      expect(response.status).toBe(200);
      expect(response.body.synced).toBe(5);
      expect(response.body.skipped).toBe(2);
      expect(response.body.errors).toBe(0);
      // No body → refresh + onlyMissing default false (issue #1080).
      expect(syncAllBrainData).toHaveBeenCalledWith({ refresh: false, onlyMissing: false });
    });

    it('passes refresh:true through for the recovery re-embed path (issue #1080)', async () => {
      syncAllBrainData.mockResolvedValue({ synced: 3, skipped: 0, errors: 0, archived: 1 });

      const response = await request(app).post('/api/brain/bridge-sync').send({ refresh: true });
      expect(response.status).toBe(200);
      expect(response.body.archived).toBe(1);
      expect(syncAllBrainData).toHaveBeenCalledWith({ refresh: true, onlyMissing: false });
    });

    it('passes onlyMissing:true through for the targeted backfill path', async () => {
      syncAllBrainData.mockResolvedValue({ synced: 2, skipped: 8, errors: 0, archived: 0 });

      const response = await request(app).post('/api/brain/bridge-sync').send({ onlyMissing: true });
      expect(response.status).toBe(200);
      expect(response.body.synced).toBe(2);
      expect(syncAllBrainData).toHaveBeenCalledWith({ refresh: false, onlyMissing: true });
    });

    it('should return 500 when sync fails', async () => {
      syncAllBrainData.mockRejectedValue(new Error('Sync failed'));

      const response = await request(app).post('/api/brain/bridge-sync');
      expect(response.status).toBe(500);
    });
  });

  // ===========================================================================
  // FEDERATION SYNC (peer-to-peer)
  // ===========================================================================

  describe('GET /api/brain/sync', () => {
    it('should return changes since a given seq', async () => {
      const mockResult = {
        changes: [{ seq: 2, op: 'create', type: 'people', id: 'p1', record: { name: 'A' }, ts: '2026-01-01T00:00:00.000Z' }],
        maxSeq: 2,
        hasMore: false
      };
      getChangesSince.mockResolvedValue(mockResult);

      const response = await request(app).get('/api/brain/sync?since=1');

      expect(response.status).toBe(200);
      expect(response.body.changes).toHaveLength(1);
      expect(response.body.maxSeq).toBe(2);
      expect(response.body.hasMore).toBe(false);
      expect(getChangesSince).toHaveBeenCalledWith(1, 100);
    });

    it('should default since to 0', async () => {
      getChangesSince.mockResolvedValue({ changes: [], maxSeq: 0, hasMore: false });

      const response = await request(app).get('/api/brain/sync');

      expect(response.status).toBe(200);
      expect(getChangesSince).toHaveBeenCalledWith(0, 100);
    });

    it('should pass custom limit', async () => {
      getChangesSince.mockResolvedValue({ changes: [], maxSeq: 0, hasMore: false });

      await request(app).get('/api/brain/sync?since=0&limit=50');

      expect(getChangesSince).toHaveBeenCalledWith(0, 50);
    });
  });

  describe('GET /api/brain/reconcile/checksum (#1077)', () => {
    it('returns the whole-brain reconcile checksum', async () => {
      getBrainChecksum.mockResolvedValue('abc123');
      const response = await request(app).get('/api/brain/reconcile/checksum');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ checksum: 'abc123' });
    });
  });

  describe('GET /api/brain/reconcile/snapshot (#1077)', () => {
    it('returns the raw record map + checksum', async () => {
      const snap = { records: { links: { x: { id: 'x', updatedAt: '2026-01-01T00:00:00.000Z' } } }, checksum: 'abc123' };
      getBrainSnapshot.mockResolvedValue(snap);
      const response = await request(app).get('/api/brain/reconcile/snapshot');
      expect(response.status).toBe(200);
      expect(response.body).toEqual(snap);
    });
  });

  // ===========================================================================
  // DAILY LOG
  // ===========================================================================

  describe('GET /api/brain/daily-log', () => {
    it('lists entries', async () => {
      journal.listJournals.mockResolvedValue({
        records: [{ id: 'j1', date: '2026-04-17', content: 'hi', segments: [] }],
        total: 1,
      });
      const res = await request(app).get('/api/brain/daily-log');
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.records[0].date).toBe('2026-04-17');
    });
  });

  describe('GET /api/brain/daily-log/:date', () => {
    it('resolves "today" to current local date', async () => {
      journal.getJournal.mockResolvedValue({ id: 'j1', date: '2026-04-17', content: 'x', segments: [] });
      const res = await request(app).get('/api/brain/daily-log/today');
      expect(res.status).toBe(200);
      expect(res.body.date).toBe('2026-04-17');
      expect(journal.getJournal).toHaveBeenCalledWith('2026-04-17');
    });

    it('returns null entry for unknown date', async () => {
      journal.getJournal.mockResolvedValue(null);
      const res = await request(app).get('/api/brain/daily-log/2020-01-01');
      expect(res.status).toBe(200);
      expect(res.body.entry).toBeNull();
    });
  });

  describe('POST /api/brain/daily-log/:date/append', () => {
    it('appends text', async () => {
      journal.appendJournal.mockResolvedValue({
        id: 'j1', date: '2026-04-17', content: 'hello', segments: [{ text: 'hello' }]
      });
      const res = await request(app)
        .post('/api/brain/daily-log/today/append')
        .send({ text: 'hello', source: 'voice' });
      expect(res.status).toBe(200);
      expect(journal.appendJournal).toHaveBeenCalledWith('2026-04-17', 'hello', { source: 'voice' });
    });

    it('rejects empty text', async () => {
      const res = await request(app)
        .post('/api/brain/daily-log/today/append')
        .send({});
      expect(res.status).toBe(400);
    });
  });

  describe('PUT /api/brain/daily-log/:date', () => {
    it('replaces content', async () => {
      journal.setJournalContent.mockResolvedValue({ id: 'j1', date: '2026-04-17', content: 'replaced', segments: [] });
      const res = await request(app)
        .put('/api/brain/daily-log/today')
        .send({ content: 'replaced' });
      expect(res.status).toBe(200);
      expect(res.body.entry.content).toBe('replaced');
      expect(journal.setJournalContent).toHaveBeenCalledWith('2026-04-17', 'replaced', {
        ifMatchUpdatedAt: null,
      });
    });

    it('forwards ifMatchUpdatedAt to the service', async () => {
      journal.setJournalContent.mockResolvedValue({ id: 'j1', date: '2026-04-17', content: 'x', segments: [] });
      const res = await request(app)
        .put('/api/brain/daily-log/2026-04-17')
        .send({ content: 'x', ifMatchUpdatedAt: '2026-04-17T12:00:00.000Z' });
      expect(res.status).toBe(200);
      expect(journal.setJournalContent).toHaveBeenCalledWith('2026-04-17', 'x', {
        ifMatchUpdatedAt: '2026-04-17T12:00:00.000Z',
      });
    });

    it('surfaces STALE_JOURNAL as 409 with the current entry in context', async () => {
      const current = {
        id: 'j1',
        date: '2026-04-17',
        content: 'existing\n\nspoken',
        updatedAt: '2026-04-17T12:01:00.000Z',
        segments: [{ text: 'spoken', source: 'voice' }],
      };
      const err = new ServerError('Daily log was modified since you last loaded it', {
        status: 409,
        code: 'STALE_JOURNAL',
        context: { entry: current },
      });
      journal.setJournalContent.mockRejectedValue(err);
      const res = await request(app)
        .put('/api/brain/daily-log/2026-04-17')
        .send({ content: 'typed', ifMatchUpdatedAt: '2026-04-17T12:00:00.000Z' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('STALE_JOURNAL');
      expect(res.body.context.entry.content).toContain('spoken');
    });
  });

  describe('daily-log settings', () => {
    it('reads settings', async () => {
      journal.getSettings.mockResolvedValue({ obsidianVaultId: null, obsidianFolder: 'Daily Log', autoSync: true });
      const res = await request(app).get('/api/brain/daily-log/settings');
      expect(res.status).toBe(200);
      expect(res.body.obsidianFolder).toBe('Daily Log');
    });

    it('updates settings', async () => {
      journal.updateSettings.mockResolvedValue({ obsidianVaultId: 'v1', obsidianFolder: 'Diary', autoSync: true });
      const res = await request(app)
        .put('/api/brain/daily-log/settings')
        .send({ obsidianVaultId: 'v1', obsidianFolder: 'Diary' });
      expect(res.status).toBe(200);
      expect(res.body.obsidianVaultId).toBe('v1');
    });
  });

  describe('DELETE /api/brain/daily-log/:date', () => {
    it('deletes the entry for a valid date', async () => {
      journal.deleteJournal.mockResolvedValue(true);
      const res = await request(app).delete('/api/brain/daily-log/2026-04-17');
      expect(res.status).toBe(204);
      expect(journal.deleteJournal).toHaveBeenCalledWith('2026-04-17');
    });

    it('returns 404 when the entry is not found', async () => {
      journal.deleteJournal.mockResolvedValue(false);
      const res = await request(app).delete('/api/brain/daily-log/2026-04-17');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/brain/daily-log/sync-obsidian', () => {
    it('returns bulk sync stats', async () => {
      journal.resyncAllToObsidian.mockResolvedValue({ synced: 3, skipped: 1 });
      const res = await request(app).post('/api/brain/daily-log/sync-obsidian');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ synced: 3, skipped: 1 });
    });
  });

  describe('invalid date handling', () => {
    // Previously any non-'today' string fell back to journal.resolveDate()
    // which defaulted invalid input to today, so PUT /daily-log/not-a-date
    // silently overwrote today's entry. Reject malformed dates with 400.
    it('rejects malformed dates with 400 on GET', async () => {
      const res = await request(app).get('/api/brain/daily-log/not-a-date');
      expect(res.status).toBe(400);
    });

    it('rejects malformed dates with 400 on PUT', async () => {
      const res = await request(app)
        .put('/api/brain/daily-log/2026-13-40')
        .send({ content: 'x' });
      expect(res.status).toBe(400);
      expect(journal.setJournalContent).not.toHaveBeenCalled();
    });

    it('rejects malformed dates with 400 on DELETE', async () => {
      const res = await request(app).delete('/api/brain/daily-log/bogus');
      expect(res.status).toBe(400);
      expect(journal.deleteJournal).not.toHaveBeenCalled();
    });

    it('rejects impossible calendar days (2026-02-30)', async () => {
      const res = await request(app).get('/api/brain/daily-log/2026-02-30');
      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // BUCKETS
  // ===========================================================================

  describe('GET /api/brain/buckets', () => {
    it('returns buckets sorted by order', async () => {
      brainStorage.getBuckets.mockResolvedValue([
        { id: 'b2', name: 'Second', order: 1 },
        { id: 'b1', name: 'First', order: 0 }
      ]);
      const res = await request(app).get('/api/brain/buckets');
      expect(res.status).toBe(200);
      expect(res.body.buckets.map(b => b.id)).toEqual(['b1', 'b2']);
    });
  });

  describe('POST /api/brain/buckets', () => {
    it('delegates to createBucketAppended with the validated fields', async () => {
      brainLinks.createBucketAppended.mockImplementation(async (data) => ({ id: 'b3', order: 2, ...data }));
      const res = await request(app).post('/api/brain/buckets').send({ name: 'Disney' });
      expect(res.status).toBe(201);
      expect(brainLinks.createBucketAppended).toHaveBeenCalledWith({ name: 'Disney', color: undefined, icon: undefined });
      expect(res.body.name).toBe('Disney');
    });

    it('rejects an empty name with 400', async () => {
      const res = await request(app).post('/api/brain/buckets').send({ name: '' });
      expect(res.status).toBe(400);
      expect(brainLinks.createBucketAppended).not.toHaveBeenCalled();
    });

    it('rejects an invalid color with 400', async () => {
      const res = await request(app).post('/api/brain/buckets').send({ name: 'X', color: 'neon' });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/brain/buckets/reorder', () => {
    it('persists order for all ids in one batch', async () => {
      const id3 = '33333333-3333-4333-8333-333333333333';
      const id1 = '11111111-1111-4111-8111-111111111111';
      const id2 = '22222222-2222-4222-8222-222222222222';
      brainStorage.reorderBuckets.mockResolvedValue([]);
      brainStorage.getBuckets.mockResolvedValue([]);
      const res = await request(app)
        .post('/api/brain/buckets/reorder')
        .send({ ids: [id3, id1, id2] });
      expect(res.status).toBe(200);
      expect(brainStorage.reorderBuckets).toHaveBeenCalledTimes(1);
      expect(brainStorage.reorderBuckets).toHaveBeenCalledWith([
        { id: id3, order: 0 },
        { id: id1, order: 1 },
        { id: id2, order: 2 },
      ]);
      expect(brainStorage.updateBucket).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/brain/links/reorder', () => {
    const idA = '11111111-1111-4111-8111-111111111111';
    const idB = '22222222-2222-4222-8222-222222222222';
    const bucket = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    it('applies the whole batch in one atomic reorderLinks call', async () => {
      const updates = [
        { id: idB, bucketId: bucket, bucketOrder: 0 },
        { id: idA, bucketId: bucket, bucketOrder: 1 }
      ];
      brainStorage.listLinkIds.mockResolvedValue([idA, idB]);
      brainStorage.reorderLinks.mockResolvedValue(updates.map(u => ({ ...u, url: 'x' })));
      const res = await request(app).post('/api/brain/links/reorder').send({ updates });
      expect(res.status).toBe(200);
      // One atomic call (not N concurrent updateLink PUTs).
      expect(brainStorage.reorderLinks).toHaveBeenCalledTimes(1);
      expect(brainStorage.reorderLinks).toHaveBeenCalledWith(updates);
      expect(brainStorage.updateLink).not.toHaveBeenCalled();
      expect(res.body.links).toHaveLength(2);
    });

    it('rejects an empty or malformed batch', async () => {
      const res = await request(app).post('/api/brain/links/reorder').send({ updates: [] });
      expect(res.status).toBe(400);
      expect(brainStorage.reorderLinks).not.toHaveBeenCalled();
    });

    it('rejects the whole batch (no write) when any id is unknown', async () => {
      brainStorage.listLinkIds.mockResolvedValue([idA]); // idB no longer exists
      const res = await request(app).post('/api/brain/links/reorder').send({
        updates: [
          { id: idA, bucketId: bucket, bucketOrder: 0 },
          { id: idB, bucketId: bucket, bucketOrder: 1 }
        ]
      });
      expect(res.status).toBe(404);
      expect(brainStorage.reorderLinks).not.toHaveBeenCalled();
    });

    it('is matched before /links/:id so "reorder" is not treated as an id', async () => {
      brainStorage.listLinkIds.mockResolvedValue([idA]);
      brainStorage.reorderLinks.mockResolvedValue([]);
      const res = await request(app)
        .post('/api/brain/links/reorder')
        .send({ updates: [{ id: idA, bucketId: bucket, bucketOrder: 0 }] });
      expect(res.status).toBe(200);
      expect(brainStorage.reorderLinks).toHaveBeenCalledTimes(1);
    });
  });

  describe('PUT /api/brain/buckets/:id', () => {
    it('updates an existing bucket', async () => {
      brainStorage.getBucketById.mockResolvedValue({ id: 'b1', name: 'Old' });
      brainStorage.updateBucket.mockResolvedValue({ id: 'b1', name: 'New' });
      const res = await request(app).put('/api/brain/buckets/b1').send({ name: 'New' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('New');
    });

    it('returns 404 for an unknown bucket', async () => {
      brainStorage.getBucketById.mockResolvedValue(null);
      const res = await request(app).put('/api/brain/buckets/missing').send({ name: 'X' });
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /api/brain/buckets/:id', () => {
    it('delegates to deleteBucketAndUnlinkChildren and returns its result', async () => {
      brainStorage.getBucketById.mockResolvedValue({ id: 'b1', name: 'Disney' });
      brainLinks.deleteBucketAndUnlinkChildren.mockResolvedValue({ deleted: true, unassigned: 2 });

      const res = await request(app).delete('/api/brain/buckets/b1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deleted: true, unassigned: 2 });
      expect(brainLinks.deleteBucketAndUnlinkChildren).toHaveBeenCalledWith('b1');
    });

    it('returns 404 for an unknown bucket', async () => {
      brainStorage.getBucketById.mockResolvedValue(null);
      const res = await request(app).delete('/api/brain/buckets/missing');
      expect(res.status).toBe(404);
      expect(brainLinks.deleteBucketAndUnlinkChildren).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/brain/links', () => {
    it('delegates creation to the shared service with the validated options', async () => {
      brainStorage.getLinkByUrl.mockResolvedValue(null);
      brainLinks.createLinkFromUrl.mockImplementation(async (url, opts) => ({ id: 'l9', url, ...opts }));
      const res = await request(app)
        .post('/api/brain/links')
        .send({
          url: 'https://www.example.com/parks',
          note: 'Share this with the team',
          bucketId: '11111111-1111-4111-8111-111111111111'
        });
      expect(res.status).toBe(201);
      expect(brainLinks.createLinkFromUrl).toHaveBeenCalledWith(
        'https://www.example.com/parks',
        expect.objectContaining({
          note: 'Share this with the team',
          bucketId: '11111111-1111-4111-8111-111111111111'
        })
      );
    });

    it('409s on a duplicate URL without creating anything', async () => {
      brainStorage.getLinkByUrl.mockResolvedValue({ id: 'l1' });
      const res = await request(app).post('/api/brain/links').send({ url: 'https://example.com' });
      expect(res.status).toBe(409);
      expect(brainLinks.createLinkFromUrl).not.toHaveBeenCalled();
    });
  });
});
