/**
 * The embedding-head engine at the decision boundary: an adopted head on disk, the install's embeddings settings and
 * `runJevDecision`. The embeddings backend, Jev and Laya-MLX are doubled; the head store, the provider check, the
 * scoring seam and the engine order are real. What is under test is when the head answers, with how many embedding
 * calls, and that it never reaches a provider off this machine.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), embed: vi.fn(), baseUrl: vi.fn(), decide: vi.fn(), jevStatus: vi.fn(), laya: vi.fn(), layaStatus: vi.fn(), feature: vi.fn(),
}));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.settings }));
vi.mock('./embeddings.js', () => ({ embedText: mocks.embed }));
vi.mock('./ollamaManager.js', () => ({ getBaseUrl: mocks.baseUrl }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('./jevHeads.js', () => ({ getAdoptedJevHeadSlug: async () => null }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-embedding-head-engine-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('../lib/paths.js', async (original) => makeProxy(await original()));

const { getDecisionClassifierAvailability, resetDecisionEngineStates } = await import('./decisionEngines.js');
const { describeEmbeddingHeads, getEmbeddingHeadStatus, resetEmbeddingHeadCache, withLiveRestore } = await import('./embeddingHeads.js');
const { resolveJevMode, runJevDecision } = await import('./jevRouter.js');
const { jevHypotheses } = await import('../lib/jevDecisions.js');

const DECISION = 'post-item-validity';
const headsDir = join(tempRoot, 'jev', 'embedding-heads');
const tally = { cases: 20, winnerRight: 18, winnerOf: 20, decidedRight: 16, decidedWrong: 1, decidedWrongGuarded: 0, abstained: 3, notScored: 0 };
/** A head over a 3-dimensional model: the first coordinate votes `valid`, the second `invalid`. */
const head = (embedding = { provider: 'ollama', model: 'example-embed', dimensions: 3 }) => ({
  schemaVersion: 1, decisionId: DECISION, options: ['valid', 'invalid'], embedding,
  standardizer: { mean: [0, 0, 0], scale: [1, 1, 1] }, weights: [[3, -3, 0], [-3, 3, 0]], bias: [0, 0], temperature: 1,
  metrics: { trained: 0.9, stockZeroShot: 0.7, majorityClass: 0.5, goldSize: 20, trainSize: 40 }, zeroShotEngine: 'jev',
  heldOut: { ...tally, options: {}, wrong: [] },
  corpus: { hash: 'example0hash', size: 60, trainSize: 40, goldSize: 20, calibrationSize: 10 },
  training: { iterations: 400, learningRate: 0.05, l2: 0.01 }, trainedAt: '2026-01-01T00:00:00.000Z',
});
const adopt = async (artifact = head()) => {
  await mkdir(headsDir, { recursive: true });
  await writeFile(join(headsDir, `${DECISION}.json`), JSON.stringify(artifact));
};
const settings = ({ embeddings = { provider: 'ollama', model: 'example-embed' }, engine } = {}) => mocks.settings.mockResolvedValue({
  corrupt: false, settings: { embeddings, ...(engine ? { decisionClassifiers: { engine } } : {}) },
});
const vector = (values) => ({ success: true, embedding: values });
/** What an engine change would do: forget each cached state and each cached head. */
const forget = () => { resetDecisionEngineStates(); resetEmbeddingHeadCache(); };

beforeEach(async () => {
  vi.clearAllMocks();
  await rm(headsDir, { recursive: true, force: true });
  settings();
  mocks.baseUrl.mockReturnValue('http://localhost:11434');
  mocks.embed.mockResolvedValue(vector([1, 0, 0]));
  mocks.feature.mockResolvedValue(true);
  mocks.jevStatus.mockResolvedValue({ ready: true, setupState: 'ready' });
  mocks.layaStatus.mockResolvedValue({ supported: false, ready: false });
  mocks.decide.mockResolvedValue({ ok: true, choice: jevHypotheses(DECISION)[1], confidence: 0.8, margin: 0.6, abstained: false });
  forget();
});
afterAll(() => cleanup());

