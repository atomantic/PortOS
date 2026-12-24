/**
 * Training and adopting an embedding head through its routes, with the trainer, the store and the adoption gate real.
 * The embeddings backend and Jev are doubled: the backend turns a synthetic premise into a vector from the keywords it
 * contains, so a corpus can be made learnable, unlearnable or deliberately confusing toward a guarded option.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), embed: vi.fn(), baseUrl: vi.fn(), decide: vi.fn(), jevStatus: vi.fn() }));
vi.mock('../../services/settings.js', () => ({ readSettingsStrict: mocks.settings, updateSettingsWith: vi.fn() }));
vi.mock('../../services/embeddings.js', () => ({ embedText: mocks.embed }));
vi.mock('../../services/ollamaManager.js', () => ({ getBaseUrl: mocks.baseUrl }));
vi.mock('../../services/jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../../services/layaMlx.js', () => ({ getLayaStatus: async () => ({ supported: false, ready: false }), scoreLayaQuestions: vi.fn() }));
vi.mock('../../services/jevHeads.js', () => ({ getAdoptedJevHeadSlug: async () => null }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-embedding-head-routes-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
vi.mock('../../lib/paths.js', async (original) => makeProxy(await original()));

const { default: decisionClassifierRoutes } = await import('./decisionClassifierRoutes.js');
const { resetDecisionEngineStates } = await import('../../services/decisionEngines.js');
const { resetEmbeddingHeadCache } = await import('../../services/embeddingHeads.js');
const { corpusHash, splitCorpus } = await import('../../lib/jevCorpus.js');
const { getJevDecision, jevHypotheses } = await import('../../lib/jevDecisions.js');

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/local-llm', decisionClassifierRoutes);
  app.use(errorMiddleware);
  return app;
};
const post = (path, body) => request(makeApp()).post(`/api/local-llm/decision-classifiers/embedding-heads${path}`).send(body);
const headsDir = join(tempRoot, 'jev', 'embedding-heads');
const corporaDir = join(tempRoot, 'jev', 'corpora');

/** Each keyword lights one coordinate, and nothing else about the text does; the last coordinate is constant. */
const KEYWORDS = ['sunny', 'broken', 'answer', 'receipt', 'spam', 'check'];
const DIMENSIONS = KEYWORDS.length + 1;
function keywordVector(text, { signal = true } = {}) {
  const vector = new Array(DIMENSIONS).fill(0);
  if (signal) KEYWORDS.forEach((word, index) => { if (text.includes(word)) vector[index] = 1; });
  vector[KEYWORDS.length] = 1;
  return { success: true, embedding: vector };
}

