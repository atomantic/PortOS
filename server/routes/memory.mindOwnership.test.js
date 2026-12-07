import express from '../lib/http/index.js';
import { afterAll, expect, it, vi } from 'vitest';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-mind-ownership-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('../services/memory/memoryEmbeddings.js', () => ({ getActiveEmbeddingModel: () => 'example-embed' }));
vi.mock('../services/memory/memorySync.js', () => ({}));
vi.mock('../services/memory/memoryRunUsage.js', () => ({}));
vi.mock('../services/memory/memoryClassifier.js', () => ({}));
const memory = await import('../services/memory/memoryBackend.js');
const { default: router } = await import('./memory.js');
const app = express();
app.use(express.json());
app.use('/api/memory', router);
app.use(errorMiddleware);
afterAll(cleanup);

it('retains owned and private-tagged records through public edits and deletion', async () => {
  const rows = [];
  for (const fields of [{ sourceAgentId: 'cos-persistent-mind' }, { tags: ['mind:chosen-name'] },
    { tags: ['mind:core-identity'] }, { tags: ['mind:important'] }, { tags: ['mind:continuation-note'] }]) {
    const refused = await request(app).post('/api/memory').send({ type: 'fact', content: 'Synthetic private memory', ...fields });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('MIND_MEMORY_OWNED_BY_MIND');
    const row = await memory.createMemory({ type: 'fact', content: 'Synthetic private memory', expiresAt: '2000-01-01T00:00:00.000Z', ...fields }, [1, 0]);
    rows.push(row);
    const path = `/api/memory/${row.id}`;
    for (const response of [
      await request(app).put(path).send({ content: 'External edit', tags: [] }),
      await request(app).delete(path),
      await request(app).delete(`${path}?hard=true`),
    ]) {
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('MIND_MEMORY_OWNED_BY_MIND');
    }
  }
  for (const row of rows) {
    expect(await memory.peekMemory(row.id)).toMatchObject({ status: 'active', content: row.content, version: row.version, tags: row.tags });
  }
});

it('keeps pending private records out of external approval and rejection', async () => {
  const row = await memory.createMemory({ type: 'fact', content: 'Pending example.', tags: ['mind:important'], status: 'pending_approval' });
  for (const action of ['approve', 'reject']) {
    const res = await request(app).post(`/api/memory/${row.id}/${action}`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MIND_MEMORY_OWNED_BY_MIND');
  }
  expect(await memory.peekMemory(row.id)).toMatchObject({ status: 'pending_approval', tags: row.tags });
});

it('reads a legacy file-backed ID and returns its empty history', async () => {
  const { saveMemory } = await import('../services/memory/memoryStore.js');
  const id = 'legacy-memory';
  await saveMemory({ id, content: 'Example legacy record', type: 'fact', accessCount: 0 });

  const path = `/api/memory/${id}`;
  const record = await request(app).get(path);
  expect(record.status).toBe(200);
  expect(record.body).toMatchObject({ id, content: 'Example legacy record' });
  const history = await request(app).get(`${path}/versions`);
  expect(history.status).toBe(200);
  expect(history.body).toEqual({ versions: [] });
});

it('GET /api/memory/:id preserves accessCount, lastAccessed, and review eligibility (#22021)', async () => {
  const store = await import('../services/memory/memoryStore.js');
  const { projectIndexMeta } = await import('../lib/memoryQuery.js');
  const mindId = 'cos-persistent-mind';
  const daysAgo = days => new Date(Date.now() - days * 86400000).toISOString();
  const created = await memory.createMemory({
    type: 'observation',
    content: 'Fading mind memory for inspection test.',
    importance: 0.5,
    sourceAgentId: mindId,
    relatedMemories: ['rel-1'],
  });
  const aged = {
    ...created,
    createdAt: daysAgo(200),
    lastAccessed: null,
    accessCount: 0,
    supersededBy: ['rep-1'],
  };
  await store.saveMemory(aged);
  const index = await store.loadIndex();
  index.memories = index.memories.map(m => (m.id === aged.id ? projectIndexMeta(aged) : m));
  await store.saveIndex(index);

  expect(await memory.selectMindMemoryForReview(mindId)).toMatchObject({ id: aged.id, accessCount: 0, lastAccessed: null });

  const inspected = await request(app).get(`/api/memory/${aged.id}`);
  expect(inspected.status).toBe(200);
  expect(inspected.body).toMatchObject({
    id: aged.id,
    accessCount: 0,
    lastAccessed: null,
    relatedMemories: ['rel-1'],
    supersededBy: ['rep-1'],
  });

  expect(await memory.peekMemory(aged.id)).toMatchObject({ accessCount: 0, lastAccessed: null });
  expect(await memory.selectMindMemoryForReview(mindId)).toMatchObject({ id: aged.id, accessCount: 0, lastAccessed: null });
});
