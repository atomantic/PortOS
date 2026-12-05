import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js';
import { JEV_DECISIONS, jevHypotheses, jevTemplateHypotheses } from '../../lib/jevDecisions.js';
import { resetDecisionEngineStates } from '../../services/decisionEngines.js';
import { isInstanceFeatureEnabled } from '../../services/instanceFeatures.js';
import { decide, getJevStatus } from '../../services/jev.js';
import { getAdoptedJevHeadSlug } from '../../services/jevHeads.js';
import { getLayaStatus, scoreLayaQuestions } from '../../services/layaMlx.js';
import { runModelAbuseScan } from '../../services/modelAbuseGuard.js';
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js';
import decisionClassifierRoutes from './decisionClassifierRoutes.js';

// asyncHandler emits to errorEvents on every route failure; swallow it so the
// expected 400 below does not trip Node's unhandled 'error' event.
errorEvents.on('error', () => {});

vi.mock('../../lib/systemCapabilities.js', async (importOriginal) => ({ ...await importOriginal(), detectSystemCapabilities: vi.fn() }));
vi.mock('../../services/instanceFeatures.js', () => ({ isInstanceFeatureEnabled: vi.fn() }));
vi.mock('../../services/jev.js', () => ({ getJevStatus: vi.fn(), decide: vi.fn() }));
vi.mock('../../services/layaMlx.js', () => ({ getLayaStatus: vi.fn(), scoreLayaQuestions: vi.fn() }));
vi.mock('../../services/modelAbuseGuard.js', () => ({ runModelAbuseScan: vi.fn() }));
vi.mock('../../services/settings.js', () => ({ readSettingsStrict: vi.fn(), updateSettingsWith: vi.fn() }));
// Every cached-store write in this graph, the agreement counters among them: a decide call must make none.
const storeWrites = vi.hoisted(() => vi.fn());
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createCachedStore: (...args) => ({ ...actual.createCachedStore(...args), mutate: async (...write) => { storeWrites(...write); return null; } }) };
});
// The adopted head is read from the data root; a registered decision asked by id carries it to Jev.
vi.mock('../../services/jevHeads.js', () => ({ getAdoptedJevHeadSlug: vi.fn(async () => null) }));
// The screen lives in the untrusted-content ladder, whose chat-analysis half reaches the provider graph.
vi.mock('../../services/provider/providers.js', () => ({ getAllProviders: vi.fn(async () => ({ providers: [] })) }));

const makeApp = () => {
  const app = express();
  app.use(express.json());
  // Mounting under routes/localLlm.js is proven by lib/apiRouteParity.test.js, which resolves the client wrapper to this route.
  app.use('/api/local-llm', decisionClassifierRoutes);
  app.use(errorMiddleware);
  return app;
};
const read = (query = '') => request(makeApp()).get(`/api/local-llm/decision-classifiers${query}`);

const appleSilicon = (totalMemoryGb) => ({ platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb, cuda: { status: 'absent', gpus: [], maxVramGb: null } });

beforeEach(() => {
  vi.clearAllMocks();
  resetDecisionEngineStates();
  detectSystemCapabilities.mockResolvedValue(appleSilicon(64));
  isInstanceFeatureEnabled.mockResolvedValue(false);
  getJevStatus.mockResolvedValue({ ready: true, setupState: 'ready', runtimeIssue: null, port: 5566, expectedPackages: ['torch==0.0.0'] });
  getLayaStatus.mockResolvedValue({ supported: true, ready: false, installing: false, installError: null, repository: 'example/repository' });
  readSettingsStrict.mockResolvedValue({ corrupt: false, settings: {} });
});

