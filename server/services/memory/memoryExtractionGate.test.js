/**
 * The decision-classifier gate in front of agent memory extraction
 * (`memory-worth-extracting`), driven through `extractAndStoreMemories`.
 *
 * The extractor, the chat classifier, the gate, the own-text rung, the router,
 * the engine seam and the registry run for real. Only the edges are doubled:
 * settings, the feature flag, the two engines (their status reads and their
 * scoring), the chat provider call and the memory store.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'fs/promises';
import { join } from 'path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), feature: vi.fn(), decide: vi.fn(), laya: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
  chat: vi.fn(), provider: vi.fn(), createMemory: vi.fn(), measurements: [],
}));
vi.mock('../settings.js', () => ({
  getSettings: mocks.settings,
  readSettingsStrict: async () => ({ present: true, corrupt: false, settings: await mocks.settings() }),
}));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('../jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('../provider/providers.js', () => ({ getProviderById: mocks.provider }));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: mocks.chat }));
vi.mock('../promptService.js', () => ({ getStageTemplate: async () => 'Analyze {{agentOutput}}' }));
vi.mock('../cos/cosState.js', () => ({ getDomainAutonomyMode: async () => 'execute' }));
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: async () => ({ withinBudget: true }), recordDomainUsage: async () => undefined }));
vi.mock('./memoryBackend.js', () => ({
  createMemory: mocks.createMemory,
  withPendingMemories: async (_ids, publish) => publish([]),
  getMemories: async () => ({ memories: [] }),
  searchMemories: async () => ({ memories: [] }),
}));
vi.mock('./memoryEmbeddings.js', () => ({ generateMemoryEmbedding: async () => [0.1, 0.2, 0.3] }));
vi.mock('../review.js', () => ({ createMemoryApprovalItem: vi.fn() }));
vi.mock('../notifications.js', async () => ({
  NOTIFICATION_TYPES: (await import('../../lib/notificationTypes.js')).NOTIFICATION_TYPES,
  PRIORITY_LEVELS: { MEDIUM: 'medium' },
  exists: async () => true,
  addNotification: vi.fn(),
}));
// The extractor does not wait for the comparison, so the real gate is wrapped
// only to hand this suite the promise it would otherwise never see.
vi.mock('./memoryExtractionGate.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createMemoryExtractionGate: (run) => {
      const gate = actual.createMemoryExtractionGate(run);
      return {
        skips: gate.skips,
        noChatAnswer: gate.noChatAnswer,
        measure: (produced) => {
          const measured = gate.measure(produced);
          mocks.measurements.push(measured);
          return measured;
        },
      };
    },
  };
});
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-memory-gate-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

import { JEV_DECISIONS, jevHypotheses } from '../../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { extractAndStoreMemories } = await import('./memoryExtractor.js');
const { MEMORY_GATE_DESCRIPTION_MAX_CHARS, MEMORY_GATE_PREMISE_MAX_CHARS, memoryGatePremise } = await import('./memoryExtractionGate.js');
const { resetJevShadowCache, readJevDecisionStats } = await import('../jevRouter.js');
const { resetDecisionEngineStates } = await import('../decisionEngines.js');

const GATE = 'memory-worth-extracting';
const agentId = 'agent-example';
const task = { id: 'task-example', description: 'Review a sample report', metadata: { app: 'example-app' } };
const provider = { id: 'ollama', type: 'api', enabled: true, defaultModel: 'example-text' };
const summary = 'Synthetic closing report: the sample report was reviewed and two headings were renamed.';
// Long enough to reach the chat classifier, and it carries a block the pattern fallback would store.
const output = [
  'Synthetic agent transcript for the sample report review.',
  '<MEMORY type="learning" category="communication" confidence="0.92">',
  'Reviewers benefit from a written recap before group discussion.',
  'Tags: reviews, communication',
  '</MEMORY>',
].join('\n');
const preference = { type: 'preference', category: 'workflow', content: 'Written summaries before meetings', confidence: 0.9, tags: ['workflow'] };
const premiseOf = (description, report) => `Task description:\n${description}\n\nAgent report:\n${report}`;

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const counters = async () => JSON.parse(await readFile(shadowFile, 'utf8').catch(() => '{"decisions":{}}')).decisions[GATE] ?? null;
/** One engine's stored counters. `bins` maps a margin bin to its `[compared, agreed]` counts. */
const tally = ({ bins = {}, ...row }) => ({
  observed: 0, decided: 0, abstained: 0, unavailable: 0, compared: 0, agreed: 0, ...row,
  bins: Array.from({ length: 10 }, (_, bin) => ({ compared: bins[bin]?.[0] ?? 0, agreed: bins[bin]?.[1] ?? 0 })),
});

