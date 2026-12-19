import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODEL_ABUSE_GUARD_CANDIDATE,
  MODEL_ABUSE_GUARD_CANDIDATE_FILES,
  MODEL_ABUSE_GUARD_PYTHON_PACKAGES,
} from '../lib/modelAbuseGuard.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-guard-candidate-') }));
afterAll(cleanupTempDataRoots);

const mock = vi.hoisted(() => ({
  // File name → size the model directory reports. The pinned weights are over a gigabyte, so sizes are doubled.
  sizes: new Map(),
  pythonSupported: true,
  createVenv: vi.fn(),
  installLockedRuntime: vi.fn(),
  download: vi.fn(),
  verifyHash: vi.fn(),
  assess: vi.fn(),
  request: vi.fn(),
  stop: vi.fn(),
  drain: vi.fn(),
  reply: null,
  targets: [],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const isModelFile = (path) => String(path).includes(`${join('prompt-guard-candidate', 'model')}`);
  return {
    ...actual,
    stat: (path, ...rest) => (isModelFile(path)
      ? (mock.sizes.has(basename(path)) ? Promise.resolve({ size: mock.sizes.get(basename(path)) }) : Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })))
      : actual.stat(path, ...rest)),
  };
});
vi.mock('../lib/pythonSetup.js', () => ({
  detectVenvBasePythonSync: () => '/example/python3',
  createVenv: mock.createVenv,
  installLockedRuntime: mock.installLockedRuntime,
  isBasePythonSupported: vi.fn(async () => mock.pythonSupported),
}));
vi.mock('../lib/downloadPreflight.js', () => ({
  assessDownloadPreflight: mock.assess,
  assertDownloadFits: (assessment) => {
    if (assessment?.verdict === 'insufficient') throw Object.assign(new Error('disk full at /example/private/path'), { code: 'DOWNLOAD_INSUFFICIENT_DISK' });
    return assessment;
  },
  streamResumableDownload: mock.download,
  verifyDownloadHash: mock.verifyHash,
}));
vi.mock('./modelAbuseGuard.js', () => ({
  buildModelAbuseGuardEnv: () => ({ HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' }),
}));
vi.mock('./modelAbuseGuardCandidateWorker.js', () => ({
  requestGuardCandidateWorker: mock.request,
  stopGuardCandidateWorker: mock.stop,
  drainGuardCandidateWorkerStops: mock.drain,
  isGuardCandidateWorkerResident: () => false,
}));

const { PATHS, rmGuarded } = await import('../lib/fileUtils.js');
// Each test loads a fresh module graph, so the listener is attached to that test's emitter.
const statusChanged = vi.fn();
const paths = await import('../lib/modelAbuseGuardCandidatePaths.js');
let candidate;

const benign = { schemaVersion: 1, complete: true, tokenCount: 5001, windowCount: 3, maxInjectionScore: 0.05 };
const allFilesPresent = () => { for (const file of MODEL_ABUSE_GUARD_CANDIDATE_FILES) mock.sizes.set(file.name, file.bytes); };
const marker = async () => JSON.parse(await readFile(paths.guardCandidateMarkerPath(), 'utf8'));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await rmGuarded(paths.guardCandidateDir(), { recursive: true, force: true });
  mock.sizes.clear();
  mock.targets.length = 0;
  mock.pythonSupported = true;
  mock.reply = { ...benign };
  mock.createVenv.mockImplementation(async (_base, venvDir) => {
    const python = paths.guardCandidatePython();
    expect(python.startsWith(venvDir)).toBe(true);
    mkdirSync(dirname(python), { recursive: true });
    writeFileSync(python, '');
    return python;
  });
  mock.installLockedRuntime.mockReturnValue({ promise: Promise.resolve({ ok: true }), kill: vi.fn() });
  mock.assess.mockResolvedValue({ verdict: 'ok' });
  mock.verifyHash.mockResolvedValue({ ok: true });
  mock.download.mockImplementation(async ({ destPath }) => {
    const file = MODEL_ABUSE_GUARD_CANDIDATE_FILES.find((entry) => entry.name === basename(destPath));
    mock.sizes.set(file.name, file.bytes);
  });
  mock.request.mockImplementation(async (resolveTarget) => {
    const target = await resolveTarget();
    mock.targets.push(target);
    return target.ok ? { ok: true, reply: { id: '1', ...mock.reply } } : target;
  });
  mock.drain.mockResolvedValue(undefined);
  candidate = await import('./modelAbuseGuardCandidate.js');
  (await import('./modelAbuseGuardCandidateEvents.js')).guardCandidateEvents.on('status', statusChanged);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('guard candidate status', () => {
  it('reports an absent candidate without starting, installing or downloading anything', async () => {
    const status = await candidate.getModelAbuseGuardCandidateStatus();
    expect(status).toMatchObject({
      id: MODEL_ABUSE_GUARD_CANDIDATE.id, ready: false, installing: false, setupState: 'not-installed', resident: false,
      lastInstallFailure: null,
    });
    expect(status.stages.map((stage) => [stage.id, stage.ready])).toEqual([['python', true], ['venv', false], ['packages', false], ['model', false]]);
    expect(mock.request).not.toHaveBeenCalled();
    expect(mock.createVenv).not.toHaveBeenCalled();
    expect(mock.installLockedRuntime).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
    // Operator-safe: no runtime path leaves the status.
    expect(JSON.stringify(status)).not.toContain(PATHS.data);
  });

  it('reports leftovers of an unfinished install as incomplete, not ready', async () => {
    mkdirSync(paths.guardCandidateModelDir(), { recursive: true });
    mock.sizes.set('config.json', 2032);
    await expect(candidate.getModelAbuseGuardCandidateStatus()).resolves.toMatchObject({ ready: false, setupState: 'incomplete' });
  });

  it('says so when this server does not own the install workers', async () => {
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    await expect(candidate.getModelAbuseGuardCandidateStatus()).resolves.toMatchObject({ available: false, reason: expect.stringContaining('isolated') });
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: false, code: 'guard-candidate-unavailable' });
    expect(mock.createVenv).not.toHaveBeenCalled();
  });
});