describe('GET /api/local-llm/decision-classifiers', () => {
  it('returns the feature state, this machine’s recommendation and each engine with its reduced status', async () => {
    // Turned off by the operator: an engine being ready does not make a classifier available.
    const res = await read();
    expect(res.status).toBe(200);
    expect(isInstanceFeatureEnabled).toHaveBeenCalledWith('decision-classifiers');
    expect(getJevStatus).toHaveBeenCalledExactlyOnceWith({ reuseProbe: true });
    expect(getLayaStatus).toHaveBeenCalledTimes(1);
    expect(res.body.feature).toEqual({ id: 'decision-classifiers', enabled: false });
    expect(res.body.availability).toEqual({
      enabled: false, pin: 'auto', engines: { jev: 'ready', 'laya-mlx': 'not-installed', 'embedding-head': 'not-installed' }, active: false,
      profiles: {
        accurate: { available: false, measureOnly: false, engine: null, code: 'classifiers-disabled' },
        fast: { available: false, measureOnly: false, engine: null, code: 'classifiers-disabled' },
      },
      summary: { state: 'ready', engines: ['jev'] },
    });
    expect(res.body.recommendation).toMatchObject({
      machine: expect.stringContaining('64 GB RAM'),
      primary: 'jev',
      companion: 'laya-mlx',
      reason: expect.any(String),
      engines: [
        { id: 'jev', supported: true, recommended: true, reason: expect.any(String) },
        { id: 'laya-mlx', supported: true, recommended: true, reason: expect.any(String) },
        // No embeddings provider is configured, so it cannot run here.
        { id: 'embedding-head', supported: false, recommended: false, reason: expect.any(String) },
      ],
    });
    expect(res.body.engines).toEqual([
      expect.objectContaining({ id: 'jev', role: 'accurate', managePath: '/models/decision-classifiers/jev', status: { supported: true, ready: true, setupState: 'ready', issue: null } }),
      expect.objectContaining({ id: 'laya-mlx', role: 'fast', managePath: '/models/decision-classifiers/laya-mlx', status: { supported: true, ready: false, setupState: 'not-installed', issue: null } }),
      expect.objectContaining({
        id: 'embedding-head', role: 'trained', managePath: '/models/decision-classifiers/embedding-head',
        status: expect.objectContaining({ supported: true, ready: false, setupState: 'not-installed', issue: expect.objectContaining({ code: 'embedding-head-no-provider' }) }),
      }),
    ]);
    // The reduction is the contract: no port, package list or repository leaks from the raw status reads.
    expect(JSON.stringify(res.body)).not.toMatch(/5566|torch==|example\/repository/);
  });

  it('reports an enabled feature and recommends no engine on a host that fits neither', async () => {
    isInstanceFeatureEnabled.mockResolvedValue(true);
    detectSystemCapabilities.mockResolvedValue({ platform: 'linux', arch: 'x64', appleSilicon: false, totalMemoryGb: 16, cuda: { status: 'absent', gpus: [], maxVramGb: null } });
    getLayaStatus.mockResolvedValue({ supported: false, ready: false });
    const res = await read();
    expect(res.body.feature.enabled).toBe(true);
    expect(res.body.recommendation).toMatchObject({ primary: null, companion: null, reason: expect.stringContaining('chat provider') });
    expect(res.body.engines[1].status).toMatchObject({ supported: false, setupState: 'unsupported' });
  });

  it('carries a broken Jev runtime’s repair message', async () => {
    const runtimeIssue = { code: 'package-version-mismatch', message: 'Installed scorer package versions do not match the pinned runtime.', action: 'Repair jev to install the expected versions.' };
    getJevStatus.mockResolvedValue({ ready: false, setupState: 'incomplete', runtimeIssue });
    const res = await read();
    expect(res.body.engines[0].status).toEqual({ supported: true, ready: false, setupState: 'incomplete', issue: runtimeIssue });
  });

  it('carries the availability built from the same status reads, naming the missing condition for each state', async () => {
    isInstanceFeatureEnabled.mockResolvedValue(true);
    const jev = { ready: { ready: true, setupState: 'ready' }, 'not-installed': { ready: false, setupState: 'not-installed' }, 'needs-repair': { ready: false, setupState: 'incomplete' } };
    const laya = (ready, installing = false) => ({ supported: true, ready, installing, installError: null });
    const availability = async (jevStatus, layaStatus, pin) => {
      getJevStatus.mockResolvedValue(jevStatus);
      getLayaStatus.mockResolvedValue(layaStatus);
      readSettingsStrict.mockResolvedValue({ corrupt: false, settings: pin ? { decisionClassifiers: { engine: pin } } : {} });
      return (await read()).body.availability;
    };

    expect(await availability(jev.ready, laya(false))).toMatchObject({
      enabled: true, engines: { jev: 'ready', 'laya-mlx': 'not-installed' }, active: true,
      profiles: { accurate: { available: true, engine: 'jev', code: null }, fast: { available: true, engine: 'jev', code: null } },
      summary: { state: 'ready', engines: ['jev'] },
    });
    expect(await availability(jev['not-installed'], laya(false))).toMatchObject({
      active: false, profiles: { accurate: { available: false, code: 'classifiers-not-installed' } }, summary: { state: 'not-installed', engines: [] },
    });
    expect(await availability(jev['needs-repair'], laya(false))).toMatchObject({
      engines: { jev: 'needs-repair' }, active: false,
      profiles: { accurate: { available: false, code: 'classifiers-not-ready' } }, summary: { state: 'needs-repair', engines: ['jev'] },
    });
    expect(await availability(jev['not-installed'], laya(false, true))).toMatchObject({
      engines: { 'laya-mlx': 'installing' }, active: false,
      profiles: { fast: { available: false, code: 'classifiers-not-ready' } }, summary: { state: 'installing', engines: ['laya-mlx'] },
    });
    // Only Laya-MLX ready: the shipped decisions are compared in shadow and never answered.
    expect(await availability(jev['not-installed'], laya(true))).toMatchObject({
      active: true,
      profiles: { accurate: { available: false, measureOnly: true, engine: 'laya-mlx', code: 'classifiers-not-installed' }, fast: { available: true, engine: 'laya-mlx' } },
      summary: { state: 'measure-only', engines: ['laya-mlx'] },
    });
    expect(await availability(jev.ready, laya(true), 'laya-mlx')).toMatchObject({ pin: 'laya-mlx', summary: { state: 'measure-only', engines: ['laya-mlx'] } });
    // Each response read each engine's status exactly once: the availability reused those reads.
    expect(getJevStatus).toHaveBeenCalledTimes(6);
    expect(getLayaStatus).toHaveBeenCalledTimes(6);
  });

  it('keeps the other engine and the recommendation when one status read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getLayaStatus.mockRejectedValue(new Error('marker unreadable'));
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body.engines[0].status.setupState).toBe('ready');
    expect(res.body.engines[1].status).toEqual({ supported: null, ready: false, setupState: 'unknown', issue: { code: 'status-unavailable', message: 'Status could not be read.', action: null } });
    expect(res.body.availability.engines).toEqual({ jev: 'ready', 'laya-mlx': 'needs-repair', 'embedding-head': 'not-installed' });
    expect(res.body.recommendation.primary).toBe('jev');
  });

  it('refuses query parameters', async () => {
    const res = await read('?install=1');
    expect(res.status).toBe(400);
    expect(getJevStatus).not.toHaveBeenCalled();
  });
});