/** The stored settings: the gate's mode (absent when the operator never chose one) and the extraction model. */
const installIs = ({ mode = null, classifier = {} } = {}) => mocks.settings.mockResolvedValue({
  memoryClassifier: { providerId: provider.id, model: 'example-text', ...classifier },
  ...(mode ? { decisionClassifiers: { modes: { [GATE]: mode } } } : {}),
});
/** Which engines are installed and ready. Only a ready engine is asked. */
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};
const chatExtracts = (...memories) => mocks.chat.mockResolvedValue({ text: JSON.stringify({ memories }) });
/** A Jev verdict naming one option of the decision by its registered hypothesis. */
const jevSays = (value, margin) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.9, margin,
  choice: JEV_DECISIONS[GATE].options.find((option) => option.value === value).hypothesis,
});
const jevAbstains = () => mocks.decide.mockResolvedValue({ ok: true, choice: null, confidence: null, margin: 0.1, abstained: true });
/** A Laya verdict naming one option by its registered choice. */
const layaSays = (value, margin) => {
  const { options } = JEV_DECISIONS[GATE];
  const winner = options.find((option) => option.value === value).choice;
  const rest = (1 - margin) / options.length;
  mocks.laya.mockResolvedValue({ ok: true, elapsedMs: 4, answers: { decision: {
    ok: true, classifier: 'laya-mlx', choice: winner, abstained: false, margin, entropyConfidence: 0.4,
    scores: options.map((option) => ({ option: option.choice, probability: option.choice === winner ? rest + margin : rest })),
  } } });
};