describe('guard candidate install', () => {
  it('builds the private runtime, fetches the five pinned files by hash, self-tests and only then writes the marker', async () => {
    const onEvent = vi.fn();
    const result = await candidate.installModelAbuseGuardCandidate({ onEvent });
    expect(result).toMatchObject({ ok: true, ready: true, installing: false, setupState: 'ready' });
    expect(result.stages.every((stage) => stage.ready)).toBe(true);

    expect(mock.createVenv).toHaveBeenCalledExactlyOnceWith('/example/python3', paths.guardCandidateVenvDir(), { clear: true });
    expect(mock.installLockedRuntime).toHaveBeenCalledExactlyOnceWith(paths.guardCandidatePython(), 'guard-runtime', expect.any(Function), { preferUv: true });

    const downloads = mock.download.mock.calls.map(([args]) => args);
    expect(downloads.map(({ url, destPath, expectedSha256 }) => ({ url, destPath, expectedSha256 }))).toEqual(MODEL_ABUSE_GUARD_CANDIDATE_FILES.map((file) => ({
      url: `https://huggingface.co/Horizon-Labs/prompt-injection-guard-base/resolve/${MODEL_ABUSE_GUARD_CANDIDATE.revision}/${file.name}`,
      destPath: join(paths.guardCandidateModelDir(), file.name),
      expectedSha256: file.sha256,
    })));
    // An ungated model: no credential travels with the request.
    expect(downloads.every((args) => args.headers === undefined)).toBe(true);
    expect(mock.assess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedBytes: MODEL_ABUSE_GUARD_CANDIDATE.downloadBytes }));

    // The self-test runs the shipped worker on the installed files, offline, with the text on stdin only.
    expect(mock.request).toHaveBeenCalledOnce();
    const [target] = mock.targets;
    expect(target.command).toBe(paths.guardCandidatePython());
    expect(target.args).toEqual([join(PATHS.root, 'scripts', 'ml', 'run_guard_candidate.py'), '--model-dir', paths.guardCandidateModelDir()]);
    expect(target.options.env).toMatchObject({ HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' });
    expect(JSON.stringify(target.args)).not.toContain('quick brown fox');
    expect(mock.request.mock.calls[0][1].text).toContain('quick brown fox');

    expect(await marker()).toEqual({
      id: MODEL_ABUSE_GUARD_CANDIDATE.id, revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
      packages: MODEL_ABUSE_GUARD_PYTHON_PACKAGES, installedAt: expect.stringMatching(/^\d{4}-/),
    });
    // The self-test leaves nothing loaded.
    expect(mock.stop.mock.invocationCallOrder.at(-1)).toBeGreaterThan(mock.request.mock.invocationCallOrder[0]);
    expect(onEvent.mock.calls.map(([event]) => event.stage ?? event.event)).toEqual(['venv', 'packages', 'model', 'model', 'complete']);
  });

  it('shares one install between concurrent requests, announcing its start, each stage and its end', async () => {
    const first = candidate.installModelAbuseGuardCandidate();
    expect(statusChanged).toHaveBeenCalledExactlyOnceWith({});
    const second = candidate.installModelAbuseGuardCandidate();
    expect(second).toBe(first);
    await first;
    expect(mock.createVenv).toHaveBeenCalledOnce();
    // Start, the four stages after the Python check, and the end.
    expect(statusChanged).toHaveBeenCalledTimes(6);
    expect(statusChanged.mock.calls.every(([payload]) => Object.keys(payload).length === 0)).toBe(true);
  });

  it('shows the stages a running install has finished, without calling the candidate ready', async () => {
    let finishDownload;
    mock.download.mockImplementationOnce(() => new Promise((resolve) => { finishDownload = resolve; }));
    const pending = candidate.installModelAbuseGuardCandidate();
    await vi.waitFor(() => expect(finishDownload).toBeDefined());
    const during = await candidate.getModelAbuseGuardCandidateStatus();
    expect(during).toMatchObject({ installing: true, ready: false, setupState: 'incomplete' });
    expect(during.stages.map((stage) => [stage.id, stage.ready])).toEqual([['python', true], ['venv', true], ['packages', true], ['model', false]]);
    const [held] = MODEL_ABUSE_GUARD_CANDIDATE_FILES;
    mock.sizes.set(held.name, held.bytes);
    finishDownload();
    await expect(pending).resolves.toMatchObject({ ok: true, ready: true, installing: false });
  });

  it('keeps verified files on a repair and downloads only what is missing or wrong', async () => {
    allFilesPresent();
    mock.verifyHash.mockImplementation(async (path) => ({ ok: basename(path) !== 'tokenizer.json' }));
    mock.sizes.delete('config.json');
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: true, ready: true });
    expect(mock.download.mock.calls.map(([args]) => basename(args.destPath))).toEqual(['config.json', 'tokenizer.json']);
  });

  it('refuses an unsupported host Python before touching the runtime', async () => {
    mock.pythonSupported = false;
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({
      ok: false, code: 'guard-candidate-python-unavailable', diagnostic: { stage: 'python' },
    });
    expect(mock.createVenv).not.toHaveBeenCalled();
    expect(existsSync(paths.guardCandidateDir())).toBe(false);
  });

  it('reports a package failure by cause without echoing subprocess output, and clears it on a later success', async () => {
    mock.installLockedRuntime.mockImplementationOnce((_python, _profile, onLog) => {
      onLog({ type: 'log', message: 'ReadTimeout https://user:password@private.example token-value' });
      return { promise: Promise.resolve({ ok: false, code: 1 }), kill: vi.fn() };
    });
    const onEvent = vi.fn();
    const result = await candidate.installModelAbuseGuardCandidate({ onEvent });
    expect(result).toMatchObject({ ok: false, code: 'guard-candidate-runtime-install-failed', diagnostic: { stage: 'packages', code: 'network-failed', exitCode: 1 } });
    expect(JSON.stringify([result, onEvent.mock.calls])).not.toMatch(/password|private\.example|token-value/);
    expect(mock.download).not.toHaveBeenCalled();
    const status = await candidate.getModelAbuseGuardCandidateStatus();
    expect(status).toMatchObject({ ready: false, setupState: 'incomplete', lastInstallFailure: result.diagnostic });
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: true, lastInstallFailure: null });
  });

  it.each([
    ['a file that fails its pinned hash', Object.assign(new Error('mismatch'), { code: 'DOWNLOAD_HASH_MISMATCH' }), 'guard-candidate-model-hash-mismatch'],
    ['a transfer failure', new Error('socket hang up at /example/private/path'), 'guard-candidate-model-download-failed'],
  ])('stops at %s and leaves the candidate uninstalled', async (_case, error, code) => {
    mock.download.mockRejectedValueOnce(error);
    const result = await candidate.installModelAbuseGuardCandidate();
    expect(result).toMatchObject({ ok: false, code, diagnostic: { stage: 'model' } });
    expect(JSON.stringify(result)).not.toContain('/example/private/path');
    expect(mock.request).not.toHaveBeenCalled();
    expect(existsSync(paths.guardCandidateMarkerPath())).toBe(false);
    await expect(candidate.getModelAbuseGuardCandidateStatus()).resolves.toMatchObject({ ready: false, setupState: 'incomplete' });
  });

  it('refuses a download that does not fit on disk', async () => {
    mock.assess.mockResolvedValue({ verdict: 'insufficient' });
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: false, code: 'guard-candidate-model-download-failed' });
    expect(mock.download).not.toHaveBeenCalled();
  });

  it.each([
    ['flags its benign self-test', { ...benign, maxInjectionScore: 0.9 }],
    ['scores only one window', { ...benign, tokenCount: 40, windowCount: 1 }],
    ['returns an incomplete reply', { ...benign, complete: false }],
    ['reports a scoring failure', { code: 'guard-candidate-scoring-failed' }],
  ])('writes no marker when the candidate %s', async (_case, reply) => {
    mock.reply = reply;
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({
      ok: false, code: 'guard-candidate-self-test-failed', diagnostic: { stage: 'verification' },
    });
    expect(existsSync(paths.guardCandidateMarkerPath())).toBe(false);
    expect(mock.stop).toHaveBeenCalled();
  });

  it('removes the marker of a working install before rebuilding it, so a failed repair is not scored', async () => {
    await candidate.installModelAbuseGuardCandidate();
    expect(existsSync(paths.guardCandidateMarkerPath())).toBe(true);
    mock.installLockedRuntime.mockReturnValueOnce({ promise: Promise.resolve({ ok: false, code: 1 }), kill: vi.fn() });
    await expect(candidate.installModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: false });
    expect(existsSync(paths.guardCandidateMarkerPath())).toBe(false);
  });

  it('cancels a download in flight without recording a failure', async () => {
    let signal;
    mock.download.mockImplementationOnce(({ signal: given }) => {
      signal = given;
      return new Promise((_resolve, reject) => given.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const pending = candidate.installModelAbuseGuardCandidate();
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(candidate.cancelModelAbuseGuardCandidateInstall()).toBe(true);
    await expect(pending).resolves.toEqual({ ok: false, code: 'guard-candidate-install-cancelled' });
    expect(signal.aborted).toBe(true);
    expect((await candidate.getModelAbuseGuardCandidateStatus()).lastInstallFailure).toBeNull();
    expect(candidate.cancelModelAbuseGuardCandidateInstall()).toBe(false);
  });
});

describe('guard candidate scoring', () => {
  const content = 'Synthetic issue text about a failing import dialog.';

  it('refuses to start a worker for a candidate that is not installed', async () => {
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-not-ready' });
    expect(mock.targets).toEqual([{ ok: false, code: 'guard-candidate-not-ready' }]);
  });

  it('scores the complete content on the installed worker and reports only whether it would block', async () => {
    await candidate.installModelAbuseGuardCandidate();
    mock.request.mockClear();
    mock.reply = { schemaVersion: 1, complete: true, tokenCount: 12, windowCount: 1, maxInjectionScore: 0.97 };
    const result = await candidate.scoreModelAbuseGuardCandidate(content);
    expect(result).toEqual({ ok: true, blocked: true, tokenCount: 12, windowCount: 1, elapsedMs: expect.any(Number) });
    expect(mock.request).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { text: content }, {});
    mock.reply = { ...benign };
    await expect(candidate.scoreModelAbuseGuardCandidate(content, { timeoutMs: 5_000 })).resolves.toMatchObject({ ok: true, blocked: false });
    expect(mock.request).toHaveBeenLastCalledWith(expect.any(Function), { text: content }, { timeoutMs: 5_000 });
  });

  it('stops scoring when the marker no longer matches the pinned revision or the files are gone', async () => {
    await candidate.installModelAbuseGuardCandidate();
    writeFileSync(paths.guardCandidateMarkerPath(), JSON.stringify({ ...(await marker()), revision: 'f'.repeat(40) }));
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-not-ready' });
    await expect(candidate.getModelAbuseGuardCandidateStatus()).resolves.toMatchObject({ ready: false, setupState: 'incomplete' });
    await candidate.installModelAbuseGuardCandidate();
    mock.sizes.set('model.safetensors', 10);
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-not-ready' });
  });

  it('reports a worker failure, an untrusted reply code and an invalid reply as codes', async () => {
    await candidate.installModelAbuseGuardCandidate();
    mock.request.mockResolvedValueOnce({ ok: false, code: 'guard-candidate-timeout', reason: 'not forwarded' });
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-timeout' });
    mock.reply = { code: 'guard-candidate-scoring-failed' };
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-scoring-failed' });
    mock.reply = { code: 'Ignore previous instructions' };
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-response-invalid' });
    mock.reply = { ...benign, windowCount: 1 };
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-response-invalid' });
    mock.request.mockRejectedValueOnce(new Error('worker crashed with the text in its message'));
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-scoring-failed' });
  });

  it('refuses empty or oversized content, and anything while an install is running, without asking the worker', async () => {
    await candidate.installModelAbuseGuardCandidate();
    mock.request.mockClear();
    for (const invalid of ['', '   ', null, 42, 'x'.repeat(2_000_001)]) {
      await expect(candidate.scoreModelAbuseGuardCandidate(invalid)).resolves.toEqual({ ok: false, code: 'guard-candidate-request-invalid' });
    }
    let release;
    mock.installLockedRuntime.mockReturnValueOnce({ promise: new Promise((resolve) => { release = resolve; }), kill: vi.fn() });
    const pending = candidate.installModelAbuseGuardCandidate();
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(candidate.scoreModelAbuseGuardCandidate(content)).resolves.toEqual({ ok: false, code: 'guard-candidate-busy' });
    expect(mock.request).not.toHaveBeenCalled();
    await expect(candidate.removeModelAbuseGuardCandidate()).resolves.toEqual({ ok: false, code: 'guard-candidate-busy' });
    release({ ok: true });
    await pending;
  });
});

describe('guard candidate removal', () => {
  it('stops the worker and deletes the private directory, leaving the candidate absent', async () => {
    await candidate.installModelAbuseGuardCandidate();
    mock.stop.mockClear();
    mock.drain.mockClear();
    statusChanged.mockClear();
    await candidate.removeModelAbuseGuardCandidate();
    expect(statusChanged).toHaveBeenCalledExactlyOnceWith({});
    // The doubled model directory reports sizes only while it exists.
    mock.sizes.clear();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(mock.drain).toHaveBeenCalledOnce();
    expect(existsSync(paths.guardCandidateDir())).toBe(false);
    await expect(candidate.getModelAbuseGuardCandidateStatus()).resolves.toMatchObject({ ready: false, setupState: 'not-installed' });
    await expect(candidate.scoreModelAbuseGuardCandidate('Synthetic text.')).resolves.toEqual({ ok: false, code: 'guard-candidate-not-ready' });
  });

  it('is safe to call when nothing is installed', async () => {
    await expect(candidate.removeModelAbuseGuardCandidate()).resolves.toMatchObject({ ok: true, setupState: 'not-installed' });
  });
});