/** Write a corpus the way the Jev corpus builder does: hypotheses as options, content-hash split, a manifest. */
async function writeCorpus(decisionId, cases) {
  const hypotheses = jevHypotheses(decisionId);
  const values = getJevDecision(decisionId).options.map((option) => option.value);
  const rows = cases.map(({ premise, expected }) => ({ context: premise, options: hypotheses, label: values.indexOf(expected), source: 'operator' }));
  const { train, gold } = splitCorpus(rows);
  const hash = corpusHash([...train, ...gold]);
  const dir = join(corporaDir, `${decisionId}-${hash}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'train.jsonl'), train.map((row) => JSON.stringify(row)).join('\n'));
  await writeFile(join(dir, 'gold.jsonl'), gold.map((row) => JSON.stringify(row)).join('\n'));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ corpusHash: hash, trainSize: train.length, goldSize: gold.length, builtAt: new Date().toISOString() }));
}
// The premise never names its option: only the keyword separates them, and a premise's number makes it unique.
let premiseNumber = 0;
const cases = (count, expected, words) => Array.from({ length: count }, (_, index) => ({ expected, premise: `Synthetic premise ${premiseNumber += 1}: ${words[index % words.length]} item.` }));
const validityCorpus = (perOption) => [...cases(perOption, 'valid', ['sunny']), ...cases(perOption, 'invalid', ['broken'])];
const onDisk = async () => (await readdir(headsDir).catch(() => [])).sort();

beforeEach(async () => {
  vi.clearAllMocks();
  premiseNumber = 0;
  await rm(join(tempRoot, 'jev'), { recursive: true, force: true });
  mocks.settings.mockResolvedValue({ corrupt: false, settings: { embeddings: { provider: 'ollama', model: 'example-embed' } } });
  mocks.baseUrl.mockReturnValue('http://127.0.0.1:11434');
  mocks.embed.mockImplementation(async (text) => keywordVector(text));
  // Jev is not installed: the zero-shot baseline is the embeddings model's own similarity to each hypothesis.
  mocks.jevStatus.mockResolvedValue({ ready: false, setupState: 'not-installed' });
  resetDecisionEngineStates();
  resetEmbeddingHeadCache();
});
afterAll(() => cleanup());

describe('POST /embedding-heads/train', () => {
  it('trains a candidate that beats both baselines, without adopting it, and returns or stores no premise', async () => {
    await writeCorpus('post-item-validity', validityCorpus(45));
    const res = await post('/train', { decisionId: 'post-item-validity' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, decisionId: 'post-item-validity', zeroShotEngine: 'embedding-similarity', blocker: null });
    expect(res.body.metrics.trained).toBeGreaterThan(Math.max(res.body.metrics.stockZeroShot, res.body.metrics.majorityClass));
    expect(res.body.heldOut).toMatchObject({ decidedWrongGuarded: 0, cases: res.body.metrics.goldSize });
    expect(await onDisk()).toEqual(['post-item-validity.candidate.json']);
    const stored = await readFile(join(headsDir, 'post-item-validity.candidate.json'), 'utf8');
    for (const text of [JSON.stringify(res.body), stored]) expect(text).not.toMatch(/Synthetic|sunny|broken/);
    expect(JSON.parse(stored).embedding).toEqual({ provider: 'ollama', model: 'example-embed', dimensions: DIMENSIONS });

    const listed = await request(makeApp()).get('/api/local-llm/decision-classifiers/embedding-heads');
    expect(listed.body.heads).toEqual([expect.objectContaining({ decisionId: 'post-item-validity', adopted: false, blocker: null, stale: null })]);
    expect(listed.body.training).toBeNull();

    const adopted = await post('/adopt', { decisionId: 'post-item-validity' });
    expect(adopted.status).toBe(200);
    expect(await onDisk()).toEqual(['post-item-validity.json']);
  });

  it('refuses a corpus below the Jev head’s minimum per option, and a decision with no corpus, before any embedding call', async () => {
    await writeCorpus('post-item-validity', validityCorpus(15));
    for (const [decisionId, code] of [['post-item-validity', 'embedding-head-corpus-too-small'], ['brain-destination', 'embedding-head-corpus-missing']]) {
      const res = await post('/train', { decisionId });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe(code);
    }
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(await onDisk()).toEqual([]);
  });

  it('never sends a premise to a provider off this machine', async () => {
    await writeCorpus('post-item-validity', validityCorpus(45));
    mocks.baseUrl.mockReturnValue('http://192.0.2.10:11434');
    const res = await post('/train', { decisionId: 'post-item-validity' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('embedding-head-provider-not-local');
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it('stops on cancel and writes nothing', async () => {
    await writeCorpus('post-item-validity', validityCorpus(45));
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    mocks.embed.mockImplementationOnce(async (text) => { await held; return keywordVector(text); });
    const training = post('/train', { decisionId: 'post-item-validity' }).then((res) => res);
    await vi.waitFor(() => expect(mocks.embed).toHaveBeenCalled());
    expect((await post('/train/cancel', {})).body).toEqual({ cancelled: true });
    release();
    const res = await training;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, cancelled: true });
    expect(mocks.embed).toHaveBeenCalledTimes(1);
    expect(await onDisk()).toEqual([]);
  });
});

describe('POST /embedding-heads/adopt', () => {
  it('refuses a head that loses to the zero-shot engine', async () => {
    // The vectors carry no keyword, so nothing separates the options; Jev reads the premise and is always right.
    mocks.embed.mockImplementation(async (text) => keywordVector(text, { signal: false }));
    mocks.jevStatus.mockResolvedValue({ ready: true, setupState: 'ready' });
    const hypotheses = jevHypotheses('post-item-validity');
    mocks.decide.mockImplementation(async ({ premise }) => ({ ok: true, choice: hypotheses[premise.includes('sunny') ? 0 : 1], margin: 0.9, abstained: false }));
    await writeCorpus('post-item-validity', validityCorpus(45));
    const res = await post('/train', { decisionId: 'post-item-validity' });
    expect(res.body).toMatchObject({ ok: true, zeroShotEngine: 'jev', blocker: 'embedding-head-below-zero-shot' });
    expect(res.body.metrics.stockZeroShot).toBe(1);

    const adopted = await post('/adopt', { decisionId: 'post-item-validity' });
    expect(adopted.status).toBe(400);
    expect(adopted.body.code).toBe('embedding-head-below-zero-shot');
    expect(await onDisk()).toEqual(['post-item-validity.candidate.json']);
  });

  it('refuses a head that beats both baselines but decided a held-out item wrong toward a guarded option', async () => {
    // `delete` holds its own floor above message triage's. One archive premise in seven reads exactly like spam, so the
    // head answers those `delete` with a margin above that floor, and some of them are held out.
    await writeCorpus('message-triage', [
      ...cases(30, 'reply', ['answer']), ...cases(30, 'review', ['check']), ...cases(60, 'delete', ['spam']),
      ...cases(70, 'archive', ['receipt', 'receipt', 'receipt', 'receipt', 'receipt', 'receipt', 'spam']),
    ]);
    const res = await post('/train', { decisionId: 'message-triage' });
    expect(res.body).toMatchObject({ ok: true, blocker: 'embedding-head-guarded-wrong' });
    expect(res.body.metrics.trained).toBeGreaterThan(Math.max(res.body.metrics.stockZeroShot, res.body.metrics.majorityClass));
    expect(res.body.heldOut.decidedWrongGuarded).toBeGreaterThan(0);
    expect(res.body.heldOut.wrong).toContainEqual(expect.objectContaining({ expected: 'archive', decided: 'delete', guarded: true, floor: 0.6 }));

    const adopted = await post('/adopt', { decisionId: 'message-triage' });
    expect(adopted.status).toBe(400);
    expect(adopted.body.code).toBe('embedding-head-guarded-wrong');
  });

  it('refuses a candidate trained on another embeddings model', async () => {
    await writeCorpus('post-item-validity', validityCorpus(45));
    expect((await post('/train', { decisionId: 'post-item-validity' })).body.blocker).toBeNull();
    mocks.settings.mockResolvedValue({ corrupt: false, settings: { embeddings: { provider: 'ollama', model: 'another-embed' } } });
    const adopted = await post('/adopt', { decisionId: 'post-item-validity' });
    expect(adopted.status).toBe(400);
    expect(adopted.body.code).toBe('embedding-head-model-changed');
  });
});

describe('POST /embedding-heads/discard', () => {
  it('removes the named artifact and leaves the other', async () => {
    await writeCorpus('post-item-validity', validityCorpus(45));
    await post('/train', { decisionId: 'post-item-validity' });
    await post('/adopt', { decisionId: 'post-item-validity' });
    await post('/train', { decisionId: 'post-item-validity' });
    expect(await onDisk()).toEqual(['post-item-validity.candidate.json', 'post-item-validity.json']);
    expect((await post('/discard', { decisionId: 'post-item-validity', adopted: true })).body).toEqual({ ok: true, removed: true });
    expect(await onDisk()).toEqual(['post-item-validity.candidate.json']);
  });
});