describe('with no adopted head', () => {
  it('changes nothing: Jev answers, and no embedding call or provider lookup is made', async () => {
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', value: 'invalid', engine: 'jev' });
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(mocks.baseUrl).not.toHaveBeenCalled();
  });
});

describe('with an adopted head', () => {
  it('answers its decision with one embedding call and asks neither Jev nor Laya-MLX', async () => {
    await adopt();
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', value: 'valid', engine: 'embedding-head' });
    expect(mocks.embed).toHaveBeenCalledExactlyOnceWith('Synthetic post.', { provider: 'ollama', model: 'example-embed', timeout: expect.any(Number) });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
    expect((await getDecisionClassifierAvailability()).engines['embedding-head']).toBe('ready');
  });

  it('returns its abstention without asking the next engine', async () => {
    await adopt();
    mocks.embed.mockResolvedValue(vector([0.01, 0, 0]));
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'abstained', engine: 'embedding-head' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('passes to Jev when the provider fails, or the premise is longer than it embeds', async () => {
    await adopt();
    mocks.embed.mockRejectedValue(new Error('connection refused'));
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', engine: 'jev' });
    mocks.embed.mockClear();
    forget();
    expect(await runJevDecision({ decisionId: DECISION, premise: 'x'.repeat(5_001) })).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it('opens no decision source while the feature is off, so no caller reaches the head', async () => {
    await adopt();
    mocks.feature.mockResolvedValue(false);
    expect(await resolveJevMode({ jevMode: 'prefer' })).toBe('disabled');
    expect(await getDecisionClassifierAvailability()).toMatchObject({ enabled: false });
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it('stops answering once a backup restore removes the head it had cached', async () => {
    await adopt();
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ engine: 'embedding-head' });
    await withLiveRestore(async (refresh) => {
      await rm(join(headsDir, `${DECISION}.json`));
      refresh();
    });
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ engine: 'jev' });
  });

  it('is skipped under a Jev pin', async () => {
    await adopt();
    settings({ engine: 'jev' });
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(mocks.embed).not.toHaveBeenCalled();
  });
});

describe('premises never leave the machine', () => {
  it.each([
    ['a LAN daemon', 'http://192.0.2.10:11434'],
    ['a hosted endpoint', 'https://embeddings.example.com'],
  ])('makes the engine unsupported for %s and never calls it', async (_label, baseUrl) => {
    await adopt();
    mocks.baseUrl.mockReturnValue(baseUrl);
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(mocks.embed).not.toHaveBeenCalled();
    expect((await getDecisionClassifierAvailability()).engines['embedding-head']).toBe('unsupported');
    expect(await getEmbeddingHeadStatus()).toEqual({ embeddings: { ok: false, code: 'embedding-head-provider-not-local' }, adopted: 0, stale: 0 });
  });
});

describe('a changed embeddings model', () => {
  it('marks the head stale: it is not applied, and the page says it needs retraining', async () => {
    await adopt();
    settings({ embeddings: { provider: 'ollama', model: 'another-embed' } });
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(await getEmbeddingHeadStatus()).toMatchObject({ adopted: 0, stale: 1 });
    expect((await getDecisionClassifierAvailability()).engines['embedding-head']).toBe('needs-repair');
    expect((await describeEmbeddingHeads()).heads).toEqual([expect.objectContaining({ decisionId: DECISION, adopted: true, stale: 'embedding-head-model-changed' })]);
  });

  it('refuses a vector of another length as a changed model and passes to Jev', async () => {
    await adopt();
    mocks.embed.mockResolvedValue(vector([1, 0, 0, 0]));
    expect(await runJevDecision({ decisionId: DECISION, premise: 'Synthetic post.' })).toMatchObject({ kind: 'decided', engine: 'jev' });
  });
});
