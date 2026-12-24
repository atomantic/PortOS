/**
 * Labelled examples kept from PortOS's own comparisons, at the boundaries that make them: the untrusted-content
 * ladder, the own-text rung, the decide call and the Decision Classifiers routes, through to training an embedding
 * head on what was kept.
 *
 * The router, the registry, the counters, the example store, the trainer and the routes run for real against a temp
 * data root. Only the edges are doubled: settings, the feature flag, the abuse guard, the chat provider's HTTP call,
 * both zero-shot engines (status reads and scoring) and the embeddings backend.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { z } from '../lib/schema/index.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  settings: { current: {} }, feature: vi.fn(), scan: vi.fn(), fetch: vi.fn(), providers: vi.fn(),
  decide: vi.fn(), jevStatus: vi.fn(), laya: vi.fn(), layaStatus: vi.fn(), embed: vi.fn(),
}));
vi.mock('./settings.js', () => ({
  readSettingsStrict: async () => ({ corrupt: false, settings: mocks.settings.current }),
  updateSettingsWith: async (update) => { mocks.settings.current = update(mocks.settings.current); return mocks.settings.current; },
}));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('./modelAbuseGuard.js', () => ({ runModelAbuseScan: mocks.scan }));
vi.mock('./provider/providers.js', () => ({ getAllProviders: mocks.providers }));
vi.mock('./provider/providerExecutionReadiness.js', () => ({ ensureProviderReadyForExecution: async () => ({ success: true }) }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./jevHeads.js', () => ({ getAdoptedJevHeadSlug: async () => null }));
vi.mock('./embeddings.js', () => ({ embedText: mocks.embed }));
vi.mock('./ollamaManager.js', () => ({ getBaseUrl: () => 'http://127.0.0.1:11434' }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-decision-examples-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('../lib/paths.js', async (original) => makeProxy(await original()));

import { DECISION_EXAMPLES_MAX_ROWS } from '../lib/decisionExamples.js';
import { JEV_DECISIONS } from '../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { jevBatchGate, runUntrustedContentAnalysis } = await import('./untrustedContent.js');
const { measureOwnTextDecision, measureOwnTextDecisions } = await import('./ownTextDecisions.js');
const { collectDecisionExamples, correctDecisionExample, purgeGithubDecisionExamples, purgeMessageDecisionCorpora, removeDecisionExample, settleDecisionExamples } = await import('./decisionExamples.js');
const { resetJevShadowCache } = await import('./jevRouter.js');
const { resetDecisionEngineStates } = await import('./decisionEngines.js');
const { resetEmbeddingHeadCache } = await import('./embeddingHeads.js');
const { default: decisionClassifierRoutes } = await import('../routes/localLlm/decisionClassifierRoutes.js');

const corporaDir = join(tempRoot, 'jev', 'decision-corpora');
const app = () => {
  const server = express();
  server.use(express.json());
  server.use('/api/local-llm', decisionClassifierRoutes);
  server.use(errorMiddleware);
  return server;
};
const heads = '/api/local-llm/decision-classifiers/embedding-heads';

/** The rows kept for a decision, as `[premise, option value, source]`, oldest first. */
async function kept(decisionId) {
  await settleDecisionExamples();
  const files = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readFile(join(corporaDir, decisionId, name), 'utf8').catch(() => '')));
  return files.join('\n').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .sort((a, b) => a.seq - b.seq)
    .map((row) => [row.context, JEV_DECISIONS[decisionId].options[row.label].value, row.source]);
}
const nothingKept = async () => {
  await settleDecisionExamples();
  return readFile(join(corporaDir), 'utf8').then(() => false, (error) => error.code === 'ENOENT');
};

const enginesReady = (jev) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  resetDecisionEngineStates();
};
/** Jev names one option of the decision by its hypothesis, with a clear margin. */
const jevSays = (decisionId, value) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.9, margin: 0.9,
  choice: JEV_DECISIONS[decisionId].options.find((option) => option.value === value).hypothesis,
});
// Only the chat provider's endpoint is doubled: the route requests below go to a real local server.
const realFetch = globalThis.fetch;
const CHAT_ENDPOINT = 'http://127.0.0.1:11434/v1';
const chatSays = (value) => mocks.fetch.mockImplementation(async (url, init) => (String(url).startsWith(CHAT_ENDPOINT)
  ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] }))
  : realFetch(url, init)));

