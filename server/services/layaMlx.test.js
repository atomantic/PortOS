import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promisify } from 'node:util';
const mocks = vi.hoisted(() => ({
  exec: vi.fn(), enabled: vi.fn(), supported: vi.fn(), exists: vi.fn(), read: vi.fn(), installLocked: vi.fn(),
  download: vi.fn(), mkdtemp: vi.fn(), remove: vi.fn().mockResolvedValue(), unlink: vi.fn().mockResolvedValue(),
  request: vi.fn(), stop: vi.fn(), resident: vi.fn(), busy: vi.fn(),
}));
const staging = '/example/data/python/laya-mlx/runtime-test';
const archive = `${staging}/laya-mlx.zip`;
vi.mock('../lib/childProcess.js', () => ({ execFile: Object.assign(() => {}, { [promisify.custom]: mocks.exec }) }));
vi.mock('../lib/pythonSetup.js', () => ({ detectVenvBasePythonSync: () => '/example/python3', installLockedRuntime: mocks.installLocked }));
vi.mock('../lib/downloadPreflight.js', () => ({ streamResumableDownload: mocks.download }));
vi.mock('../lib/platform.js', () => ({ isAppleSilicon: mocks.supported }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.enabled }));
// The worker's own lifecycle is covered in layaMlxWorker.test.js; here it is the boundary.
vi.mock('./layaMlxWorker.js', () => ({
  requestLayaWorker: mocks.request, stopLayaWorker: mocks.stop, isLayaWorkerResident: mocks.resident, isLayaWorkerBusy: mocks.busy,
}));
vi.mock('node:fs', () => ({ existsSync: mocks.exists }));
vi.mock('node:fs/promises', () => ({
  readFile: mocks.read, mkdir: vi.fn().mockResolvedValue(), mkdtemp: mocks.mkdtemp,
  writeFile: vi.fn().mockResolvedValue(), rename: vi.fn().mockResolvedValue(), unlink: mocks.unlink, rm: mocks.remove,
}));
import { layaMlxEvents } from './layaMlxEvents.js';
import { LAYA_MLX } from '../lib/layaMlx.js';
import { getLayaStatus, installLaya, scoreLaya, scoreLayaQuestions } from './layaMlx.js';
const input = { premise: 'The invoice was paid twice.', instructions: 'Choose a department.', options: ['billing', 'sales'], minMargin: 0.15 };
const decisionAnswer = { type: 'choice', choice: 'billing', probabilities: { billing: 0.9, sales: 0.1 }, confidence: 0.53 };
const output = { answers: { decision: decisionAnswer } };
const replies = (reply) => mocks.request.mockResolvedValueOnce({ ok: true, reply: { id: '1', ...reply } });
const notifications = vi.fn();
afterEach(() => layaMlxEvents.removeAllListeners());
beforeEach(() => {
  vi.clearAllMocks();
  layaMlxEvents.on('updated', notifications);
  // Manual scoring is an explicit action: the decision-classifiers feature gates automated integrations only.
  mocks.enabled.mockResolvedValue(false);
  mocks.supported.mockReturnValue(true);
  mocks.exists.mockReturnValue(true);
  mocks.read.mockResolvedValue(JSON.stringify(LAYA_MLX));
  mocks.resident.mockReturnValue(false);
  mocks.busy.mockReturnValue(false);
  mocks.stop.mockReturnValue(false);
  mocks.request.mockResolvedValue({ ok: true, reply: { id: '1', ...output } });
  mocks.download.mockResolvedValue(undefined);
  mocks.mkdtemp.mockResolvedValue(staging);
  mocks.installLocked.mockReturnValue({ promise: Promise.resolve({ ok: true, code: 0 }), kill: vi.fn() });
  mocks.exec.mockResolvedValue({ stdout: '' });
});
describe('Laya manual scoring workflow', () => {
  it('observes installation without starting Python and rejects unsupported installs', async () => {
    expect(await getLayaStatus()).toMatchObject({ ready: true, supported: true, resident: false, scoring: false });
    mocks.resident.mockReturnValue(true);
    expect(await getLayaStatus()).toMatchObject({ resident: true });
    mocks.supported.mockReturnValue(false);
    expect(await installLaya()).toEqual({ ok: false, code: 'laya-unsupported' });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();
  });
  it('distinguishes missing installation from existing artifacts that need repair', async () => {
    mocks.read.mockRejectedValue(new Error('No marker'));
    mocks.exists.mockReturnValue(false);
    expect(await getLayaStatus()).toMatchObject({ supported: true, ready: false, incomplete: false });
    mocks.exists.mockImplementation(path => path.endsWith('model'));
    expect(await getLayaStatus()).toMatchObject({ supported: true, ready: false, incomplete: true });
    expect(mocks.exec).not.toHaveBeenCalled();
  });
  it('says so in status when this server does not own the install sidecars', async () => {
    expect(await getLayaStatus()).not.toHaveProperty('available');
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    expect(await getLayaStatus()).toMatchObject({ available: false, reason: expect.stringContaining('isolated server') });
    vi.unstubAllEnvs();
  });
  it('validates requests before reaching the worker and scores without consulting the instance feature', async () => {
    expect(await scoreLaya({ ...input, options: ['same', 'same'] })).toMatchObject({ code: 'laya-request-invalid' });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();
    expect(await scoreLaya(input)).toMatchObject({ ok: true, choice: 'billing' });
    expect(mocks.enabled).not.toHaveBeenCalled();
  });
  it('keeps the manual result shape and sends the premise only as a worker request', async () => {
    const signal = new AbortController().signal;
    const result = await scoreLaya(input, signal);
    expect(result).toEqual({
      ok: true, classifier: 'laya-mlx', choice: 'billing', abstained: false, margin: expect.closeTo(0.8),
      entropyConfidence: 0.53, scores: [{ option: 'billing', probability: 0.9 }, { option: 'sales', probability: 0.1 }],
      elapsedMs: expect.any(Number),
    });
    const [resolveTarget, payload, options] = mocks.request.mock.calls[0];
    // The floor is applied here, not sent: the worker protocol carries no margin.
    expect(payload).toEqual({ premise: input.premise, questions: [{ id: 'decision', instructions: input.instructions, options: input.options }] });
    expect(options).toEqual({ signal });
    vi.stubEnv('GH_TOKEN', 'test-secret');
    const target = await resolveTarget();
    expect(target).toMatchObject({ ok: true, command: expect.stringMatching(/laya-mlx\/venv\/bin\/python3$/) });
    expect(target.args).toEqual([expect.stringMatching(/run_laya_mlx\.py$/), 'serve', expect.stringMatching(/laya-mlx\/model$/)]);
    expect(JSON.stringify(target.args)).not.toContain(input.premise);
    expect(target.options.env).toMatchObject({ HF_HUB_OFFLINE: '1', PYTHONNOUSERSITE: '1' });
    expect(target.options.env.GH_TOKEN).toBeUndefined();
    vi.unstubAllEnvs();
  });
  it('tells the worker why the runtime cannot start: unsupported, or not installed', async () => {
    await scoreLaya(input);
    const [resolveTarget] = mocks.request.mock.calls[0];
    mocks.supported.mockReturnValue(false);
    expect(await resolveTarget()).toEqual({ ok: false, code: 'laya-unsupported' });
    mocks.supported.mockReturnValue(true);
    mocks.exists.mockReturnValue(false);
    expect(await resolveTarget()).toEqual({ ok: false, code: 'laya-not-ready' });
  });
  it('passes worker failures through as codes and never trusts an unknown code from the reply', async () => {
    for (const code of ['laya-unavailable', 'laya-start-failed', 'laya-timeout', 'laya-scoring-failed', 'laya-cancelled', 'laya-queue-full']) {
      mocks.request.mockResolvedValueOnce({ ok: false, code });
      expect(await scoreLaya(input)).toMatchObject({ ok: false, code });
    }
    replies({ code: 'laya-scoring-failed' });
    expect(await scoreLaya(input)).toEqual({ ok: false, code: 'laya-scoring-failed' });
    replies({ code: 'Traceback with a private premise' });
    expect(await scoreLaya(input)).toEqual({ ok: false, code: 'laya-response-invalid' });
    replies({});
    expect(await scoreLaya(input)).toEqual({ ok: false, code: 'laya-response-invalid' });
  });
  it('rejects malformed probabilities and propagates context rejection without private output', async () => {
    for (const answer of [{ ...decisionAnswer, probabilities: { billing: 1.2, sales: -0.2 } }, { ...decisionAnswer, choice: 'other' }, undefined]) {
      replies({ answers: { decision: answer } });
      expect(await scoreLaya(input)).toMatchObject({ code: 'laya-response-invalid' });
    }
    replies({ answers: { decision: { code: 'laya-context-too-long' } } });
    expect(await scoreLaya(input)).toEqual({ ok: false, code: 'laya-context-too-long' });
  });
  it('abstains on low margins and ties, including when the requested floor is zero', async () => {
    expect(await scoreLaya({ ...input, minMargin: 0.9 })).toMatchObject({ ok: true, abstained: true, choice: null });
    replies({ answers: { decision: { ...decisionAnswer, probabilities: { billing: 0.5, sales: 0.5 } } } });
    expect(await scoreLaya({ ...input, minMargin: 0 })).toMatchObject({ ok: true, abstained: true, choice: null });
  });
  it('answers several questions about one premise in one worker round trip, refusing only the one that does not fit', async () => {
    const priority = { type: 'choice', choice: 'low', probabilities: { high: 0.1, low: 0.9 }, confidence: 0.5 };
    replies({ answers: { action: decisionAnswer, priority, wordy: { code: 'laya-context-too-long' } } });
    const result = await scoreLayaQuestions({ premise: input.premise, questions: [
      { id: 'action', instructions: 'Choose a department.', options: ['billing', 'sales'], minMargin: 0.5 },
      { id: 'priority', instructions: 'How urgent?', options: ['high', 'low'], minMargin: 0.95 },
      { id: 'wordy', instructions: 'Choose.', options: ['one', 'two'] },
    ] });
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.request.mock.calls[0][1].questions.map(question => question.id)).toEqual(['action', 'priority', 'wordy']);
    expect(result).toMatchObject({ ok: true, elapsedMs: expect.any(Number), answers: {
      action: { ok: true, choice: 'billing', abstained: false },
      // Each question keeps its own floor.
      priority: { ok: true, choice: null, abstained: true },
      wordy: { ok: false, code: 'laya-context-too-long' },
    } });
    // Ungated: the automated callers own the feature check.
    expect(mocks.enabled).not.toHaveBeenCalled();
    expect(await scoreLayaQuestions({ premise: 'p', questions: [] })).toEqual({ ok: false, code: 'laya-request-invalid' });
    expect(await scoreLayaQuestions({ premise: 'p', questions: [{ id: 'a', instructions: 'q', options: ['x', 'y'] }, { id: 'a', instructions: 'q', options: ['x', 'y'] }] }))
      .toEqual({ ok: false, code: 'laya-request-invalid' });
  });
  it('reports laya-busy only while an install runs, and stops the resident worker before reinstalling', async () => {
    mocks.busy.mockReturnValue(true);
    let finish;
    mocks.download.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    // A queued or in-flight score no longer refuses an install.
    expect(await installLaya()).toEqual({ ok: true, installing: true });
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(await scoreLaya(input)).toEqual({ ok: false, code: 'laya-busy' });
    expect(mocks.request).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish();
    await vi.waitFor(async () => expect((await getLayaStatus()).installing).toBe(false));
    expect(await scoreLaya(input)).toMatchObject({ ok: true });
  });
});