/** One finished run through the extractor, with the gate's comparison settled. */
async function extract(run = {}) {
  const result = await extractAndStoreMemories(agentId, task.id, run.output ?? output, run.task ?? task, { summary: 'summary' in run ? run.summary : summary });
  await Promise.all(mocks.measurements.splice(0));
  return result;
}
const enginesAsked = () => mocks.decide.mock.calls.length + mocks.laya.mock.calls.length;
const logged = () => [console.log, console.warn, console.error].flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));
const gateLines = () => console.log.mock.calls.map(([line]) => String(line)).filter((line) => /memory (extraction skipped|gate)/i.test(line));

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.measurements.length = 0;
  for (const method of ['log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation(() => {});
  installIs();
  mocks.feature.mockResolvedValue(true);
  enginesReady({ jev: true, laya: false });
  mocks.provider.mockResolvedValue(provider);
  mocks.laya.mockResolvedValue({ ok: false, code: 'laya-not-ready' });
  jevAbstains();
  chatExtracts();
  mocks.createMemory.mockImplementation(async (data) => ({ ...data, id: `memory-${mocks.createMemory.mock.calls.length}`, status: data.status || 'active' }));
  await rm(shadowFile, { force: true });
  resetJevShadowCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => cleanup());

describe('with the gate closed', () => {
  it.each([
    { name: 'the decision-classifiers feature is off', arrange: () => mocks.feature.mockResolvedValue(false) },
    { name: 'the feature is off and the operator chose prefer', arrange: () => { mocks.feature.mockResolvedValue(false); installIs({ mode: 'prefer' }); } },
    { name: 'the mode is disabled', arrange: () => installIs({ mode: 'disabled' }) },
    { name: 'no engine is ready', arrange: () => enginesReady({ jev: false, laya: false }) },
    { name: 'no engine is ready and the operator chose prefer', arrange: () => { enginesReady({ jev: false, laya: false }); installIs({ mode: 'prefer' }); } },
  ])('asks no engine and extracts as before when $name', async ({ arrange }) => {
    arrange();
    jevSays('skip', 0.95);
    chatExtracts(preference);

    await expect(extract()).resolves.toMatchObject({ created: 1, pendingApproval: 0 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(enginesAsked()).toBe(0);
    expect(await counters()).toBeNull();
    expect(gateLines()).toEqual([]);
  });
});

describe('shadow', () => {
  it('is the mode of an install that never chose one: the chat call runs first and the classifier reads the task description and the closing report', async () => {
    jevSays('extract', 0.5);
    chatExtracts(preference);
    const readSummary = vi.fn(async () => `  ${summary}  `);

    await expect(extract({ summary: readSummary })).resolves.toMatchObject({ created: 1, pendingApproval: 0 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    resetJevShadowCache();
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: GATE, lastAskedAt: expect.any(String), observed: 1, notAsked: {} },
    ]);
    expect(readSummary).toHaveBeenCalledTimes(1);
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
      // A measuring run asks Jev for its leader under any margin and holds the 0.3 floor itself.
      premise: premiseOf(task.description, summary), options: jevHypotheses(GATE), head: null, minMargin: 0,
    });
    expect(mocks.chat.mock.invocationCallOrder[0]).toBeLessThan(mocks.decide.mock.invocationCallOrder[0]);
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1, compared: 1, agreed: 1, bins: { 5: [1, 1] } }) });
  });

  it.each([
    { verdict: 'extract', memories: [preference], agreed: 1 },
    { verdict: 'extract', memories: [], agreed: 0 },
    { verdict: 'skip', memories: [], agreed: 1 },
    { verdict: 'skip', memories: [preference], agreed: 0 },
    // Below the storage threshold nothing is kept, so a skip would have lost nothing.
    { verdict: 'skip', memories: [{ ...preference, confidence: 0.5 }], agreed: 1 },
  ])('counts $verdict against $memories.length extracted memories as agreed=$agreed, and never changes what is stored', async ({ verdict, memories, agreed }) => {
    installIs({ mode: 'shadow' });
    jevSays(verdict, 0.8);
    chatExtracts(...memories);
    const stored = memories.filter((memory) => memory.confidence >= 0.7).length;

    await expect(extract()).resolves.toMatchObject({ created: stored, pendingApproval: 0 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.createMemory).toHaveBeenCalledTimes(stored);
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1, compared: 1, agreed, bins: { 8: [1, agreed] } }) });
    // The one disagreement that would have lost a memory is named in the log.
    expect(gateLines()).toEqual(verdict === 'skip' && stored
      ? [`🧠 Memory gate: the decision classifier (jev) read agent ${agentId}'s report as routine, and its extraction stored a memory`]
      : []);
  });

  it.each([
    // Its leader is still compared with the chat answer, in its margin bin only: no verdict was given.
    { name: 'a skip below its own floor', arrange: () => jevSays('skip', 0.59), row: { jev: tally({ observed: 1, abstained: 1, bins: { 5: [1, 0] } }) } },
    { name: 'an abstention', arrange: () => jevAbstains(), row: { jev: tally({ observed: 1, abstained: 1 }) } },
    { name: 'a ready engine that fails to answer', arrange: () => mocks.decide.mockResolvedValue({ ok: false, code: 'jev-timeout' }), row: { jev: tally({ observed: 1, unavailable: 1 }) } },
  ])('counts $name without comparing a verdict', async ({ arrange, row }) => {
    arrange();
    chatExtracts(preference);

    await expect(extract()).resolves.toMatchObject({ created: 1 });
    expect(await counters()).toEqual(row);
  });

  it('lets Laya-MLX be measured when Jev is not ready, held to the same skip floor', async () => {
    enginesReady({ jev: false, laya: true });
    layaSays('skip', 0.7);
    await extract();
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).toHaveBeenCalledExactlyOnceWith({ premise: premiseOf(task.description, summary), questions: [expect.objectContaining({
      instructions: JEV_DECISIONS[GATE].question, options: JEV_DECISIONS[GATE].options.map((option) => option.choice),
    })] });
    expect(await counters()).toEqual({ 'laya-mlx': tally({ observed: 1, decided: 1, compared: 1, agreed: 1, bins: { 7: [1, 1] } }) });

    layaSays('skip', 0.55);
    await extract();
    expect((await counters())['laya-mlx']).toEqual(tally({ observed: 2, decided: 1, abstained: 1, compared: 1, agreed: 1, bins: { 7: [1, 1], 5: [1, 1] } }));
  });

  it.each([
    { name: 'the chat call failed', arrange: () => mocks.chat.mockRejectedValue(new Error('synthetic provider failure')) },
    { name: 'the chat reply did not parse', arrange: () => mocks.chat.mockResolvedValue({ text: 'not json' }) },
    { name: 'the extraction model is disabled', arrange: () => installIs({ classifier: { providerId: 'none', model: null } }) },
  ])('asks no engine when $name: there is no chat answer to compare with', async ({ arrange }) => {
    arrange();
    jevSays('skip', 0.95);

    // The pattern fallback still stores the block the transcript carries.
    await expect(extract()).resolves.toMatchObject({ created: 1 });
    expect(enginesAsked()).toBe(0);
    expect(await counters()).toBeNull();
  });

  it('records every missing chat answer but reports the unassigned classifier only once', async () => {
    installIs({ classifier: { providerId: null, model: null } });
    for (let i = 0; i < 2; i++) await expect(extract()).resolves.toMatchObject({ created: 1 });
    expect(enginesAsked()).toBe(0);
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(gateLines()).toEqual([expect.stringContaining('no memory classifier is assigned')]);
    resetJevShadowCache();
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: GATE, lastAskedAt: null, observed: 0, engines: {}, lastChatSkip: 'classifier-unassigned', notAsked: { 'no-chat-answer': 2 } },
    ]);
  });

  it('keeps an acting abstention without inventing a comparison when chat fails', async () => {
    installIs({ mode: 'prefer' });
    mocks.chat.mockRejectedValue(new Error('synthetic provider failure'));
    await extract();
    expect(enginesAsked()).toBe(1);
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: GATE, abstained: 1, compared: 0, notAsked: {} },
    ]);
  });

  it('reads a stored mode it does not know as shadow, never as permission to skip', async () => {
    installIs({ mode: 'only' });
    jevSays('skip', 0.95);
    chatExtracts(preference);

    await expect(extract()).resolves.toMatchObject({ created: 1 });
    expect(mocks.chat).toHaveBeenCalledTimes(1);
  });
});