// The untrusted-content plan the forge maintenance check sends, over a synthetic discussion.
const DISPOSITION = 'forge-maintenance-disposition';
const DISCUSSION = 'Synthetic discussion about a merged change.';
const dispositionSchema = z.object({ disposition: z.enum(['inspect-trusted-change', 'defer']), concerns: z.array(z.string()).max(0) }).strict();
const analyze = () => runUntrustedContentAnalysis({
  content: DISCUSSION, prompt: 'Return the disposition.', source: 'stacker-news', responseSchema: dispositionSchema,
  jev: {
    decisions: [{ id: DISPOSITION, premise: DISCUSSION }],
    toValue: (choices) => ({ disposition: choices[DISPOSITION], concerns: [] }),
    fromValue: (value) => ({ [DISPOSITION]: value.disposition }),
  },
});

let logged = [];
beforeEach(async () => {
  vi.clearAllMocks();
  await settleDecisionExamples();
  await rm(join(tempRoot, 'jev'), { recursive: true, force: true });
  await rm(join(tempRoot, 'local-llm'), { recursive: true, force: true });
  resetJevShadowCache();
  resetEmbeddingHeadCache();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.settings.current = { embeddings: { provider: 'ollama', model: 'example-embed' } };
  mocks.feature.mockResolvedValue(true);
  mocks.scan.mockResolvedValue({ ok: true, safe: true });
  mocks.providers.mockResolvedValue({ providers: [{ id: 'local', type: 'api', enabled: true, endpoint: CHAT_ENDPOINT, defaultModel: 'example-text' }] });
  chatSays({ disposition: 'defer', concerns: [] });
  mocks.layaStatus.mockResolvedValue({ supported: false, ready: false });
  enginesReady(true);
  // Every line the server logs during a case, to show no premise reaches a log.
  logged = [];
  for (const method of ['log', 'warn', 'error']) {
    vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(logged.filter((line) => line.includes('Synthetic'))).toEqual([]);
});
afterAll(async () => {
  await settleDecisionExamples();
  cleanup();
});

describe('what a comparison keeps', () => {
  it('keeps the chat label of a shadow comparison on the untrusted-content ladder once per premise', async () => {
    jevSays(DISPOSITION, 'inspect-trusted-change');
    chatSays({ disposition: 'defer', concerns: [] });
    expect(await analyze()).toMatchObject({ ok: true, value: { disposition: 'defer' } });
    expect(await kept(DISPOSITION)).toEqual([[DISCUSSION, 'defer', 'chat']]);

    // The same premise again adds no row, and its first label stands.
    chatSays({ disposition: 'inspect-trusted-change', concerns: [] });
    await analyze();
    expect(await kept(DISPOSITION)).toEqual([[DISCUSSION, 'defer', 'chat']]);
    // The counters hold no premise; the examples are a separate machine-local store.
    expect(await readFile(join(tempRoot, 'local-llm', 'jev-shadow.json'), 'utf8')).not.toContain('Synthetic');
  });

  it('keeps one row per decision of a batch item, over the premise each was scored on', async () => {
    jevSays('message-triage', 'review');
    const premise = JSON.stringify({ subject: 'Synthetic receipt' });
    const gate = await jevBatchGate({ content: premise, source: 'email', items: [{ key: 'a', premise: () => premise, decisionIds: ['message-triage', 'message-priority'], accountId: 'acct-1' }] });
    await gate.measure({ a: { 'message-triage': 'archive', 'message-priority': 'low' } });
    expect(await kept('message-triage')).toEqual([[premise, 'archive', 'chat']]);
    expect(await kept('message-priority')).toEqual([[premise, 'low', 'chat']]);

    for (const decisionId of ['message-triage', 'message-priority']) {
      const files = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readFile(join(corporaDir, decisionId, name), 'utf8')));
      const rows = files.join('\n').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(rows[0].accountId).toBe('acct-1');
      if (process.platform !== 'win32') {
        expect((await stat(join(corporaDir, decisionId))).mode & 0o777).toBe(0o700);
        for (const name of ['train.jsonl', 'gold.jsonl', 'manifest.json']) {
          expect((await stat(join(corporaDir, decisionId, name))).mode & 0o777).toBe(0o600);
        }
      }
    }
  });

  it('purges one message account while preserving other accounts, and clears legacy untagged rows on the last account', async () => {
    await collectDecisionExamples([
      { decisionId: 'message-triage', premise: 'Synthetic account A mail', label: 'archive', accountId: 'acct-a' },
      { decisionId: 'message-priority', premise: 'Synthetic account A mail', label: 'low', accountId: 'acct-a' },
      { decisionId: 'message-triage', premise: 'Synthetic account B mail', label: 'reply', accountId: 'acct-b' },
      { decisionId: 'message-priority', premise: 'Synthetic account B mail', label: 'high', accountId: 'acct-b' },
      { decisionId: 'message-triage', premise: 'Synthetic legacy untagged mail', label: 'review' },
      { decisionId: 'message-priority', premise: 'Synthetic legacy untagged mail', label: 'medium' },
      { decisionId: 'brain-destination', premise: 'Synthetic non-message note', label: 'ideas' },
    ]);
    // Operator correction without accountId preserves the existing row's accountId provenance.
    await correctDecisionExample({ decisionId: 'message-triage', premise: 'Synthetic account A mail', label: 'delete' });
    await settleDecisionExamples();

    // Even with collection turned off, account deletion still purges stored rows.
    mocks.settings.current = { ...mocks.settings.current, decisionClassifiers: { collectExamples: false } };

    const partial = await purgeMessageDecisionCorpora('acct-a', { remainingAccountCount: 1 });
    expect(partial.deleted).toBe(2);
    expect(await kept('message-triage')).toEqual([
      ['Synthetic account B mail', 'reply', 'chat'],
      ['Synthetic legacy untagged mail', 'review', 'chat'],
    ]);
    expect(await kept('message-priority')).toEqual([
      ['Synthetic account B mail', 'high', 'chat'],
      ['Synthetic legacy untagged mail', 'medium', 'chat'],
    ]);
    if (process.platform !== 'win32') {
      for (const decisionId of ['message-triage', 'message-priority']) {
        expect((await stat(join(corporaDir, decisionId))).mode & 0o777).toBe(0o700);
        for (const name of ['train.jsonl', 'gold.jsonl', 'manifest.json']) {
          expect((await stat(join(corporaDir, decisionId, name))).mode & 0o777).toBe(0o600);
        }
      }
    }

    const full = await purgeMessageDecisionCorpora('acct-b', { remainingAccountCount: 0 });
    expect(full.deleted).toBe(4);
    expect(await kept('message-triage')).toEqual([]);
    expect(await kept('message-priority')).toEqual([]);
    for (const decisionId of ['message-triage', 'message-priority']) {
      await expect(stat(join(corporaDir, decisionId))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    // Non-message corpora remain untouched.
    expect(await kept('brain-destination')).toEqual([['Synthetic non-message note', 'ideas', 'chat']]);
  });

  it('keeps every corpus owner-only, and erases one premise or the removed GitHub accounts with collection off', async () => {
    const SORT = 'github-notification-sort';
    await collectDecisionExamples([
      { decisionId: 'brain-destination', premise: 'Synthetic deleted note', label: 'ideas' },
      { decisionId: 'brain-destination', premise: 'Synthetic other note', label: 'people' },
      { decisionId: SORT, premise: 'Synthetic thread A', label: 'surface', accountId: 'acct-a' },
      { decisionId: SORT, premise: 'Synthetic thread B', label: 'done', accountId: 'acct-b' },
      { decisionId: SORT, premise: 'Synthetic untagged thread', label: 'done' },
    ]);
    if (process.platform !== 'win32') {
      for (const decisionId of ['brain-destination', SORT]) {
        expect((await stat(join(corporaDir, decisionId))).mode & 0o777).toBe(0o700);
        for (const name of ['train.jsonl', 'gold.jsonl', 'manifest.json']) {
          expect((await stat(join(corporaDir, decisionId, name))).mode & 0o777).toBe(0o600);
        }
      }
    }
    mocks.settings.current = { decisionClassifiers: { collectExamples: false } };

    expect(await removeDecisionExample({ decisionId: 'brain-destination', premise: 'Synthetic deleted note' })).toEqual({ deleted: 1 });
    expect(await kept('brain-destination')).toEqual([['Synthetic other note', 'people', 'chat']]);

    expect(await purgeGithubDecisionExamples(['acct-b'])).toEqual({ deleted: 1 });
    expect((await kept(SORT)).map(([premise]) => premise)).toEqual(['Synthetic thread B', 'Synthetic untagged thread']);
    expect(await purgeGithubDecisionExamples([])).toEqual({ deleted: 2 });
    await expect(stat(join(corporaDir, SORT))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lets an operator correction replace the label, and never a later chat label', async () => {
    const note = 'Synthetic note about a side project';
    jevSays('brain-destination', 'ideas');
    await measureOwnTextDecision({ decisionId: 'brain-destination', premise: note, chatValue: 'ideas' });
    expect(await kept('brain-destination')).toEqual([[note, 'ideas', 'chat']]);

    await correctDecisionExample({ decisionId: 'brain-destination', premise: note, label: 'projects' });
    expect(await kept('brain-destination')).toEqual([[note, 'projects', 'operator']]);
    await measureOwnTextDecision({ decisionId: 'brain-destination', premise: note, chatValue: 'ideas' });
    expect(await kept('brain-destination')).toEqual([[note, 'projects', 'operator']]);

    // A correction that knows only the key relabels a kept row and adds none.
    const { decisionExampleKey } = await import('../lib/decisionExamples.js');
    await correctDecisionExample({ decisionId: 'brain-destination', key: decisionExampleKey('brain-destination', note), label: 'people' });
    await correctDecisionExample({ decisionId: 'brain-destination', key: decisionExampleKey('brain-destination', 'Synthetic other note'), label: 'people' });
    expect(await kept('brain-destination')).toEqual([[note, 'people', 'operator']]);
  });

  it('keeps nothing for a screened-out premise, a classifier answer with no chat call, an unanswered comparison or a rule’s fixed answer', async () => {
    mocks.scan.mockResolvedValue({ ok: true, safe: false, code: 'model-abuse-detected' });
    chatSays({ disposition: 'defer', concerns: [] });
    expect(await analyze()).toMatchObject({ ok: false });

    mocks.scan.mockResolvedValue({ ok: true, safe: true });
    mocks.settings.current = { untrustedContent: { defaults: { jevMode: 'prefer' } } };
    jevSays(DISPOSITION, 'defer');
    expect(await analyze()).toMatchObject({ ok: true, via: 'jev' });
    expect(mocks.fetch).not.toHaveBeenCalled();

    jevSays('importer-content-type', 'novel');
    await measureOwnTextDecision({ decisionId: 'importer-content-type', premise: 'Synthetic manuscript', chatValue: null });
    jevSays('agent-failure-class', 'needs-human');
    await measureOwnTextDecision({ decisionId: 'agent-failure-class', premise: 'Synthetic failure tail', chatValue: 'transient', labelled: false });
    expect(await nothingKept()).toBe(true);
  });

  it('keeps nothing from the decide call', async () => {
    mocks.settings.current = { decisionClassifiers: { modes: { 'brain-destination': 'prefer' } } };
    jevSays('brain-destination', 'ideas');
    const registered = await request(app()).post('/api/local-llm/decide').send({ premise: 'Synthetic capture', decisionId: 'brain-destination' });
    expect(registered.body).toMatchObject({ ok: true, kind: 'decided', choice: 'ideas' });
    mocks.decide.mockResolvedValue({ ok: true, abstained: false, confidence: 0.9, margin: 0.9, choice: 'This text is about yes.' });
    await request(app()).post('/api/local-llm/decide').send({ premise: 'Synthetic question text', question: 'Is it?', options: ['yes', 'no'] });
    expect(await nothingKept()).toBe(true);
  });
});

describe('the store', () => {
  it('drops the oldest rows past the cap', async () => {
    const premises = Array.from({ length: DECISION_EXAMPLES_MAX_ROWS }, (_, index) => `Synthetic premise ${index}`);
    await collectDecisionExamples(premises.map((premise) => ({ decisionId: 'post-item-validity', premise, label: 'valid' })));
    await collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic newest', label: 'invalid' }]);
    const rows = await kept('post-item-validity');
    expect(rows).toHaveLength(DECISION_EXAMPLES_MAX_ROWS);
    expect(rows[0][0]).toBe('Synthetic premise 1');
    expect(rows.at(-1)).toEqual(['Synthetic newest', 'invalid', 'chat']);
  });

  it('loses nothing to overlapping writes for one decision', async () => {
    await Promise.all([
      collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic first', label: 'valid' }]),
      collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic second', label: 'invalid' }]),
      correctDecisionExample({ decisionId: 'post-item-validity', premise: 'Synthetic third', label: 'valid' }),
    ]);
    expect((await kept('post-item-validity')).map(([premise]) => premise).sort()).toEqual(['Synthetic first', 'Synthetic second', 'Synthetic third']);
  });

  it('writes nothing with the feature off, a template decision, or a label the decision does not have', async () => {
    mocks.feature.mockResolvedValue(false);
    await collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic word', label: 'valid' }]);
    await correctDecisionExample({ decisionId: 'brain-destination', premise: 'Synthetic note', label: 'ideas' });
    mocks.feature.mockResolvedValue(true);
    await collectDecisionExamples([
      { decisionId: 'reply-option-choice', premise: 'Synthetic reply', label: 'none' },
      { decisionId: 'brain-destination', premise: 'Synthetic note', label: 'links' },
    ]);
    expect(await nothingKept()).toBe(true);
  });

  it('logs a failed write once per decision, with no premise', async () => {
    await mkdir(corporaDir, { recursive: true });
    // A file where the decision's directory belongs: every write for it fails.
    await writeFile(join(corporaDir, 'post-item-validity'), '');
    await collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic one', label: 'valid' }]);
    await collectDecisionExamples([{ decisionId: 'post-item-validity', premise: 'Synthetic two', label: 'valid' }]);
    await settleDecisionExamples();
    const skips = logged.filter((line) => line.includes('Decision examples for post-item-validity'));
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatch(/^⏭️ /);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('the Decision Classifiers routes', () => {
  // The embeddings double lights one coordinate per keyword, so the two options are separable.
  const KEYWORDS = ['sunny', 'broken'];
  const vector = (text) => ({ success: true, embedding: [...KEYWORDS.map((word) => (text.includes(word) ? 1 : 0)), 1] });

  it('trains an embedding head from examples collected for a decision other than scope adherence, and deletes them', async () => {
    mocks.embed.mockImplementation(async (text) => vector(text));
    // A POST drill submission measured in shadow: the chat verdict of each item is its label.
    const entries = Array.from({ length: 90 }, (_, index) => ({
      premise: `Synthetic premise ${index}: ${index % 2 ? 'broken' : 'sunny'} item.`,
      chatValue: index % 2 ? 'invalid' : 'valid',
    }));
    jevSays('post-item-validity', 'valid');
    await measureOwnTextDecisions({ decisionId: 'post-item-validity', entries });
    expect(await kept('post-item-validity')).toHaveLength(90);

    // Training's zero-shot baseline is the embeddings model's own similarity once Jev is gone.
    enginesReady(false);
    const listed = await request(app()).get(heads);
    expect(listed.body.collectExamples).toBe(true);
    expect(listed.body.corpora).toEqual([
      expect.objectContaining({ decisionId: 'scope-adherence', collected: 0, buildsFromForge: true }),
      expect.objectContaining({ decisionId: 'post-item-validity', size: 90, collected: 90, buildsFromForge: false }),
    ]);

    const trained = await request(app()).post(`${heads}/train`).send({ decisionId: 'post-item-validity' });
    expect(trained.status).toBe(200);
    expect(trained.body).toMatchObject({ ok: true, decisionId: 'post-item-validity', zeroShotEngine: 'embedding-similarity' });
    expect(trained.body.metrics.trainSize + trained.body.metrics.goldSize).toBe(90);
    expect(trained.body.metrics.trained).toBeGreaterThan(trained.body.metrics.majorityClass);

    const deleted = await request(app()).post(`${heads}/examples/delete`).send({ decisionId: 'post-item-validity' });
    expect(deleted.body).toEqual({ decisionId: 'post-item-validity', deleted: 90 });
    expect((await request(app()).get(heads)).body.corpora).toEqual([expect.objectContaining({ decisionId: 'scope-adherence' })]);
    const refused = await request(app()).post(`${heads}/train`).send({ decisionId: 'post-item-validity' });
    expect(refused.body.code).toBe('embedding-head-corpus-missing');

    for (const response of [listed, trained, deleted]) expect(JSON.stringify(response.body)).not.toMatch(/Synthetic|sunny|broken/);
  });

  it('stops collecting when the operator turns it off, and keeps what was kept until it is deleted', async () => {
    jevSays('brain-destination', 'ideas');
    await measureOwnTextDecision({ decisionId: 'brain-destination', premise: 'Synthetic kept note', chatValue: 'ideas' });

    const off = await request(app()).put(`${heads}/examples/collect`).send({ collect: false });
    expect(off.body).toEqual({ collectExamples: false });
    expect(mocks.settings.current.decisionClassifiers).toEqual({ collectExamples: false });
    await measureOwnTextDecision({ decisionId: 'brain-destination', premise: 'Synthetic later note', chatValue: 'ideas' });
    await correctDecisionExample({ decisionId: 'brain-destination', premise: 'Synthetic kept note', label: 'people' });
    expect(await kept('brain-destination')).toEqual([['Synthetic kept note', 'ideas', 'chat']]);
    expect((await request(app()).get(heads)).body).toMatchObject({ collectExamples: false, corpora: expect.arrayContaining([expect.objectContaining({ decisionId: 'brain-destination', collected: 1 })]) });

    expect((await request(app()).put(`${heads}/examples/collect`).send({ collect: 'yes' })).status).toBe(400);
    expect((await request(app()).post(`${heads}/examples/delete`).send({ decisionId: 'reply-option-choice' })).status).toBe(400);
  });
});
