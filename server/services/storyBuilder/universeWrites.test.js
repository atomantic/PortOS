import { afterAll, afterEach, expect, it, vi } from 'vitest';
import {
  cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync,
} from '../../lib/mockPathsDataRoot.js';
import { createStorySession, generateStep, lockStep, refineStep, unlockStep } from '../storyBuilder.js';
import { runStagedLLM } from '../stageRunner.js';
import { getUniverse, updateUniverse } from '../universeBuilder.js';
import { refineWorldPrompts } from '../universeBuilderRefine.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-story-builder-writes-') }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../stageRunner.js', () => ({ runStagedLLM: vi.fn(), extractJson: JSON.parse }));
vi.mock('../universeBuilderRefine.js', () => ({ refineWorldPrompts: vi.fn() }));
vi.mock('../universeBuilder.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, updateUniverse: vi.fn(actual.updateUniverse) };
});

afterEach(() => vi.clearAllMocks());
afterAll(cleanupTempDataRoots);

it('keeps edits made during aesthetic refinement and applies authored unlocked changes', async () => {
  const { id, universeId } = await createStorySession({ title: 'A city at sea' });
  await updateUniverse(universeId, {
    premise: 'Original premise',
    logline: 'Original logline',
    styleNotes: 'Original notes',
    influences: { embrace: ['ink'], avoid: ['gloss'] },
  });
  refineWorldPrompts.mockImplementationOnce(async ({ premise, influences }) => {
    await updateUniverse(universeId, {
      premise: 'Human premise',
      influences: { embrace: ['watercolor'], avoid: ['gloss'] },
      locked: { logline: true },
    });
    return {
      premise,
      logline: 'Model logline',
      styleNotes: '',
      influences: { embrace: [...influences.embrace], avoid: ['neon'] },
    };
  });

  await refineStep(id, 'universeAesthetic', { feedback: 'Simplify the style.' });

  expect(await getUniverse(universeId)).toMatchObject({
    premise: 'Human premise',
    logline: 'Original logline',
    styleNotes: '',
    influences: { embrace: ['watercolor'], avoid: ['neon'] },
    locked: { logline: true },
  });
});

it('keeps a locked starter prompt when the idea step runs again', async () => {
  const { id, universeId } = await createStorySession({ title: 'A city at sea', seedIdea: 'A floating city' });
  runStagedLLM.mockResolvedValueOnce({ content: { expandedIdea: 'First expansion' } });
  await generateStep(id, 'idea');
  await updateUniverse(universeId, { locked: { starterPrompt: true } });
  runStagedLLM.mockResolvedValueOnce({
    content: { expandedIdea: 'Second expansion', logline: 'An unlocked logline' },
  });

  await generateStep(id, 'idea');

  expect(await getUniverse(universeId)).toMatchObject({
    starterPrompt: 'First expansion',
    logline: 'An unlocked logline',
  });
});

it('preserves an independent universe lock written just before aesthetic locking', async () => {
  const { id, universeId } = await createStorySession({ title: 'A city at sea' });
  const actual = vi.mocked(updateUniverse).getMockImplementation();
  vi.mocked(updateUniverse).mockImplementationOnce(async (...args) => {
    await actual(universeId, { locked: { starterPrompt: true } });
    return actual(...args);
  });

  await lockStep(id, 'universeAesthetic');

  expect((await getUniverse(universeId)).locked).toEqual({
    starterPrompt: true,
    logline: true,
    premise: true,
    styleNotes: true,
    influencesEmbrace: true,
    influencesAvoid: true,
  });

  await unlockStep(id, 'universeAesthetic');

  expect((await getUniverse(universeId)).locked).toEqual({ starterPrompt: true });
});