describe('prefer', () => {
  beforeEach(() => installIs({ mode: 'prefer' }));

  it('makes no provider call for a skip at its floor, stores nothing and logs one non-failure line', async () => {
    jevSays('skip', 0.6);

    await expect(extract()).resolves.toEqual({ created: 0, pendingApproval: 0, memories: [], pendingMemories: [], skipped: 'classifier-gate' });

    expect(mocks.chat).not.toHaveBeenCalled();
    // The transcript's own memory block is not stored either: a skip is the whole answer.
    expect(mocks.createMemory).not.toHaveBeenCalled();
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(gateLines()).toEqual([`🧠 Memory extraction skipped for agent ${agentId}: the decision classifier (jev) found only a routine report`]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    // Decided, and not compared: the chat model never answered.
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1 }) });
  });

  it.each([
    { name: 'a skip just below its floor', arrange: () => jevSays('skip', 0.59), row: { jev: tally({ observed: 1, abstained: 1 }) } },
    { name: 'extract', arrange: () => jevSays('extract', 0.5), row: { jev: tally({ observed: 1, decided: 1, compared: 1, agreed: 1, bins: { 5: [1, 1] } }) } },
    { name: 'an abstention', arrange: () => jevAbstains(), row: { jev: tally({ observed: 1, abstained: 1 }) } },
    { name: 'an engine that fails to answer', arrange: () => mocks.decide.mockResolvedValue({ ok: false, code: 'jev-timeout' }), row: { jev: tally({ observed: 1, unavailable: 1 }) } },
    { name: 'a fault in the engine', arrange: () => mocks.decide.mockRejectedValue(new Error('synthetic engine fault')), row: { jev: tally({ observed: 1, unavailable: 1 }) } },
  ])('runs the extraction on $name', async ({ arrange, row }) => {
    arrange();
    chatExtracts(preference);

    await expect(extract()).resolves.toMatchObject({ created: 1, pendingApproval: 0 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.decide.mock.invocationCallOrder[0]).toBeLessThan(mocks.chat.mock.invocationCallOrder[0]);
    expect(await counters()).toEqual(row);
  });

  it('asks the acting engine once and reuses its verdict for the comparison', async () => {
    jevSays('extract', 0.5);
    chatExtracts();

    await extract();

    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1, compared: 1, agreed: 0, bins: { 5: [1, 0] } }) });
  });

  it('never lets Laya-MLX skip an extraction: its verdict is only measured after the chat call', async () => {
    enginesReady({ jev: false, laya: true });
    layaSays('skip', 0.95);
    chatExtracts(preference);

    await expect(extract()).resolves.toMatchObject({ created: 1 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.laya).toHaveBeenCalledTimes(1);
    expect(mocks.chat.mock.invocationCallOrder[0]).toBeLessThan(mocks.laya.mock.invocationCallOrder[0]);
    expect(await counters()).toEqual({ 'laya-mlx': tally({ observed: 1, decided: 1, compared: 1, agreed: 0, bins: { 9: [1, 0] } }) });
  });

  it('asks no engine when the extraction model is disabled, since there is no call to avoid', async () => {
    installIs({ mode: 'prefer', classifier: { providerId: 'none', model: null } });
    jevSays('skip', 0.95);

    await expect(extract()).resolves.toMatchObject({ created: 1 });
    expect(enginesAsked()).toBe(0);
  });
});

