import { afterAll, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, savedRunSources, seedRuns } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('memory-purge-') }));

afterAll(cleanupTempDataRoots);

it('erases a purged memory from saved Ask conversations, pinned ones included', async () => {
  const id = 'purged-memory-id';
  const { finishMemoryPurge } = await import('./purgeEffects.js');
  const asks = await import('../askConversations.js');
  const conv = await asks.createConversation({ mode: 'ask' });
  await asks.appendTurn(conv.id, { role: 'assistant', content: 'Answer [1][2]', sources: [
    { id: `memory:${id}`, kind: 'memory', title: 'Cited memory', snippet: 'Synthetic memory cited by Ask', meta: { id } },
    { id: 'goal:g1', kind: 'goal', title: 'A goal', snippet: 'Keep me' },
  ] });
  await asks.setPromoted(conv.id, true);

  await finishMemoryPurge(id, { status: 'active' });

  const [erased, kept] = (await asks.getConversation(conv.id)).turns[0].sources;
  expect(erased).toEqual({ id: `memory:${id}`, kind: 'memory', title: '', snippet: '', erased: true });
  expect(kept.snippet).toBe('Keep me');
});

it('purges the saved embedding summaries, and no other run', async () => {
  const { PATHS } = await import('../../lib/fileUtils.js');
  const { finishMemoryPurge } = await import('./purgeEffects.js');
  seedRuns(PATHS.runs, ['memory-embedding-summary', 'brain-brain-classifier']);

  await finishMemoryPurge('purged-memory-id', { status: 'active' });

  expect(savedRunSources(PATHS.runs)).toEqual(['brain-brain-classifier']);
});