const route = '/api/local-llm/decision-classifiers/engine';
const choices = ['auto', 'jev', 'laya-mlx'];


describe('GET /api/local-llm/decision-classifiers/engine', () => {
  it('reports auto on an install that never set the pin', async () => {
    const res = await request(makeApp()).get(route);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine: 'auto', choices });
  });

  it('reports the stored pin, and auto for a stored value that is not an engine', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'laya-mlx' } } });
    expect((await request(makeApp()).get(route)).body).toEqual({ engine: 'laya-mlx', choices });
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'gpt' } } });
    expect((await request(makeApp()).get(route)).body).toEqual({ engine: 'auto', choices });
  });

  it('refuses to present unreadable settings as the default', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: true, settings: {} });
    const res = await request(makeApp()).get(route);
    expect(res.status).toBe(503);
    expect(res.body.engine).toBeUndefined();
  });
});

describe('PUT /api/local-llm/decision-classifiers/engine', () => {
  it.each(choices)('stores %s through the serialized settings writer, keeping the rest of the settings', async (engine) => {
    const current = { theme: 'dark', decisionClassifiers: { engine: 'jev', kept: true } };
    updateSettingsWith.mockImplementationOnce(async (updater) => updater(current));
    const res = await request(makeApp()).put(route).send({ engine });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine, choices });
    const [updater, options] = updateSettingsWith.mock.calls[0];
    expect(options).toEqual({ actor: 'user' });
    expect(updater(current)).toEqual({ theme: 'dark', decisionClassifiers: { engine, kept: true } });
    // A first write has no slice to spread.
    expect(updater({})).toEqual({ decisionClassifiers: { engine } });
  });

  it.each([
    ['an engine nobody ships', { engine: 'gpt' }],
    ['a missing engine', {}],
    ['an extra field', { engine: 'jev', minMargin: 0 }],
  ])('rejects %s without writing', async (_label, body) => {
    const res = await request(makeApp()).put(route).send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });
});