it('installs only on request, pins runtime and weights, and reports bounded setup failures', async () => {
  expect(await installLaya()).toEqual({ ok: true, installing: true });
  await vi.waitFor(async () => expect((await getLayaStatus()).installing).toBe(false));
  expect(notifications).toHaveBeenLastCalledWith({});
  expect(notifications).toHaveBeenCalledTimes(6);
  expect(LAYA_MLX.runtimeArchiveSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(mocks.download).toHaveBeenCalledWith(expect.objectContaining({
    url: `https://codeload.github.com/mizorewww/laya-mlx/zip/${LAYA_MLX.runtimeRevision}`,
    destPath: archive,
    expectedSha256: LAYA_MLX.runtimeArchiveSha256,
  }));
  expect(mocks.installLocked).toHaveBeenCalledWith(expect.stringMatching(/venv\/bin\/python3$/), 'laya-mlx', expect.any(Function), expect.objectContaining({
    preferUv: true,
    sourceInstalls: [['install', '--force-reinstall', '--no-index', '--no-deps', '--no-build-isolation', archive]],
  }));
  expect(mocks.remove).toHaveBeenCalledWith(staging, { recursive: true, force: true });
  expect(mocks.exec.mock.calls.some(([, args]) => args.includes('pip'))).toBe(false);
  expect(mocks.exec.mock.calls.some(([, args]) => args.includes(LAYA_MLX.revision) && args.includes(LAYA_MLX.repository))).toBe(true);
  notifications.mockClear();
  mocks.exec.mockRejectedValueOnce(new Error('private Python diagnostic'));
  await installLaya();
  await vi.waitFor(async () => expect(await getLayaStatus()).toMatchObject({ installing: false, installError: 'laya-install-python-failed' }));
  expect(notifications).toHaveBeenCalledTimes(3);
  expect(notifications).toHaveBeenLastCalledWith({});
});

it('logs the failed stage with the signal that killed it, and nothing from the error text', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  // The venv, the locked runtime and the archive succeed; the model download's interpreter crashes.
  mocks.exec.mockImplementation((_file, args) => (args.includes(LAYA_MLX.repository)
    ? Promise.reject(Object.assign(new Error('Command failed: /example/private/python3 secret-argv'), { signal: 'SIGSEGV', code: null }))
    : Promise.resolve({ stdout: '' })));
  await installLaya();
  await vi.waitFor(async () => expect(await getLayaStatus()).toMatchObject({ installing: false, installError: 'laya-install-model-failed' }));
  expect(logged).toHaveBeenCalledExactlyOnceWith('❌ Laya-MLX install failed at the model stage (signal SIGSEGV)');
  logged.mockRestore();
});