describe('the premise', () => {
  const marker = 'synthetic-premise-marker';
  const rule = 'Fix the flaky sample test. From now on, never use fixed delays in tests.';

  it('puts the task description first, so a standing rule stated there reaches the classifier beside a routine report', async () => {
    jevSays('extract', 0.5);

    await extract({ task: { ...task, description: `  ${rule}  ` }, summary: 'Replaced the fixed delay with a wait. The sample test passes.' });

    expect(mocks.decide.mock.calls[0][0].premise)
      .toBe(premiseOf(rule, 'Replaced the fixed delay with a wait. The sample test passes.'));
  });

  it('uses the end of the output when the run left no closing report, and cuts only the output to fit the bound', async () => {
    const long = `${'Synthetic early transcript line.\n'.repeat(1200)}${marker} final lines of the run.`;
    jevSays('extract', 0.5);

    await extract({ summary: null, output: long, task: { ...task, description: rule } });

    const { premise } = mocks.decide.mock.calls[0][0];
    const head = premiseOf(rule, '');
    expect(long.length).toBeGreaterThan(MEMORY_GATE_PREMISE_MAX_CHARS * 2);
    expect(premise.length).toBeLessThanOrEqual(MEMORY_GATE_PREMISE_MAX_CHARS);
    // The description is whole; the report is the tail that fits beside it.
    expect(premise).toBe(`${head}${long.slice(-(MEMORY_GATE_PREMISE_MAX_CHARS - head.length)).trim()}`);
    expect(premise.endsWith(`${marker} final lines of the run.`)).toBe(true);
  });

  it.each(['shadow', 'prefer'])('does not ask the gate in %s when the task description is too long to send whole: the run is extracted', async (mode) => {
    installIs({ mode });
    jevSays('skip', 0.95);
    chatExtracts(preference);
    const description = `${rule} ${'x'.repeat(MEMORY_GATE_DESCRIPTION_MAX_CHARS)}`;

    await expect(extract({ task: { ...task, description } })).resolves.toMatchObject({ created: 1 });

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(enginesAsked()).toBe(0);
    expect(await counters()).toBeNull();
    expect((await readJevDecisionStats()).decisions[0].notAsked).toEqual({ 'input-over-limit': 1 });
  });

  it('asks about the longest description it accepts without cutting it', async () => {
    jevSays('extract', 0.5);
    const description = 'd'.repeat(MEMORY_GATE_DESCRIPTION_MAX_CHARS);

    await extract({ task: { ...task, description } });

    expect(mocks.decide.mock.calls[0][0].premise).toBe(premiseOf(description, summary));
  });

  it.each([
    { name: 'a blank report', summary: '   ' },
    { name: 'a report that is not text', summary: { text: 'synthetic' } },
    { name: 'a report that cannot be read', summary: async () => { throw new Error('synthetic record fault'); } },
  ])('falls back to the end of the output for $name', async ({ summary: report }) => {
    jevSays('extract', 0.5);
    await extract({ summary: report });
    expect(mocks.decide.mock.calls[0][0].premise).toBe(premiseOf(task.description, output));
  });

  it('labels a report that has no task description, keeps the bound and does not start inside a surrogate pair', () => {
    expect(memoryGatePremise({ summary: 'Synthetic report.', output: 'unused' })).toBe('Agent report:\nSynthetic report.');
    const room = MEMORY_GATE_PREMISE_MAX_CHARS - 'Agent report:\n'.length;
    const report = `${'a'.repeat(50)}\u{1F600}${'b'.repeat(room - 1)}`;
    expect(memoryGatePremise({ summary: report })).toBe(`Agent report:\n${'b'.repeat(room - 1)}`);
    expect(memoryGatePremise({ summary: null, output: 'c'.repeat(MEMORY_GATE_PREMISE_MAX_CHARS + 5) })).toHaveLength(MEMORY_GATE_PREMISE_MAX_CHARS);
    // Nothing to report on, or a description over its share: no premise, so the gate is not asked.
    expect(memoryGatePremise()).toBeNull();
    expect(memoryGatePremise({ description: 'd'.repeat(MEMORY_GATE_DESCRIPTION_MAX_CHARS + 1), summary: 'Synthetic report.' })).toBeNull();
  });

  it.each(['shadow', 'prefer'])('is never logged or counted in %s', async (mode) => {
    installIs({ mode });
    jevSays('skip', 0.9);
    chatExtracts(preference);

    await extract({ task: { ...task, description: `${marker} task description.` }, summary: `${marker} closing report.` });

    expect(mocks.decide.mock.calls[0][0].premise).toContain(`${marker} task description.`);
    expect(mocks.decide.mock.calls[0][0].premise).toContain(`${marker} closing report.`);
    expect(logged().join('\n')).not.toContain(marker);
    expect(await readFile(shadowFile, 'utf8')).not.toContain(marker);
  });
});