describe('POST /api/local-llm/decide', () => {
  const premise = 'Synthetic premise: the export button fails with a server error on every click.';
  const question = 'What kind of message is this?';
  const options = ['a bug report', 'a feature request'];
  const body = { premise, question, options };
  const hypotheses = [
    'For the question «What kind of message is this?», the correct answer about this text is: «a bug report».',
    'For the question «What kind of message is this?», the correct answer about this text is: «a feature request».',
  ];
  const ask = (payload = body) => request(makeApp()).post('/api/local-llm/decide').send(payload);
  const jevReady = { ready: true, setupState: 'ready' };
  const jevMissing = { ready: false, setupState: 'not-installed' };
  const laya = (ready, extra = {}) => ({ supported: true, ready, installing: false, installError: null, ...extra });
  const jevAnswer = (index, margin, confidence = 0.9) => ({ ok: true, choice: hypotheses[index], margin, confidence, abstained: false });
  const layaAnswer = (index, margin) => ({
    ok: true,
    answers: { decision: {
      ok: true, choice: options[index], abstained: false, margin,
      scores: options.map((option, position) => ({ option, probability: position === index ? (1 + margin) / 2 : (1 - margin) / 2 })),
    } },
  });
  const pin = (engine) => readSettingsStrict.mockResolvedValue({ corrupt: false, settings: { decisionClassifiers: { engine } } });

  beforeEach(() => {
    isInstanceFeatureEnabled.mockResolvedValue(true);
    getJevStatus.mockResolvedValue(jevReady);
    getLayaStatus.mockResolvedValue(laya(true));
    decide.mockResolvedValue(jevAnswer(0, 0.6));
    scoreLayaQuestions.mockResolvedValue(layaAnswer(1, 0.8));
    runModelAbuseScan.mockResolvedValue({ ok: true, safe: true });
  });

  it('answers an accurate request on Jev with the one reviewed sentence per option', async () => {
    const res = await ask();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, kind: 'decided', choice: 'a bug report', index: 0, margin: 0.6, confidence: 0.9, engine: 'jev' });
    expect(jevTemplateHypotheses('ad-hoc-choice', options, { question })).toEqual(hypotheses);
    expect(decide).toHaveBeenCalledExactlyOnceWith({ premise, options: hypotheses, head: null, minMargin: 0.25 });
    expect(scoreLayaQuestions).not.toHaveBeenCalled();
    // The route default: an operator's own text is not screened.
    expect(runModelAbuseScan).not.toHaveBeenCalled();
  });

  it('answers a fast request on Laya-MLX with the question and options as given, and on Jev when Laya-MLX is not installed', async () => {
    const fast = await ask({ ...body, profile: 'fast' });
    expect(fast.body).toMatchObject({ ok: true, kind: 'decided', choice: 'a feature request', index: 1, margin: 0.8, engine: 'laya-mlx' });
    expect(scoreLayaQuestions).toHaveBeenCalledExactlyOnceWith({
      premise, questions: [{ id: 'decision', instructions: question, options, minMargin: 0.5 }],
    });
    expect(decide).not.toHaveBeenCalled();

    resetDecisionEngineStates();
    getLayaStatus.mockResolvedValue(laya(false));
    const fallback = await ask({ ...body, profile: 'fast' });
    expect(fallback.body).toMatchObject({ kind: 'decided', choice: 'a bug report', engine: 'jev' });
    expect(scoreLayaQuestions).toHaveBeenCalledTimes(1);
  });

  it('returns an abstention with no choice, and holds a verdict under the caller’s raised floor as an abstention', async () => {
    decide.mockResolvedValueOnce({ ok: true, choice: null, margin: 0.1, confidence: 0.5, abstained: true });
    expect((await ask()).body).toEqual({ ok: true, kind: 'abstained', choice: null, index: null, margin: 0.1, confidence: null, engine: 'jev' });

    decide.mockResolvedValueOnce(jevAnswer(0, 0.6));
    const raised = await ask({ ...body, minMargin: 0.7 });
    expect(raised.body).toMatchObject({ kind: 'abstained', choice: null, index: null, margin: 0.6 });
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: 0.7 }));

    // A caller cannot lower the template's floor.
    await ask({ ...body, minMargin: 0 });
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: 0.25 }));
  });

  it.each([
    ['the feature is off', () => isInstanceFeatureEnabled.mockResolvedValue(false), 'accurate', 'classifiers-disabled'],
    ['no engine is installed', () => { getJevStatus.mockResolvedValue(jevMissing); getLayaStatus.mockResolvedValue(laya(false)); }, 'fast', 'classifiers-not-installed'],
    ['the engine needs repair', () => { getJevStatus.mockResolvedValue({ ready: false, setupState: 'incomplete' }); getLayaStatus.mockResolvedValue(laya(false)); }, 'accurate', 'classifiers-not-ready'],
    ['the engine is installing', () => { getJevStatus.mockResolvedValue(jevMissing); getLayaStatus.mockResolvedValue(laya(false, { installing: true })); }, 'fast', 'classifiers-not-ready'],
    // Laya-MLX never answers an accurate request, alone on the machine or pinned.
    ['only Laya-MLX is ready and the request is accurate', () => getJevStatus.mockResolvedValue(jevMissing), 'accurate', 'classifiers-not-installed'],
    ['Laya-MLX is pinned and the request is accurate', () => pin('laya-mlx'), 'accurate', 'classifiers-not-installed'],
  ])('refuses with 503 and the missing condition when %s, asking no engine and no guard', async (_label, arrange, profile, code) => {
    arrange();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await ask({ ...body, profile, untrusted: true });
    expect([res.status, res.body.code]).toEqual([503, code]);
    expect(res.body.choice).toBeUndefined();
    // A handled state, not a fault: nothing for an operator to investigate.
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
    expect(decide).not.toHaveBeenCalled();
    expect(scoreLayaQuestions).not.toHaveBeenCalled();
    expect(runModelAbuseScan).not.toHaveBeenCalled();
  });

  it('honours the engine pin on a fast request', async () => {
    pin('jev');
    expect((await ask({ ...body, profile: 'fast' })).body).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(scoreLayaQuestions).not.toHaveBeenCalled();

    pin('laya-mlx');
    expect((await ask({ ...body, profile: 'fast' })).body).toMatchObject({ kind: 'decided', engine: 'laya-mlx' });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('screens an untrusted premise first and never scores a flagged or unscreenable one', async () => {
    const untrusted = { ...body, untrusted: true };
    const passed = await ask(untrusted);
    expect(passed.body).toMatchObject({ kind: 'decided', engine: 'jev' });
    // The premise alone is screened, at the install-wide default threshold with the classifier required.
    expect(runModelAbuseScan).toHaveBeenCalledExactlyOnceWith({ content: premise, minBenignScore: 0.9 });
    expect(runModelAbuseScan.mock.invocationCallOrder[0]).toBeLessThan(decide.mock.invocationCallOrder[0]);

    vi.clearAllMocks();
    runModelAbuseScan.mockResolvedValue({ ok: true, safe: false, code: 'security-guard-deterministic-findings' });
    const blocked = await ask(untrusted);
    expect([blocked.status, blocked.body.code]).toEqual([422, 'decide-content-blocked']);

    runModelAbuseScan.mockResolvedValue({ ok: false, safe: false, code: 'security-guard-not-ready' });
    const notReady = await ask(untrusted);
    expect([notReady.status, notReady.body.code]).toEqual([503, 'decide-screening-unavailable']);

    readSettingsStrict.mockResolvedValue({ corrupt: false, settings: { untrustedContent: { defaults: { minBenignScore: 2 } } } });
    const invalidPolicy = await ask(untrusted);
    expect([invalidPolicy.status, invalidPolicy.body.code]).toEqual([503, 'decide-screening-unavailable']);

    expect(decide).not.toHaveBeenCalled();
    expect(scoreLayaQuestions).not.toHaveBeenCalled();
  });

  it('applies an operator-raised default threshold to the screen', async () => {
    readSettingsStrict.mockResolvedValue({ corrupt: false, settings: { untrustedContent: { defaults: { minBenignScore: 0.97, classifierMode: 'optional' } } } });
    await ask({ ...body, untrusted: true });
    // `classifierMode` is not passed: with no ingress channel the classifier is always required.
    expect(runModelAbuseScan).toHaveBeenCalledExactlyOnceWith({ content: premise, minBenignScore: 0.97 });
  });

  it('refuses a question too long for the Jev sentence when Jev would answer, and leaves it to Laya-MLX when Laya-MLX would', async () => {
    const long = { ...body, question: `${'Which of these fits the text best? '.repeat(14)}Choose one.` };
    const refused = await ask(long);
    expect([refused.status, refused.body.code]).toEqual([400, 'decide-wording-too-long']);
    expect(decide).not.toHaveBeenCalled();

    const fast = await ask({ ...long, profile: 'fast' });
    expect(fast.body).toMatchObject({ kind: 'decided', engine: 'laya-mlx' });
    expect(decide).not.toHaveBeenCalled();
  });

  it('reports an engine that fails the call with its own code and no answer', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    decide.mockResolvedValueOnce({ ok: false, code: 'jev-timeout' });
    const res = await ask();
    expect([res.status, res.body.code]).toEqual([504, 'jev-timeout']);
    expect(res.body.choice).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('POST /api/local-llm/decide'), expect.anything());
    stderr.mockRestore();
  });

  it.each([
    ['a missing premise', { question, options }],
    ['a blank premise', { ...body, premise: '   ' }],
    ['a premise over 32,000 characters', { ...body, premise: 'x'.repeat(32_001) }],
    ['a question over 1,000 characters', { ...body, question: 'x'.repeat(1_001) }],
    ['one option', { ...body, options: ['only'] }],
    ['thirteen options', { ...body, options: Array.from({ length: 13 }, (_unused, index) => `option ${index}`) }],
    ['a repeated option', { ...body, options: ['same', 'same '] }],
    ['an option over 200 characters', { ...body, options: ['x'.repeat(201), 'short'] }],
    ['a profile nobody ships', { ...body, profile: 'cheap' }],
    ['a margin above 1', { ...body, minMargin: 1.5 }],
    ['an unknown field', { ...body, engine: 'laya-mlx' }],
    ['a caller-supplied hypothesis', { ...body, hypotheses }],
  ])('rejects %s with 400 before any engine status is read', async (_label, payload) => {
    const res = await ask(payload);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(getJevStatus).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(scoreLayaQuestions).not.toHaveBeenCalled();
  });

  it('writes neither the premise nor the options to a log on any outcome', async () => {
    const logs = ['log', 'warn', 'error'].map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    await ask();
    decide.mockResolvedValueOnce({ ok: false, code: 'jev-response-invalid' });
    await ask();
    runModelAbuseScan.mockResolvedValueOnce({ ok: true, safe: false });
    await ask({ ...body, untrusted: true });
    const written = logs.flatMap((spy) => spy.mock.calls).flat().join('\n');
    for (const secret of [premise, question, ...options]) expect(written).not.toContain(secret);
    // Nor is an ad-hoc call counted.
    expect(storeWrites).not.toHaveBeenCalled();
    logs.forEach((spy) => spy.mockRestore());
  });

  describe('a registered own-text decision asked by id', () => {
    const decisionId = 'brain-destination';
    const note = 'Synthetic note: draft the launch checklist for the garden shed build.';
    const registered = jevHypotheses(decisionId);
    const values = JEV_DECISIONS[decisionId].options.map((option) => option.value);
    const settings = (decisionClassifiers) => readSettingsStrict.mockResolvedValue({ corrupt: false, settings: { decisionClassifiers } });
    const prefer = (extra = {}) => settings({ modes: { [decisionId]: 'prefer' }, ...extra });
    const says = (value, margin = 0.6) => decide.mockResolvedValue({ ok: true, choice: registered[values.indexOf(value)], margin, confidence: 0.9, abstained: false });
    const askById = (extra = {}) => ask({ premise: note, decisionId, ...extra });

    beforeEach(() => {
      prefer();
      says('projects');
    });

    it('answers through the decision’s own router: its registered wording, adopted head and floor', async () => {
      getAdoptedJevHeadSlug.mockResolvedValueOnce('adopted-head');
      const res = await askById();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, kind: 'decided', choice: 'projects', index: values.indexOf('projects'), margin: 0.6, confidence: 0.9, engine: 'jev' });
      expect(decide).toHaveBeenCalledExactlyOnceWith({ premise: note, options: registered, head: 'adopted-head', minMargin: JEV_DECISIONS[decisionId].minMargin });
      expect(getAdoptedJevHeadSlug).toHaveBeenCalledWith(decisionId);
      // An accurate decision the caller acts on: Laya-MLX is ready here and is not asked.
      expect(scoreLayaQuestions).not.toHaveBeenCalled();
      expect(runModelAbuseScan).not.toHaveBeenCalled();
    });

    it.each([
      ['shadow, the default', {}],
      ['shadow, stored', { modes: { [decisionId]: 'shadow' } }],
      ['disabled', { modes: { [decisionId]: 'disabled' } }],
      ['prefer on another decision only', { modes: { 'importer-content-type': 'prefer' } }],
    ])('refuses with 409 and asks no engine and no guard while the stored mode is %s', async (_label, slice) => {
      settings(slice);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await askById({ untrusted: true });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'decide-decision-not-preferred', error: expect.stringMatching(/its mode is Shadow or Disabled/) });
      expect(res.body.choice).toBeUndefined();
      expect(decide).not.toHaveBeenCalled();
      expect(scoreLayaQuestions).not.toHaveBeenCalled();
      expect(runModelAbuseScan).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      stderr.mockRestore();
    });

    it('refuses when the settings cannot be read, never reading that as prefer', async () => {
      readSettingsStrict.mockResolvedValue({ corrupt: true, settings: {} });
      const res = await askById();
      expect(res.status).toBe(409);
      expect(decide).not.toHaveBeenCalled();
    });

    it.each([
      ['the feature is off', () => isInstanceFeatureEnabled.mockResolvedValue(false), 'classifiers-disabled'],
      ['Jev is not installed and Laya-MLX is ready', () => getJevStatus.mockResolvedValue(jevMissing), 'classifiers-not-installed'],
      ['Jev needs repair', () => getJevStatus.mockResolvedValue({ ready: false, setupState: 'incomplete' }), 'classifiers-not-ready'],
      ['the engine pin is Laya-MLX', () => prefer({ engine: 'laya-mlx' }), 'classifiers-not-installed'],
    ])('names the missing condition from the availability read, even in prefer, when %s', async (_label, arrange, code) => {
      arrange();
      const res = await askById();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code });
      expect(decide).not.toHaveBeenCalled();
      // Laya-MLX is never handed an accurate decision to answer.
      expect(scoreLayaQuestions).not.toHaveBeenCalled();
    });

    it('holds the decision’s floor, lets the caller raise it and never lower it', async () => {
      says('projects', 0.2);
      expect((await askById({ minMargin: 0 })).body).toEqual({ ok: true, kind: 'abstained', choice: null, index: null, margin: 0.2, confidence: null, engine: 'jev' });
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: JEV_DECISIONS[decisionId].minMargin }));

      says('projects', 0.6);
      expect((await askById({ minMargin: 0.7 })).body).toMatchObject({ kind: 'abstained', choice: null, margin: 0.6 });
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: 0.7 }));

      decide.mockResolvedValue({ ok: true, choice: null, margin: 0.05, confidence: null, abstained: true });
      expect((await askById()).body).toMatchObject({ ok: true, kind: 'abstained', choice: null });
    });

    it('screens outside text first and scores nothing the guard flagged or could not screen', async () => {
      const order = [];
      runModelAbuseScan.mockImplementation(async () => { order.push('guard'); return { ok: true, safe: true }; });
      decide.mockImplementation(async () => { order.push('engine'); return { ok: true, choice: registered[0], margin: 0.6, confidence: 0.9, abstained: false }; });
      expect((await askById({ untrusted: true })).status).toBe(200);
      expect(order).toEqual(['guard', 'engine']);
      expect(runModelAbuseScan).toHaveBeenCalledExactlyOnceWith({ content: note, minBenignScore: expect.any(Number) });

      decide.mockClear();
      runModelAbuseScan.mockResolvedValue({ ok: true, safe: false });
      expect((await askById({ untrusted: true })).body).toMatchObject({ code: 'decide-content-blocked' });
      runModelAbuseScan.mockResolvedValue({ ok: false, code: 'guard-not-installed' });
      expect((await askById({ untrusted: true })).body).toMatchObject({ code: 'decide-screening-unavailable' });
      expect(decide).not.toHaveBeenCalled();
    });

    // The failure classifier's integration screens the tail before scoring it (`agent/agentFailureClass.js`),
    // so asking the same decision here cannot skip that screen by calling the text trusted.
    describe('a decision whose integration screens its premise', () => {
      const screened = 'agent-failure-class';
      const tail = 'Synthetic tail: the deploy script asks for a passphrase nobody supplied. Stopping here.';
      const hypothesesOf = (id) => jevHypotheses(id);
      const askScreened = (extra = {}) => ask({ premise: tail, decisionId: screened, ...extra });

      beforeEach(() => {
        settings({ modes: { [screened]: 'prefer', 'memory-worth-extracting': 'prefer' } });
        decide.mockResolvedValue({ ok: true, choice: hypothesesOf(screened)[1], margin: 0.6, confidence: 0.9, abstained: false });
      });

      it.each([
        ['untrusted left at the route default', {}],
        ['untrusted set to false', { untrusted: false }],
      ])('asks the guard before the engine with %s', async (_label, extra) => {
        const order = [];
        runModelAbuseScan.mockImplementation(async () => { order.push('guard'); return { ok: true, safe: true }; });
        decide.mockImplementation(async () => { order.push('engine'); return { ok: true, choice: hypothesesOf(screened)[1], margin: 0.6, confidence: 0.9, abstained: false }; });
        const res = await askScreened(extra);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ kind: 'decided', choice: 'needs-human' });
        expect(order).toEqual(['guard', 'engine']);
        expect(runModelAbuseScan).toHaveBeenCalledExactlyOnceWith({ content: tail, minBenignScore: expect.any(Number) });
      });

      it('refuses a flagged or unscreenable premise unscored, even with untrusted set to false', async () => {
        runModelAbuseScan.mockResolvedValue({ ok: true, safe: false });
        expect((await askScreened({ untrusted: false })).body).toMatchObject({ code: 'decide-content-blocked' });
        runModelAbuseScan.mockResolvedValue({ ok: false, code: 'guard-not-installed' });
        expect((await askScreened({ untrusted: false })).body).toMatchObject({ code: 'decide-screening-unavailable' });
        expect(decide).not.toHaveBeenCalled();
      });

      it('holds the mode before the screen: in shadow nothing is screened or scored', async () => {
        settings({ modes: { [screened]: 'shadow' } });
        expect((await askScreened({ untrusted: false })).body).toMatchObject({ code: 'decide-decision-not-preferred' });
        expect(runModelAbuseScan).not.toHaveBeenCalled();
        expect(decide).not.toHaveBeenCalled();
      });

      it('leaves an unmarked decision unscreened when the caller calls the text trusted', async () => {
        const unmarked = 'memory-worth-extracting';
        decide.mockResolvedValue({ ok: true, choice: hypothesesOf(unmarked)[0], margin: 0.9, confidence: 0.9, abstained: false });
        const res = await ask({ premise: tail, decisionId: unmarked, untrusted: false });
        expect(res.status).toBe(200);
        expect(runModelAbuseScan).not.toHaveBeenCalled();
        expect(decide).toHaveBeenCalledTimes(1);
      });
    });

    it('reports an engine fault as a fault and never writes the agreement counters or the note to a log', async () => {
      const logs = ['log', 'warn', 'error'].map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      await askById();
      decide.mockResolvedValueOnce({ ok: false, code: 'jev-timeout' });
      const res = await askById();
      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({ code: 'jev-timeout' });
      expect(storeWrites).not.toHaveBeenCalled();
      expect(logs.flatMap((spy) => spy.mock.calls).flat().join('\n')).not.toContain(note);
      logs.forEach((spy) => spy.mockRestore());
    });

    it.each([
      ['a decision over an ingress source', { premise: note, decisionId: 'message-triage' }],
      ['the ad-hoc template id', { premise: note, decisionId: 'ad-hoc-choice' }],
      ['an id nobody registered', { premise: note, decisionId: 'constructor' }],
      ['a question beside the id', { premise: note, decisionId, question }],
      ['options beside the id', { premise: note, decisionId, options }],
      ['a profile beside the id', { premise: note, decisionId, profile: 'fast' }],
      ['neither a question nor an id', { premise: note }],
    ])('rejects %s with 400', async (_label, payload) => {
      const res = await ask(payload);
      expect(res.status).toBe(400);
      expect(decide).not.toHaveBeenCalled();
      expect(scoreLayaQuestions).not.toHaveBeenCalled();
    });
  });
});