it('stops before downloading weights when the locked runtime install fails', async () => {
  mocks.installLocked.mockReturnValue({ promise: Promise.resolve({ ok: false, code: 1 }), kill: vi.fn() });
  await installLaya();
  await vi.waitFor(async () => expect(await getLayaStatus()).toMatchObject({ installing: false, installError: 'laya-install-runtime-failed' }));
  expect(mocks.exec.mock.calls.some(([, args]) => args.includes(LAYA_MLX.repository))).toBe(false);
  expect(mocks.remove).toHaveBeenCalledWith(staging, { recursive: true, force: true });
});

it('preserves the existing runtime and skips package installation and weights on a digest mismatch', async () => {
  mocks.download.mockRejectedValueOnce(Object.assign(new Error('SHA-256 mismatch'), { code: 'DOWNLOAD_HASH_MISMATCH' }));
  await installLaya();
  await vi.waitFor(async () => expect(await getLayaStatus()).toMatchObject({ installing: false, installError: 'laya-install-runtime-failed' }));
  expect(mocks.exec).toHaveBeenCalledExactlyOnceWith('/example/python3', ['-c', expect.any(String)], expect.any(Object));
  expect(mocks.unlink).not.toHaveBeenCalled();
  expect(mocks.installLocked).not.toHaveBeenCalled();
  expect(mocks.remove).toHaveBeenCalledWith(staging, { recursive: true, force: true });
});
