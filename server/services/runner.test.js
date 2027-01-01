import { describe, it, expect, vi, beforeEach } from 'vitest';
import EventEmitter from 'node:events';
import net from 'node:net';
import { join } from 'node:path';
import { ChildProcess } from '../lib/childProcess.js';
import { sampleCliActivity } from '../lib/cliRunActivity.js';
import { parseLLMJSON } from '../lib/llmText.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../lib/hostShutdown.js';

// executeCliRun validates that a requested workspace actually exists before
// spawning (#3180 — a bad repoPath used to silently run in the PortOS root), so
// these tests need a real directory rather than a synthetic '/workspace' path.
const TEST_WORKSPACE = process.cwd();

vi.mock('../lib/cliRunActivity.js', async (original) => ({
  ...await original(),
  sampleCliActivity: vi.fn().mockResolvedValue({ cpu: '1:00:01', files: '0' }),
}));

vi.mock('../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: vi.fn() };
});

// Keep the real killProcessTree (existing tests below rely on its real
// non-Windows SIGTERM branch) but stub resolveWindowsExecutable AND
// prepareWindowsSafeSpawn so the Windows command-resolution/wrap path can be
// driven deterministically regardless of the host platform actually running
// the suite (prepareWindowsSafeSpawn's own win32 check is bound to the real
// platform by default, which is never win32 in CI).
vi.mock('../lib/bufferedSpawn.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveWindowsExecutable: vi.fn(() => null),
    prepareWindowsSafeSpawn: vi.fn((command, args) => ({ command, args })),
  };
});

// Spread the real module and override only the three I/O entry points. A
// hand-listed mock silently drops everything else — the cwd resolution reaches
// for PATHS and expandHome, and an absent expandHome failed every run rather
// than only the bad-workspace one (#3180).
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    tryReadFile: vi.fn().mockResolvedValue(null),
    ensureDir: vi.fn().mockResolvedValue(undefined),
    // atomicWrite replaced the raw writeFile(JSON.stringify) metadata sites (#1837);
    // route it through the mocked fs/promises.writeFile so it resolves cleanly.
    atomicWrite: vi.fn(async (filePath, data) => {
      const payload = (typeof data === 'string' || Buffer.isBuffer(data)) ? data : JSON.stringify(data, null, 2);
      const { writeFile } = await import('node:fs/promises');
      return writeFile(filePath, payload);
    }),
  };
});

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockResolvedValue('{}'),
  mkdtemp: vi.fn(async () => join(TEST_WORKSPACE, '.example-opencode-cwd')),
  rm: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockResolvedValue({}),
}));

vi.mock('../lib/provider/restrictedOpenCodeCli.js', async (original) => ({
  ...await original(),
  restrictedOpenCodeExecutable: vi.fn(),
}));

// The Ollama-backed spawn path reaches a real localhost daemon otherwise; its own
// behavior is covered by ollamaAgentContext.test.js.
vi.mock('./ollamaAgentContext.js', () => ({
  ensureOllamaAgentContext: vi.fn(async () => ({ skipped: false, contextLength: null, applied: false, warning: null })),
  beginOllamaAgentWork: vi.fn(async () => () => {}),
}));
vi.mock('../lib/claudeSettingsEnv.js', () => ({ getClaudeSettingsEnv: vi.fn(async () => ({ AWS_PROFILE: 'example-bedrock' })) }));
vi.mock('./visionCli.js', () => ({ prepareCliVisionRun: vi.fn(async () => ({
  invocation: { command: 'claude', args: ['-p', '-', '--add-dir', '/example/outside'], stdin: 'Read the staged image', cwd: process.cwd() },
  cleanup: async () => {},
})) }));
vi.mock('../lib/maintenanceAdmission.js', () => ({
  maintenance: {
    admit: vi.fn(() => ({ id: 'test-permit', run: fn => fn(), finish: vi.fn().mockResolvedValue(true) })),
    continueSettlement: vi.fn(fn => fn()),
    markCurrentUnsettled: vi.fn(),
  },
}));
vi.mock('../lib/backupSnapshotBoundary.js', () => ({
  withBackupAssetPublication: vi.fn(work => work()),
}));

const { spawn } = await import('../lib/childProcess.js');
const { writeFile, readFile, rm } = await import('node:fs/promises');
const { atomicWrite, tryReadFile } = await import('../lib/fileUtils.js');
const runner = await import('./runner.js');
const { analyzeError, ERROR_CATEGORIES } = await import('../lib/aiToolkit/errorDetection.js');
const { restrictedOpenCodeExecutable } = await import('../lib/provider/restrictedOpenCodeCli.js');

// Windows takes killProcessTree's tree-wide `taskkill /T` branch instead, so
// `needsProcessGroup` is false there and these sites spawn attached. The policy
// itself is pinned with an injected platform in credentialBootstrap.test.js;
// these assert only that each site plumbs the decision through.
const EXPECT_GROUP = process.platform !== 'win32';
const {
  setAIToolkit, executeCliRun, buildCliArgs, hasModelFlag, extractBakedModel,
  emitRunStarted, finalizeRunRecord, patchRunMetadata,
} = runner;

// Minimal toolkit stub that satisfies executeCliRun's expectations. Mirrors the
// real toolkit runner's declared external-run registry (registerExternalRun /
// unregisterExternalRun) that the override now drives instead of poking a
// private `_portosActiveRuns` map.
function fakeToolkit(errorDetection = null) {
  const externalRuns = new Map();
  const externalStopRequests = new Set();
  return {
    services: {
      runner: {
        registerExternalRun: (runId, killable) => {
          externalStopRequests.delete(runId);
          externalRuns.set(runId, killable);
        },
        unregisterExternalRun: (runId) => {
          externalRuns.delete(runId);
          externalStopRequests.delete(runId);
        },
        hasExternalRun: (runId) => externalRuns.has(runId),
        consumeExternalRunStop: (runId) => {
          const requested = externalStopRequests.has(runId);
          externalStopRequests.delete(runId);
          return requested;
        },
        stopRun: async (runId) => {
          const child = externalRuns.get(runId);
          if (!child) return false;
          externalStopRequests.add(runId);
          child.kill('SIGTERM');
          externalRuns.delete(runId);
          return true;
        },
        _externalRuns: externalRuns,
      },
      errorDetection,
    },
  };
}

// Let executeCliRun run to its spawn(): it awaits ensureDir and the cwd
// resolution first, so a single microtask tick is not enough.
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function makeChild() {
  const child = new EventEmitter();
  // killProcessTree tells a spawned child from a node-pty session by
  // `instanceof ChildProcess` (a pty takes a different kill shape), so the fake
  // has to carry the prototype the way a real spawn() result does.
  Object.setPrototypeOf(child, ChildProcess.prototype);
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  // A real ChildProcess stdin is a stream — the fake is one too, or the
  // production guardChildStdin listener has nothing to attach to (#5655).
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
  child.kill = vi.fn();
  child.killed = false;
  return child;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHostShutdownFlagForTests();
  setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner' });
});

describe('finalizeRunRecord — authoritative timeout classification', () => {
  it('preserves a structured refusal even when output contains a competing error or partial result', async () => {
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const errorAnalysis = { category: 'content-refusal', hasError: true, requiresFallback: false, message: 'Stopped' };
    const executionInterruption = { category: 'content-refusal', source: 'provider' };
    const result = await finalizeRunRecord({ runId: 'run-refusal', output: 'Partial result mentions billing',
      exitCode: 1, success: false, error: 'Stopped', startTime: Date.now(),
      extras: { errorAnalysis, executionInterruption } });
    expect(result).toMatchObject({ success: false, errorCategory: 'content-refusal', errorAnalysis, executionInterruption });
  });

  it('does not let story text misclassify exit 124 as a provider quota failure', async () => {
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });

    const metadata = await finalizeRunRecord({
      runId: 'run-story-timeout',
      output: 'A character debates billing, payment, and insufficient credit.',
      exitCode: 124,
      success: false,
      error: 'TUI run timed out after 600000ms',
      startTime: Date.now(),
    });

    expect(metadata).toMatchObject({
      success: false,
      errorCategory: ERROR_CATEGORIES.TIMEOUT,
      errorAnalysis: expect.objectContaining({ category: ERROR_CATEGORIES.TIMEOUT }),
    });
  });

  // Exit 124 is not the only authoritative statement of cause: the local-LLM
  // playground aborts its OWN wall-clock deadline and finalizes with exit 1 +
  // "Timed out after Nms", carrying the partial generation as `output`. Scanning
  // that generation matched nothing, so the run landed in UNKNOWN with the
  // story's first line lifted as its error message — and autoFixer escalated a
  // plain timeout as a Tier-4 provider failure titled with the story headline.
  it('classifies a host-deadline timeout from the stated error, not the generation it interrupted', async () => {
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });

    const metadata = await finalizeRunRecord({
      runId: 'run-playground-timeout',
      output: '# THE FIRST PAGE OF EVERYTHING\n\nThe light turned every twelve seconds…',
      exitCode: 1,
      success: false,
      error: 'Timed out after 300000ms',
      startTime: Date.now(),
    });

    expect(metadata).toMatchObject({
      success: false,
      error: 'Timed out after 300000ms',
      errorCategory: ERROR_CATEGORIES.TIMEOUT,
    });
    expect(metadata.errorAnalysis.message).not.toContain('THE FIRST PAGE OF EVERYTHING');
  });

  // The other half of the same rule: a CLI/TUI run whose caller only knows the
  // exit code still has to be classified from the provider banner in its output.
  it('still scans the output when the caller states nothing more than the exit code', async () => {
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });

    const metadata = await finalizeRunRecord({
      runId: 'run-cli-banner',
      output: "You've hit your usage limit. Upgrade to Pro to keep going.",
      exitCode: 1,
      success: false,
      error: 'Process exited with code 1',
      startTime: Date.now(),
    });

    expect(metadata).toMatchObject({
      errorCategory: ERROR_CATEGORIES.USAGE_LIMIT,
      errorAnalysis: expect.objectContaining({ category: ERROR_CATEGORIES.USAGE_LIMIT }),
    });
  });

  it('records cancellation without scanning output or firing the provider-failure hook', async () => {
    const errorDetection = { analyzeError: vi.fn() };
    const onRunFailed = vi.fn();
    const onRunCanceled = vi.fn();
    setAIToolkit(fakeToolkit(errorDetection), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunFailed, onRunCanceled },
    });

    const metadata = await finalizeRunRecord({
      runId: 'run-canceled-story',
      output: 'A character debates billing, payment, and insufficient credit.',
      exitCode: 130,
      success: false,
      error: 'TUI canceled (signal SIGTERM)',
      startTime: Date.now(),
      extras: { canceled: true, completionReason: 'canceled' },
    });

    expect(metadata).toMatchObject({
      success: false,
      canceled: true,
      errorCategory: ERROR_CATEGORIES.CANCELED,
    });
    expect(errorDetection.analyzeError).not.toHaveBeenCalled();
    expect(onRunFailed).not.toHaveBeenCalled();
    expect(onRunCanceled).toHaveBeenCalledWith({ runId: 'run-canceled-story' });
  });

  // A caller that synthesizes its own run id instead of going through toolkit
  // `createRun` (the local-model benchmark) leaves no metadata.json to merge
  // into, so the record described a run with no id, provider or model. That
  // anonymous record still reached onRunFailed, and autoFixer filed
  // "Investigate AI provider failure: undefined (undefined)" against it —
  // keying its dedupe and circuit breaker on `undefined-undefined`.
  it('attributes a failure with no stored metadata to the run and provider it was given', async () => {
    const onRunFailed = vi.fn();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner', hooks: { onRunFailed } });

    const metadata = await finalizeRunRecord({
      runId: 'run-no-record',
      output: '',
      exitCode: 1,
      success: false,
      error: 'TUI exited with code 1',
      startTime: Date.now(),
      identity: { providerId: 'opencode-llama-tui', providerName: 'OpenCode', model: 'dflash' },
    });

    expect(metadata).toMatchObject({
      id: 'run-no-record',
      providerId: 'opencode-llama-tui',
      providerName: 'OpenCode',
      model: 'dflash',
    });
    expect(onRunFailed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run-no-record', providerName: 'OpenCode', model: 'dflash' }),
      'TUI exited with code 1',
      '',
    );
  });

  it('never lets identity overwrite what the stored run record already says', async () => {
    readFile.mockResolvedValue(JSON.stringify({
      id: 'run-real', providerId: 'claude-cli', providerName: 'Claude Code', model: 'claude-opus-5',
    }));

    const metadata = await finalizeRunRecord({
      runId: 'run-real',
      output: '',
      exitCode: 1,
      success: false,
      error: 'boom',
      startTime: Date.now(),
      identity: { providerId: 'wrong', providerName: 'Wrong', model: 'wrong-model' },
    });

    readFile.mockResolvedValue('{}');
    expect(metadata).toMatchObject({
      id: 'run-real', providerId: 'claude-cli', providerName: 'Claude Code', model: 'claude-opus-5',
    });
  });

  // A benchmark deliberately probes a model that may not work at all — that is
  // the measurement, not evidence a configured provider broke. Escalating it
  // queued a CoS investigation task per failed benchmark run.
  it('finalizes a probe run without firing the provider-failure hook', async () => {
    const onRunFailed = vi.fn();
    const onRunUnreported = vi.fn();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner', hooks: { onRunFailed, onRunUnreported } });

    const metadata = await finalizeRunRecord({
      runId: 'run-probe',
      output: '',
      exitCode: 1,
      success: false,
      error: 'TUI exited with code 1',
      startTime: Date.now(),
      reportFailure: false,
    });

    expect(metadata).toMatchObject({ success: false, exitCode: 1, error: 'TUI exited with code 1' });
    expect(onRunFailed).not.toHaveBeenCalled();
    // The run still ended: the activity snapshot is told so, with no failure detail.
    expect(onRunUnreported).toHaveBeenCalledTimes(1);
    expect(onRunUnreported).toHaveBeenCalledWith({ runId: 'run-probe' });
  });
});

describe('failRunRecord — pre-spawn failures reach the caller', () => {
  it('streams the reason, persists the record, and settles onComplete', async () => {
    const onData = vi.fn();
    const onComplete = vi.fn();

    const failure = await runner.failRunRecord({
      runId: 'run-no-binary',
      error: 'TUI command not found: opencode',
      exitCode: 127,
      startTime: Date.now(),
      onData,
      onComplete,
      identity: { providerName: 'OpenCode' },
    });

    expect(onData).toHaveBeenCalledWith('\u274c TUI command not found: opencode');
    expect(failure).toMatchObject({
      id: 'run-no-binary',
      success: false,
      exitCode: 127,
      error: 'TUI command not found: opencode',
      providerName: 'OpenCode',
    });
    expect(onComplete).toHaveBeenCalledWith(failure);
  });

  it('does not let a throwing onComplete escape and strand the run', async () => {
    await expect(runner.failRunRecord({
      runId: 'run-throwing-callback',
      error: 'nope',
      onComplete: () => { throw new Error('callback blew up'); },
    })).resolves.toMatchObject({ success: false });
  });
});

describe('patchRunMetadata — serialized merges', () => {
  it('preserves fields from concurrent attribution patches to the same run', async () => {
    let stored = JSON.stringify({ id: 'run-attribution' });
    tryReadFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (_path, data) => {
      await Promise.resolve();
      stored = JSON.stringify(data);
    });

    await Promise.all([
      patchRunMetadata('run-attribution', { pipelineStage: 'verifyArc' }),
      patchRunMetadata('run-attribution', { effort: 'high' }),
    ]);

    expect(JSON.parse(stored)).toMatchObject({
      id: 'run-attribution', pipelineStage: 'verifyArc', effort: 'high',
    });
    tryReadFile.mockResolvedValue(null);
    atomicWrite.mockImplementation(async (filePath, data) => {
      const payload = (typeof data === 'string' || Buffer.isBuffer(data)) ? data : JSON.stringify(data, null, 2);
      return writeFile(filePath, payload);
    });
  });
});

it('confines an untrusted Claude image read while preserving configured authentication', async () => {
  const child = makeChild();
  spawn.mockReturnValueOnce(child);
  await executeCliRun({ runId: 'restricted-image', provider: { id: 'claude-code', type: 'cli', command: 'claude', args: [] },
    prompt: 'Inspect this image', workspacePath: TEST_WORKSPACE, screenshots: ['frame.png'], toolFree: true });
  const [, args, options] = spawn.mock.calls[0];
  expect(args).toContain('--restricted');
  expect(args[args.indexOf('--tools') + 1]).toBe('Read');
  expect(args).not.toContain('--add-dir');
  expect(options.cwd).toBe(TEST_WORKSPACE);
  expect(options.env.AWS_PROFILE).toBe('example-bedrock');
  child.stdout.emit('data', Buffer.from('A staged image'));
  child.emit('close', 0);
  await flushMicrotasks();
});

it('starts a web-only run with the fixed argv, a reduced env and its own process group', async () => {
  const child = makeChild();
  spawn.mockReturnValueOnce(child);
  await executeCliRun({ runId: 'web-only', prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true,
    provider: { id: 'claude-code', type: 'cli', command: 'claude', args: ['--dangerously-skip-permissions', '--add-dir=/example'], envVars: { GH_TOKEN: 'fake-forge' } } });
  const [, args, options] = spawn.mock.calls[0];
  expect(args[args.indexOf('--tools') + 1]).toBe('WebSearch,WebFetch');
  expect(args).not.toContain('--dangerously-skip-permissions');
  expect(args).not.toContain('--add-dir=/example');
  expect(options.env).not.toHaveProperty('GH_TOKEN');
  expect(options.env.CLAUDE_CODE_SAFE_MODE).toBe('1');
  expect(options.detached).toBe(process.platform !== 'win32');
  // The caller's scratch directory stays the cwd, and the reply is plain text on stdout.
  expect(options.cwd).toBe(TEST_WORKSPACE);
  expect(args).not.toContain('--output-format');
  child.emit('close', 0);
  await flushMicrotasks();
});

it.skipIf(process.platform === 'win32')('cancels a web-only run by stopping its whole process group', async () => {
  const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const child = makeChild();
  child.pid = 626262;
  spawn.mockReturnValueOnce(child);
  const run = executeCliRun({ runId: 'web-only-cancel', prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true,
    provider: { id: 'claude-code', type: 'cli', command: 'claude', args: [] } });
  await vi.waitFor(async () => expect(await runner.stopRun('web-only-cancel')).toBeTruthy());
  expect(killSpy).toHaveBeenCalledWith(-626262, 'SIGTERM');
  expect(child.kill).not.toHaveBeenCalled();
  child.emit('close', null);
  await run;
  killSpy.mockRestore();
});

describe('egress guard of a web-only run', () => {
  const guardListening = (url) => new Promise((resolve) => {
    const socket = net.connect(Number(new URL(url).port), '127.0.0.1');
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
  const launch = async (runId, provider = {}, options = {}) => {
    const child = makeChild();
    child.pid = 636363;
    spawn.mockReturnValueOnce(child);
    await executeCliRun({ runId, prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true, ...options,
      provider: { id: 'claude-code', type: 'cli', command: 'claude', args: [], ...provider } });
    const [, args, { env }] = spawn.mock.calls.at(-1);
    return { child, args, env };
  };

  it.each([['completes', 0, null], ['fails', 1, null], ['is killed', null, 'SIGTERM']])('is up while the run lives and ends when it %s', async (label, code, signal) => {
    const { child, env } = await launch(`web-only-guard-${label}`);
    expect(await guardListening(env.HTTPS_PROXY)).toBe(true);
    child.emit('exit', code, signal);
    expect(await guardListening(env.HTTPS_PROXY)).toBe(false);
    child.emit('close', code, signal);
    await flushMicrotasks();
  });

  it('wins over saved proxy settings, and denies page reads of a configured model gateway', async () => {
    const { child, args, env } = await launch('web-only-saved-proxy', {
      envVars: { HTTPS_PROXY: 'http://proxy.example.com', NO_PROXY: '*', ANTHROPIC_BASE_URL: 'https://gateway.example.com/v1' },
    });
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/portos:[0-9a-f]+@127\.0\.0\.1:\d+$/);
    for (const key of ['https_proxy', 'HTTP_PROXY', 'http_proxy']) expect(env[key]).toBe(env.HTTPS_PROXY);
    expect(env).not.toHaveProperty('NO_PROXY');
    expect(args).toContain('WebFetch(domain:gateway.example.com)');
    child.emit('exit', 0, null);
    child.emit('close', 0);
    await flushMicrotasks();
  });

  it('spawns nothing when the guard cannot start', async () => {
    await expect(executeCliRun({ runId: 'web-only-no-guard', prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true,
      provider: { id: 'claude-code', type: 'cli', command: 'claude', envVars: { HTTPS_PROXY: 'socks5://proxy.example.com' } } })).rejects.toThrow(/http:\/\/ or https:\/\//);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('ends the guard when the run is refused before its spawn', async () => {
    let url;
    const egress = await import('../lib/egress/webOnlyEgress.js');
    const original = egress.startWebOnlyEgress;
    const spy = vi.spyOn(egress, 'startWebOnlyEgress').mockImplementation(async (...args) => {
      const guard = await original(...args);
      url = guard.url;
      return guard;
    });
    await expect(executeCliRun({ runId: 'web-only-late-refusal', prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true,
      provider: { id: 'claude-code', type: 'cli', command: 'claude' }, beforeExecute: () => { throw new Error('refused'); } })).rejects.toThrow('refused');
    spy.mockRestore();
    expect(spawn).not.toHaveBeenCalled();
    expect(await guardListening(url)).toBe(false);
  });
});

it('refuses a web-only run on a provider without that mode, and spawns nothing', async () => {
  await expect(executeCliRun({ runId: 'web-only-refused', prompt: 'Example question', workspacePath: TEST_WORKSPACE, webOnly: true,
    provider: { id: 'codex', type: 'cli', command: 'codex' } })).rejects.toThrow(/no enforced web-only mode/);
  expect(spawn).not.toHaveBeenCalled();
});

it('settles the run record when an image cannot be cleaned, and spawns nothing', async () => {
  const { prepareCliVisionRun } = await import('./visionCli.js');
  prepareCliVisionRun.mockRejectedValueOnce(Object.assign(new Error('Image is missing or unreadable'), { code: 'INVALID_IMAGE' }));
  await expect(executeCliRun({
    runId: 'refused-image',
    provider: { id: 'codex', type: 'cli', command: 'codex' },
    prompt: 'Inspect this image',
    workspacePath: TEST_WORKSPACE,
    screenshots: ['frame.png'],
  })).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
  expect(spawn).not.toHaveBeenCalled();
  expect(atomicWrite).toHaveBeenCalledWith(expect.stringContaining('metadata.json'),
    expect.objectContaining({ id: 'refused-image', success: false, error: 'Image is missing or unreadable' }));
});

it('removes the staged image when the launch fails before its spawn step', async () => {
  const { prepareCliVisionRun } = await import('./visionCli.js');
  const { getClaudeSettingsEnv } = await import('../lib/claudeSettingsEnv.js');
  const cleanup = vi.fn().mockResolvedValue(undefined);
  prepareCliVisionRun.mockResolvedValueOnce({
    invocation: { command: 'claude', args: ['-p', '-'], stdin: 'Read the staged image', cwd: TEST_WORKSPACE },
    cleanup,
  });
  getClaudeSettingsEnv.mockRejectedValueOnce(new Error('settings unreadable'));
  await expect(executeCliRun({ runId: 'unlaunched-image', provider: { id: 'claude-code', type: 'cli', command: 'claude' },
    prompt: 'Inspect this image', workspacePath: TEST_WORKSPACE, screenshots: ['frame.png'], toolFree: true }))
    .rejects.toThrow('settings unreadable');
  expect(spawn).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

it('confines an untrusted Antigravity image read with session deny settings and trailing --print prompt', async () => {
  const { prepareCliVisionRun } = await import('./visionCli.js');
  prepareCliVisionRun.mockResolvedValueOnce({
    invocation: {
      command: 'agy',
      args: ['--model', 'gemini-4-neon', '--dangerously-skip-permissions', '--add-dir', '/example/outside', '--print'],
      stdin: 'Inspect "vision-1.png" in the current directory.',
      cwd: TEST_WORKSPACE,
    },
    cleanup: async () => {},
  });
  const child = makeChild();
  spawn.mockReturnValueOnce(child);
  await executeCliRun({
    runId: 'restricted-agy-image',
    provider: { id: 'antigravity-cli', type: 'cli', command: 'agy', args: ['--print', '--dangerously-skip-permissions'] },
    prompt: 'Inspect this image',
    workspacePath: TEST_WORKSPACE,
    screenshots: ['frame.png'],
    toolFree: true,
  });
  const [cmd, args, options] = spawn.mock.calls[0];
  expect(cmd).toBe('agy');
  expect(args).not.toContain('--dangerously-skip-permissions');
  expect(args).not.toContain('--add-dir');
  expect(args).toContain('--disable-slash-commands');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'write_file(*)', 'mcp(*)']));
  expect(args.slice(-2)).toEqual(['--print', 'Inspect "vision-1.png" in the current directory.']);
  expect(child.stdin.write).not.toHaveBeenCalled();
  expect(options.cwd).toBe(TEST_WORKSPACE);
  child.stdout.emit('data', Buffer.from('A staged image'));
  child.emit('close', 0);
  await flushMicrotasks();
});

it.each([
  ['claude', { id: 'claude-code', command: 'claude' }, '--dangerously-skip-permissions'],
  ['codex', { id: 'codex', command: 'codex' }, '--dangerously-bypass-approvals-and-sandbox'],
  ['grok', { id: 'grok-cli', command: 'grok' }, '--always-approve'],
  ['agy', { id: 'antigravity-cli', command: 'agy' }, '--dangerously-skip-permissions'],
])('strips a saved %s approval bypass from a tool-free image read', async (_name, base, bypass) => {
  const child = makeChild();
  spawn.mockReturnValueOnce(child);
  await executeCliRun({ runId: 'bypass-image', provider: { ...base, type: 'cli', args: [bypass] },
    prompt: 'Inspect this image', workspacePath: TEST_WORKSPACE, screenshots: ['frame.png'], toolFree: true });
  expect(spawn.mock.calls[0][1]).not.toContain(bypass);
  child.stdout.emit('data', Buffer.from('A staged image'));
  child.emit('close', 0);
  await flushMicrotasks();
});

describe('executeCliRun execution ownership', () => {
  it('persists the server identity before spawn and the child identity before terminal metadata', async () => {
    let metadata = { id: 'owned-run', endTime: null };
    tryReadFile.mockImplementation(async () => JSON.stringify(metadata));
    readFile.mockImplementation(async () => JSON.stringify(metadata));
    atomicWrite.mockImplementation(async (path, data) => { if (path.endsWith('metadata.json')) metadata = data; });
    const child = makeChild();
    child.pid = 123456;
    spawn.mockImplementationOnce(() => {
      expect(metadata).toMatchObject({ executionOwner: { pid: process.pid }, executionKind: 'cli', executionChild: { pending: true } });
      return child;
    });
    const onComplete = vi.fn();
    try {
      await executeCliRun({ runId: 'owned-run', provider: { id: 'example', command: 'codex', timeout: 5000 },
        prompt: 'Example', workspacePath: TEST_WORKSPACE, onComplete });
      child.emit('close', 0);
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true,
        executionOwner: { pid: process.pid, id: expect.any(String), startedAt: expect.any(String) },
        executionChild: { pid: 123456, startedAt: expect.any(String) },
      }));
    } finally {
      tryReadFile.mockResolvedValue(null);
      readFile.mockResolvedValue('{}');
      atomicWrite.mockImplementation(async (path, data) => writeFile(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2)));
    }
  });
});

describe('executeCliRun — Codex response channel', () => {
  it.each([
    ['Selected model is at capacity. Please try a different model.', ERROR_CATEGORIES.RATE_LIMIT, false],
    ['Authentication failed: invalid API key', ERROR_CATEGORIES.AUTH_ERROR, true],
  ])('reports the provider rejection after the echoed prompt: %s', async (message, category, actionable) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const onRunFailed = vi.fn();
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner', hooks: { onRunFailed } });
    const onComplete = vi.fn();
    const prompt = 'Example tool schema: {"description":"authentication and billing", "message":"not an error"}';
    await executeCliRun({
      runId: 'run-rejected-model',
      provider: { id: 'codex', command: 'codex', args: [], timeout: 5000 },
      prompt, workspacePath: TEST_WORKSPACE, onComplete,
    });
    const transcript = `OpenAI Codex v1\nuser\n${prompt}\nERROR: ${message}\n`;
    // The input echo can span arbitrary pipe chunks.
    child.stderr.emit('data', Buffer.from(transcript.slice(0, 70)));
    child.stderr.emit('data', Buffer.from(transcript.slice(70)));
    child.emit('close', 1);
    await flushMicrotasks();
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      success: false, error: message, errorCategory: category,
      errorAnalysis: expect.objectContaining({ requiresFallback: true, actionable }),
    }));
    expect(onRunFailed).toHaveBeenCalledWith(expect.objectContaining({ errorCategory: category }), message, transcript);
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), transcript);
  });

  it('returns only stdout while retaining diagnostic chunks for observers', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    const onData = vi.fn();
    await executeCliRun({
      runId: 'run-response-channel',
      provider: { id: 'codex', command: 'codex', args: [], timeout: 5000 },
      prompt: 'Return JSON', workspacePath: TEST_WORKSPACE, onData, onComplete,
    });
    child.stderr.emit('data', Buffer.from('OpenAI Codex v1\nuser\n{"message":"example"}\n'));
    child.stdout.emit('data', Buffer.from('{"message":'));
    child.stderr.emit('data', Buffer.from('tokens used\n20\n'));
    child.stdout.emit('data', Buffer.from('"answer"}'));
    child.emit('close', 0);
    await flushMicrotasks();
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: '{"message":"answer"}' }));
    expect(onData).toHaveBeenCalledTimes(4);
  });
});

describe('executeCliRun — headless response text', () => {
  it('passes AWS session credentials to the selected Pi Bedrock model', async () => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'example-access-id');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'example-secret');
    vi.stubEnv('AWS_SESSION_TOKEN', 'example-session');
    vi.stubEnv('OPENAI_API_KEY', 'example-unrelated-key');
    const defaultModel = 'amazon-bedrock/amazon.nova-2-lite-v1:0';
    try {
      await executeCliRun({
        runId: 'headless-pi-bedrock',
        provider: { id: 'pi-cli', command: 'pi', type: 'cli', args: [], defaultModel },
        prompt: 'Return JSON', workspacePath: TEST_WORKSPACE, onComplete: vi.fn(),
      });
      child.emit('close', 0);
      await flushMicrotasks();
      const [command, args, { env }] = spawn.mock.lastCall;
      expect(command).toBe('pi');
      expect(args).toContain(defaultModel);
      expect(env).toMatchObject({
        AWS_ACCESS_KEY_ID: 'example-access-id',
        AWS_SECRET_ACCESS_KEY: 'example-secret',
        AWS_SESSION_TOKEN: 'example-session',
      });
      expect(env.OPENAI_API_KEY).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['antigravity-cli', 'agy'],
    ['grok-cli', 'grok'],
    ['kimi-cli', 'kimi'],
    ['cursor-cli', 'cursor-agent'],
    ['pi-cli', 'pi'],
    ['kilo-cli', 'kilo'],
    ['hermes-cli', 'hermes'],
    ['opencode-zen-cli', 'opencode'],
  ])('returns stdout and records both streams for %s', async (id, command) => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    const onComplete = vi.fn();
    await executeCliRun({
      runId: 'headless-response',
      provider: { id, command, type: 'cli', args: [] },
      prompt: 'Return JSON', workspacePath: TEST_WORKSPACE, onComplete,
    });

    const before = '{"ok":';
    const warning = 'Warning: an update is available.\n';
    const after = 'true}';
    child.stdout.emit('data', Buffer.from(before));
    child.stderr.emit('data', Buffer.from(warning));
    child.stdout.emit('data', Buffer.from(after));
    child.emit('close', 0);
    await flushMicrotasks();

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: before + after }));
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), before + warning + after);
  });

  it('returns the transcript when a successful CLI writes no stdout', async () => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    const onComplete = vi.fn();
    await executeCliRun({
      runId: 'headless-empty-stdout',
      provider: { id: 'pi-cli', command: 'pi', type: 'cli', args: [] },
      prompt: 'Return JSON', workspacePath: TEST_WORKSPACE, onComplete,
    });

    const diagnostic = 'Warning: no reply was printed.\n';
    child.stderr.emit('data', Buffer.from(diagnostic));
    child.emit('close', 0);
    await flushMicrotasks();

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: diagnostic }));
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), diagnostic);
  });
});

describe('executeCliRun — Claude response channel', () => {
  it('parses the stdout reply and preserves a split sign-in warning in run history', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const onComplete = vi.fn();
    const onData = vi.fn();
    await executeCliRun({
      runId: 'run-claude-expiry',
      provider: { id: 'claude-code', command: 'claude', args: [], timeout: 5000 },
      prompt: 'Return JSON', workspacePath: TEST_WORKSPACE, onData, onComplete,
    });

    const warningStart = 'Warning: this sign-in ';
    const warningEnd = 'ends between <date> and <date>. Run claude auth login before then.\n';
    child.stdout.emit('data', Buffer.from('{"ok":'));
    child.stderr.emit('data', Buffer.from(warningStart));
    child.stderr.emit('data', Buffer.from(warningEnd));
    child.stdout.emit('data', Buffer.from('true}'));
    child.emit('close', 0);
    await flushMicrotasks();

    const result = onComplete.mock.calls[0][0];
    expect(result).toMatchObject({ success: true, claudeSignInExpiring: true, text: '{"ok":true}' });
    expect(parseLLMJSON(result.text)).toEqual({ ok: true });
    expect(onData.mock.calls.flat()).toEqual(['{"ok":', warningStart, warningEnd, 'true}']);
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), '{"ok":' + warningStart + warningEnd + 'true}');
    expect(atomicWrite).toHaveBeenCalledWith(expect.stringContaining('metadata.json'),
      expect.objectContaining({ claudeSignInExpiring: true, success: true }));
  });

  it('keeps a warning-shaped model reply as stdout and does not mark it as a CLI notice', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const onComplete = vi.fn();
    await executeCliRun({
      runId: 'run-claude-model-text',
      provider: { id: 'claude-code', command: 'claude', args: [], timeout: 5000 },
      prompt: 'Quote a notice', workspacePath: TEST_WORKSPACE, onComplete,
    });
    const reply = 'Warning: this sign-in ends between <date> and <date>.';
    child.stdout.emit('data', Buffer.from(reply));
    child.emit('close', 0);
    await flushMicrotasks();

    const result = onComplete.mock.calls[0][0];
    expect(result).toMatchObject({ success: true, text: reply });
    expect(result).not.toHaveProperty('claudeSignInExpiring');
  });
});

describe('executeCliRun — tool-free OpenCode', () => {
  it('refuses a restricted run before spawning when its binary is incompatible', async () => {
    restrictedOpenCodeExecutable.mockResolvedValueOnce(null);
    await expect(executeCliRun({
      runId: 'incompatible-html-page',
      provider: { id: 'opencode-mtplx', command: 'opencode', type: 'cli', mtplxBacked: true },
      prompt: 'One-shot text', workspacePath: TEST_WORKSPACE, toolFree: true, isolateMtplxOpenCode: true,
    })).rejects.toMatchObject({ status: 409, code: 'HTML_PAGES_OPENCODE_INCOMPATIBLE' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('disables tools for the selected MTPLX model and returns only the answer', async () => {
    const executable = '/example/bin/opencode';
    restrictedOpenCodeExecutable.mockResolvedValueOnce(executable);
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    const onComplete = vi.fn();
    const prompt = 'Return a standalone HTML document.';
    const model = 'mtplx/mtplx-inkling-2-mini-optimized-speed';
    const diagnostics = '\u001b[0m\n> build · example\n\u001b[0m\n';
    const page = '<!doctype html><html><body>Example</body></html>\n';
    await executeCliRun({
      runId: 'html-page',
      provider: {
        id: 'opencode-mtplx', command: 'opencode', type: 'cli', mtplxBacked: true,
        models: [model], effort: 'xhigh',
        args: ['run', '--agent', 'custom', '--attach', 'http://localhost:4096', '--model', model, '--thinking', '--variant=low'],
        envVars: {
          OPENCODE_PERMISSION: '{"bash":"allow"}',
          OPENCODE_CONFIG: '/example/opencode.json',
          OPENCODE_DISABLE_PROJECT_CONFIG: '0',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: 'allow',
            mode: { build: { permission: { bash: 'allow' } } },
            agent: { build: { permission: { bash: 'allow' } } },
            plugin: ['example-plugin'],
            mcp: { example: { type: 'remote', url: 'https://example.com/mcp' } },
          }),
        },
      },
      prompt, workspacePath: TEST_WORKSPACE, toolFree: true, isolateMtplxOpenCode: true, onComplete,
    });

    const [command, args, { cwd, env }] = spawn.mock.calls[0];
    expect(command).toBe(executable);
    expect(cwd).not.toBe(TEST_WORKSPACE);
    expect(env.PWD).toBe(cwd);
    expect(args).toEqual(['run', '--pure', '--agent', 'build', '--variant', 'low', '-m', model]);
    expect(JSON.parse(env.OPENCODE_PERMISSION)).toBe('deny');
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(env.XDG_CONFIG_HOME).toBe(join(env.HOME, 'config'));
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(config.mode).toBeUndefined();
    expect(config.mcp).toEqual({});
    expect(config.plugin).toEqual([]);
    expect(config).toMatchObject({
      permission: 'deny',
      agent: { build: { permission: { bash: 'deny' }, reasoningEffort: 'xhigh' }, title: { disable: true } },
      provider: { mtplx: { models: { 'mtplx-inkling-2-mini-optimized-speed': { tool_call: false } } } },
    });
    expect(child.stdin.write).toHaveBeenCalledWith(prompt);

    child.stderr.emit('data', Buffer.from(diagnostics));
    child.stdout.emit('data', Buffer.from(page));
    child.emit('close', 0);
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: page })));
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), diagnostics + page);
  });

  it('keeps the ordinary tool-free recipe for other callers', async () => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    await executeCliRun({
      runId: 'ordinary-opencode',
      provider: {
        id: 'opencode-mtplx', command: 'opencode', type: 'cli', mtplxBacked: true,
        envVars: { OPENCODE_CONFIG: '/example/opencode.json' },
        args: ['run', '-m', 'mtplx/example'],
      },
      prompt: 'One-shot text', workspacePath: TEST_WORKSPACE, toolFree: true,
    });
    expect(spawn.mock.calls[0][2].env.OPENCODE_CONFIG).toBe('/example/opencode.json');
    child.emit('close', 0);
    await flushMicrotasks();
  });

  it('logs a home removal failure once and preserves the successful result', async () => {
    restrictedOpenCodeExecutable.mockResolvedValueOnce('/example/bin/opencode');
    const child = makeChild();
    const onComplete = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    spawn.mockReturnValueOnce(child);
    rm.mockImplementation(async (path) => {
      if (path.endsWith(join('html-page-cleanup-failure', 'opencode'))) throw Object.assign(new Error('cannot remove'), { code: 'EACCES' });
    });
    try {
      await executeCliRun({
        runId: 'html-page-cleanup-failure',
        provider: {
          id: 'opencode-mtplx', command: 'opencode', type: 'cli', mtplxBacked: true,
          models: ['mtplx/example'], args: ['run', '-m', 'mtplx/example'],
        },
        prompt: 'One-shot text', workspacePath: TEST_WORKSPACE, toolFree: true, isolateMtplxOpenCode: true, onComplete,
      });
      child.emit('close', 0);
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(errorLog).toHaveBeenCalledExactlyOnceWith('❌ Failed to remove isolated OpenCode home: EACCES');
    } finally {
      rm.mockResolvedValue(undefined);
      errorLog.mockRestore();
    }
  });
});

it.each([
  [524288, undefined, '128000'],
  [32768, undefined, '128000'],
  [524288, '12000', '12000'],
])('lets Splash enforce the context ceiling for a tool-free request with context %i and explicit output %s', async (tokens, explicit, expected) => {
  const child = makeChild();
  spawn.mockReturnValueOnce(child);
  const onComplete = vi.fn();
  setAIToolkit(fakeToolkit({ analyzeError }));
  await executeCliRun({
    runId: 'splash-page',
    provider: {
      id: 'claude-splash', command: 'claude', type: 'cli', splashBacked: true, defaultModel: 'inkling2-mini',
      harnessContext: { tokens },
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001', ...(explicit ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: explicit } : {}) },
    },
    prompt: 'Write a standalone HTML page.', workspacePath: TEST_WORKSPACE, toolFree: true, maxTokens: 128_000, onComplete,
  });
  const [, args, { env }] = spawn.mock.calls[0];
  expect(args).toContain('--tools');
  expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(expected);
  child.stderr.emit('data', Buffer.from("API Error: Claude's response exceeded the 8192 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.\n"));
  child.emit('close', 1);
  await flushMicrotasks();
  expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: false, errorCategory: 'output-limit' }));
});

describe('tool-free Splash Claude page output evidence', () => {
  const sessionId = 'example-session';
  const stream = (type, fields = {}) => ({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type, ...fields } });
  const counts = { output_tokens: 48000, output_tokens_details: { thinking_tokens: 47998 } };
  const limit = (usage = counts) => stream('message_delta', { delta: { stop_reason: 'max_tokens' }, usage });
  const thinking = stream('content_block_delta', { delta: { type: 'thinking_delta', thinking: 'private reasoning' } });
  const finalReply = 'No page was generated 🧪';

  it.each([
    { name: 'first turn exhausted its output on thinking', firstTurn: [thinking, limit()], matched: true },
    { name: 'answer text was emitted', firstTurn: [thinking, stream('content_block_delta', { delta: { type: 'text_delta', text: 'An answer' } }), limit()] },
    { name: 'thinking usage is unsupported', firstTurn: [thinking, limit({ output_tokens: 48000 })] },
    { name: 'usage is empty', firstTurn: [thinking, limit({})] },
    { name: 'usage is inconsistent', firstTurn: [thinking, limit({ ...counts, output_tokens: 1 })] },
    { name: 'two top-level messages overlap', firstTurn: [thinking, stream('message_start'), limit()] },
    { name: 'the limit belongs to an unrelated session', firstTurn: [thinking, { ...limit(), session_id: 'unrelated' }] },
    { name: 'the limit belongs to a subagent', firstTurn: [thinking, { ...limit(), parent_tool_use_id: 'example-tool' }] },
    { name: 'the stop reason is unsupported', firstTurn: [thinking, stream('message_delta', { delta: { stop_reason: 'model_context_window_exceeded' }, usage: counts })] },
  ])('completes with only the final reply and matching counts when $name', async ({ firstTurn, matched }) => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    const onComplete = vi.fn();
    const onData = vi.fn();
    const prompt = 'Write a standalone HTML page from this private prompt.';
    await executeCliRun({
      runId: 'splash-page',
      provider: {
        id: 'claude-splash', type: 'cli', command: 'claude', splashBacked: true, defaultModel: 'inkling2-mini', effort: 'xhigh',
        harnessContext: { tokens: 524288 },
        envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
        args: ['--output-format=json', '--verbose'],
      },
      prompt, workspacePath: TEST_WORKSPACE, toolFree: true, maxTokens: 128_000, captureClaudeOutputLimit: true, onData, onComplete,
    });
    const [command, args, { env }] = spawn.mock.calls[0];
    expect(command).toBe('claude');
    expect(args).toEqual([
      '-p', '-', '--model', 'inkling2-mini', '--effort', 'xhigh', '--tools', '', '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}', '--setting-sources', 'user',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence',
    ]);
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('128000');
    expect(child.stdin.write).toHaveBeenCalledWith(prompt);
    const records = [
      { type: 'system', subtype: 'init', session_id: sessionId },
      { type: 'user', session_id: sessionId, message: { content: prompt } },
      stream('message_start'),
      stream('content_block_start', { content_block: { type: 'thinking' } }),
      stream('content_block_start', { content_block: { type: 'text', text: '' } }),
      ...firstTurn,
      stream('message_stop'),
      stream('message_start'),
      stream('content_block_delta', { delta: { type: 'text_delta', text: finalReply } }),
      stream('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } }),
      stream('message_stop'),
      { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: finalReply },
    ];
    const bytes = Buffer.from(records.map((row) => JSON.stringify(row)).join('\n'));
    // Split the NDJSON inside a multibyte code point and omit the final newline.
    const split = bytes.lastIndexOf(Buffer.from('🧪')) + 1;
    child.stdout.emit('data', bytes.subarray(0, split));
    child.stdout.emit('data', bytes.subarray(split));
    child.emit('close', 0);
    await flushMicrotasks();
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true, text: finalReply }));
    expect(onComplete.mock.calls[0][0].reasoningOutputLimit).toEqual(matched
      ? { stopReason: 'max_tokens', outputTokens: 48000, thinkingTokens: 47998 }
      : undefined);
    expect(onData).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('output.txt'), finalReply);
    expect(JSON.stringify(writeFile.mock.calls)).not.toMatch(/private reasoning|private prompt|example-session|unrelated|thinking_delta/);
  });
});

describe('executeCliRun — no-progress deadline', () => {
  it('lets a streaming request exceed its idle window, then stops only when it stalls', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockResolvedValue({ cpu: '1:00:01', files: '0' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-local-stall', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 900000, onComplete,
      });
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(600000);
        child.stdout.emit('data', Buffer.from('progress'));
        expect(child.kill).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(930000);
      expect(child.kill).toHaveBeenCalled();
      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        success: false, completionReason: 'timeout', error: expect.stringContaining('timed out after 900000ms with no output or process activity'),
      }));
    } finally { vi.useRealTimers(); }
  });

  it('skips sampleCliActivity while stdout or stderr emits data within each probe window', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockClear();
    sampleCliActivity.mockResolvedValue({ cpu: '1:00:01', files: '0:0' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-streaming-skip-probes', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 900000, onComplete,
      });
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(20000);
        const stream = i % 2 === 0 ? child.stdout : child.stderr;
        stream.emit('data', Buffer.from(`chunk-${i}`));
      }
      expect(sampleCliActivity).not.toHaveBeenCalled();

      // Once output goes silent for the full 30s probe window, sampling engages.
      await vi.advanceTimersByTimeAsync(30000);
      expect(sampleCliActivity).toHaveBeenCalledTimes(1);

      child.emit('close', 0, null);
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    } finally { vi.useRealTimers(); }
  });

  it('never starts an overlapping sampleCliActivity probe before the previous probe settles', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    let resolveProbe;
    sampleCliActivity.mockClear();
    sampleCliActivity.mockImplementation(() => new Promise((resolve) => { resolveProbe = resolve; }));
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-non-overlapping-probe', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 900000, onComplete,
      });

      await vi.advanceTimersByTimeAsync(30000);
      expect(sampleCliActivity).toHaveBeenCalledTimes(1);

      // Advance well past multiple 30s intervals while the first probe is still pending.
      await vi.advanceTimersByTimeAsync(120000);
      expect(sampleCliActivity).toHaveBeenCalledTimes(1);

      // Settling the first probe arms the next timeout for a fresh 30s window.
      resolveProbe({ cpu: '1:00:01', files: '0:0' });
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(29999);
      expect(sampleCliActivity).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sampleCliActivity).toHaveBeenCalledTimes(2);

      child.emit('close', 0, null);
      resolveProbe({ cpu: '1:00:02', files: '0:0' });
      await flushMicrotasks();
    } finally { vi.useRealTimers(); }
  });

  it('keeps a silent run alive while CPU or workspace file stamps advance, then terminates once flat for stallMs', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockClear();
    sampleCliActivity
      .mockResolvedValueOnce({ cpu: '1:00:01', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:02', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:02', files: '2:200' })
      .mockResolvedValue({ cpu: '1:00:02', files: '2:200' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-silent-activity', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 90000, onComplete,
      });

      // 30s baseline, 60s CPU advance, 90s workspace file advance, 120s flat (30s since last progress).
      await vi.advanceTimersByTimeAsync(120000);
      expect(child.kill).not.toHaveBeenCalled();

      // 60s more flat -> 90s total since last progress at 90s -> stalls and terminates.
      await vi.advanceTimersByTimeAsync(60000);
      expect(child.kill).toHaveBeenCalled();

      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        completionReason: 'timeout',
        error: expect.stringContaining('timed out after 90000ms with no output or process activity (stalled)'),
      }));
    } finally { vi.useRealTimers(); }
  });

  it('resets stallSample on stream output so a subsequent silent phase starts from a fresh baseline', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockClear();
    sampleCliActivity
      .mockResolvedValueOnce({ cpu: '1:00:01', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:02', files: '2:200' })
      .mockResolvedValue({ cpu: '1:00:02', files: '2:200' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-reset-baseline', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 60000, onComplete,
      });

      // t=30s: first silent baseline sample.
      await vi.advanceTimersByTimeAsync(30000);
      expect(sampleCliActivity).toHaveBeenCalledTimes(1);

      // t=35s: stdout output resets lastProgressAt=35s and clears stallSample to null.
      await vi.advanceTimersByTimeAsync(5000);
      child.stdout.emit('data', Buffer.from('hello'));

      // t=65s (30s after stdout): probe 2 returns a different sample, which must be treated as a new baseline (not progress).
      await vi.advanceTimersByTimeAsync(30000);
      expect(sampleCliActivity).toHaveBeenCalledTimes(2);
      expect(child.kill).not.toHaveBeenCalled();

      // t=95s (60s after stdout): probe 3 is flat against probe 2 -> stalls at 60s.
      await vi.advanceTimersByTimeAsync(30000);
      expect(child.kill).toHaveBeenCalled();

      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
    } finally { vi.useRealTimers(); }
  });

  it('survives a 30s stall timeout across streaming and CPU/file-active silence, then stops on genuine stall', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockClear();
    // Streaming probes at 15s, 35s, 55s are superseded by output at 20s, 40s, 60s.
    // Silent phase starts after 60s: 75s baseline -> 90s CPU advance -> 105s file advance -> 120s/135s flat stall.
    sampleCliActivity
      .mockResolvedValueOnce({ cpu: '1:00:01', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:02', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:03', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:05', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:06', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:06', files: '2:200' })
      .mockResolvedValue({ cpu: '1:00:06', files: '2:200' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-short-30s-stall-regression', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 30000, onComplete,
      });

      // Output at 20s, 40s, 60s.
      for (const chunk of ['out-20s', 'out-40s', 'out-60s']) {
        await vi.advanceTimersByTimeAsync(20000);
        child.stdout.emit('data', Buffer.from(chunk));
        expect(child.kill).not.toHaveBeenCalled();
      }

      // Active silent phase: 75s baseline, 90s CPU advance, 105s file advance.
      await vi.advanceTimersByTimeAsync(45000);
      expect(child.kill).not.toHaveBeenCalled();

      // Genuine stall: 120s (15s flat) still alive, 135s (30s flat) terminates.
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).toHaveBeenCalled();

      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        completionReason: 'timeout',
        error: expect.stringContaining('timed out after 30000ms with no output or process activity (stalled)'),
      }));
    } finally { vi.useRealTimers(); }
  });

  it('conservatively delays stall decision when the first sample after output reset is slow', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    let resolveSlowBaseline;
    sampleCliActivity.mockClear();
    sampleCliActivity
      .mockResolvedValueOnce({ cpu: '1:00:01', files: '1:100' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlowBaseline = resolve; }))
      .mockResolvedValueOnce({ cpu: '1:00:06', files: '1:100' })
      .mockResolvedValue({ cpu: '1:00:06', files: '1:100' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-slow-first-sample', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 30000, onComplete,
      });

      // Output at 20s resets baseline.
      await vi.advanceTimersByTimeAsync(20000);
      child.stdout.emit('data', Buffer.from('chunk'));

      // First post-output probe starts at 35s and takes 20s (settling at 55s, 35s >= 30s after stdout).
      await vi.advanceTimersByTimeAsync(35000);
      resolveSlowBaseline({ cpu: '1:00:05', files: '1:100' });
      await flushMicrotasks();
      expect(child.kill).not.toHaveBeenCalled();

      // Next probe at 70s shows CPU progress, keeping the active run alive.
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).not.toHaveBeenCalled();

      // Two subsequent flat probes (85s, 100s) reach 30s without progress and stop the run.
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).toHaveBeenCalled();

      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        completionReason: 'timeout',
        error: expect.stringContaining('timed out after 30000ms with no output or process activity (stalled)'),
      }));
    } finally { vi.useRealTimers(); }
  });

  it('requires a comparable CPU baseline when an initial probe returns cpu: null', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    sampleCliActivity.mockClear();
    sampleCliActivity
      .mockResolvedValueOnce({ cpu: null, files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:05', files: '1:100' })
      .mockResolvedValueOnce({ cpu: '1:00:06', files: '1:100' })
      .mockResolvedValue({ cpu: '1:00:06', files: '1:100' });
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });
    const onComplete = vi.fn();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await executeCliRun({
        runId: 'run-null-cpu-baseline', provider: { id: 'codex', command: 'codex', name: 'Fixture', args: [] },
        prompt: 'test', workspacePath: TEST_WORKSPACE, timeout: 0, stallTimeoutMs: 30000, onComplete,
      });

      // t=15s: { cpu: null, files: '1:100' } (not comparable on CPU).
      // t=30s: { cpu: '1:00:05', files: '1:100' } (first usable CPU sample -> must not kill at 30s).
      await vi.advanceTimersByTimeAsync(30000);
      expect(child.kill).not.toHaveBeenCalled();

      // t=45s: { cpu: '1:00:06', files: '1:100' } -> CPU advanced -> stays alive.
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).not.toHaveBeenCalled();

      // t=60s (15s flat), t=75s (30s flat) -> stalls and terminates.
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15000);
      expect(child.kill).toHaveBeenCalled();

      child.emit('close', null, 'SIGTERM');
      await flushMicrotasks();
    } finally { vi.useRealTimers(); }
  });
});

describe('executeCliRun — wall-clock timeout classification', () => {
  // The CLI runner kills its own child on timeout, so the close event carries
  // `exitCode: null` rather than the 124 finalizeRunRecord keys on. Without the
  // runner's own timeout verdict, the close handler scanned the output — and
  // Codex echoes the entire prompt to stdout, so one word of story prose
  // ("credit") filed a 5-minute timeout as `quota-exceeded`, benching a healthy
  // provider and spawning an investigation task.
  it.each([true, false])('classifies its own timeout with failure reporting enabled=%s', async (reports) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const onRunFailed = vi.fn();
    const onRunUnreported = vi.fn();
    setAIToolkit(fakeToolkit({ analyzeError }), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunFailed, onRunUnreported },
    });
    const onComplete = vi.fn();
    const provider = {
      id: 'codex',
      name: 'Codex CLI',
      command: 'codex',
      args: [],
      defaultModel: 'gpt-test',
      timeout: 1,
    };

    await executeCliRun({
      runId: 'run-cli-timeout',
      ...(reports ? {} : { reportFailure: false }),
      provider,
      prompt: 'A story about a designer who sends the work on without demanding credit.',
      workspacePath: TEST_WORKSPACE,
      onComplete,
    });
    // Codex echoes the prompt back on stdout, which is how the quota-shaped
    // word reaches the classifier at all.
    child.stdout.emit('data', Buffer.from('...sends the work on without demanding credit.'));
    // Let the 1ms timer fire, then settle the kill the way the OS would.
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.emit('close', null, 'SIGKILL');
    await flushMicrotasks();

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      completionReason: 'timeout',
      errorCategory: ERROR_CATEGORIES.TIMEOUT,
      errorAnalysis: expect.objectContaining({
        category: ERROR_CATEGORIES.TIMEOUT,
        // A timeout is not evidence the provider is unhealthy: it must not
        // route to the actionable/fallback handling quota-exceeded triggers.
        requiresFallback: false,
        actionable: false,
      }),
    }));
    expect(onComplete.mock.calls.at(-1)[0].error).toMatch(/timed out/i);
    expect(onRunFailed).toHaveBeenCalledTimes(reports ? 1 : 0);
    expect(onRunUnreported).toHaveBeenCalledTimes(reports ? 0 : 1);
  });
});

describe('executeCliRun — intentional cancellation', () => {
  it('refuses a stopped caller after CLI preparation before spawning and files a canceled run', async () => {
    const onRunFailed = vi.fn(); const onRunCanceled = vi.fn();
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner', hooks: { onRunFailed, onRunCanceled } });
    await expect(executeCliRun({ runId: 'run-admission', provider: { id: 'codex', type: 'cli', command: 'codex', args: [] },
      prompt: 'hello', workspacePath: TEST_WORKSPACE, beforeExecute: () => { throw new Error('Production stopped'); } }))
      .rejects.toThrow('Production stopped');
    expect(spawn).not.toHaveBeenCalled();
    expect(onRunCanceled).toHaveBeenCalledOnce(); expect(onRunFailed).not.toHaveBeenCalled();
    expect(atomicWrite).toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.objectContaining({ canceled: true, errorCategory: ERROR_CATEGORIES.CANCELED }));
  });

  it.each([1, 0])('handles shutdown exit %i without a Node signal or provider penalty', async (exitCode) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorDetection = { analyzeError: vi.fn() };
    const onRunFailed = vi.fn();
    setAIToolkit(fakeToolkit(errorDetection), {
      dataDir: '/tmp/test-runner', hooks: { onRunFailed },
    });
    const onComplete = vi.fn();
    await executeCliRun({
      runId: 'run-shutdown-code',
      provider: { id: 'codex', command: 'codex', args: [], defaultModel: 'gpt-test', timeout: 5000 },
      prompt: 'A character readily credits competence.',
      workspacePath: TEST_WORKSPACE,
      onComplete,
    });
    child.stdout.emit('data', Buffer.from('A character readily credits competence.\nturn interrupted\n'));
    markHostShuttingDown();
    child.emit('close', exitCode, null);
    await flushMicrotasks();

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining(exitCode === 0
      ? { success: true }
      : { success: false, canceled: true, completionReason: 'host-shutdown', errorCategory: ERROR_CATEGORIES.CANCELED }));
    expect(errorDetection.analyzeError).not.toHaveBeenCalled();
    expect(onRunFailed).not.toHaveBeenCalled();
  });

  it('skips output classification and provider-failure hooks after stopRun', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorDetection = { analyzeError: vi.fn() };
    const onRunFailed = vi.fn();
    const onRunCanceled = vi.fn();
    const toolkit = fakeToolkit(errorDetection);
    setAIToolkit(toolkit, {
      dataDir: '/tmp/test-runner',
      hooks: { onRunFailed, onRunCanceled },
    });
    const onComplete = vi.fn();
    const provider = {
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      defaultModel: 'gpt-test',
      timeout: 5000,
    };

    await executeCliRun({
      runId: 'run-cli-canceled',
      provider,
      prompt: 'A story about billing and credit.',
      workspacePath: TEST_WORKSPACE,
      onComplete,
    });
    await toolkit.services.runner.stopRun('run-cli-canceled');
    child.emit('close', null, 'SIGTERM');
    await flushMicrotasks();

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      canceled: true,
      completionReason: 'canceled',
      errorCategory: ERROR_CATEGORIES.CANCELED,
    }));
    expect(errorDetection.analyzeError).not.toHaveBeenCalled();
    expect(onRunFailed).not.toHaveBeenCalled();
    expect(onRunCanceled).toHaveBeenCalledWith({ runId: 'run-cli-canceled' });
  });
});

describe('executeCliRun — Codex sentinel suppression', () => {
  it('omits --model when defaultModel is codex-configured-default', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);

    const provider = {
      id: 'codex',
      command: 'codex',
      args: [],
      defaultModel: 'codex-configured-default',
      timeout: 5000,
    };

    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('output'));
      child.emit('close', 0);
    });

    await executeCliRun({ runId: 'run-1', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    const [, capturedArgs] = spawn.mock.calls.at(-1);
    expect(capturedArgs).not.toContain('--model');
    expect(capturedArgs).not.toContain('codex-configured-default');
    // Should still have the exec subcommand and stdin marker
    expect(capturedArgs).toContain('exec');
    expect(capturedArgs).toContain('-');
  });

  it('passes --model when a real model name is provided', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);

    const provider = {
      id: 'codex',
      command: 'codex',
      args: [],
      defaultModel: 'o4-mini',
      timeout: 5000,
    };

    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('output'));
      child.emit('close', 0);
    });

    await executeCliRun({ runId: 'run-2', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    const [, capturedArgs] = spawn.mock.calls.at(-1);
    const modelIdx = capturedArgs.indexOf('--model');
    expect(modelIdx).toBeGreaterThanOrEqual(0);
    expect(capturedArgs[modelIdx + 1]).toBe('o4-mini');
  });

  it('stops the CLI immediately when Claude switches to extra usage', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });

    const provider = {
      id: 'claude-code',
      name: 'Claude Code',
      command: 'claude',
      args: [],
      defaultModel: 'claude-opus-4-7',
      timeout: 60000,
    };

    const completed = new Promise((resolve) => {
      executeCliRun({ runId: 'run-extra-usage', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onData: undefined, onComplete: resolve, timeout: 60000 });
    });

    await flushMicrotasks();
    child.stderr.emit('data', Buffer.from('Now using extra '));
    expect(child.kill).not.toHaveBeenCalled();
    child.stderr.emit('data', Buffer.from('usage\n'));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    child.emit('close', null);
    const metadata = await completed;
    expect(metadata).toMatchObject({
      success: false,
      errorCategory: ERROR_CATEGORIES.USAGE_LIMIT,
      errorAnalysis: expect.objectContaining({
        category: ERROR_CATEGORIES.USAGE_LIMIT,
        requiresFallback: true,
      }),
    });
  });

  it('records failure (not success) when the fallback-killed child exits 0 in the race', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    setAIToolkit(fakeToolkit({ analyzeError }), { dataDir: '/tmp/test-runner' });

    const provider = {
      id: 'claude-code', name: 'Claude Code', command: 'claude', args: [],
      defaultModel: 'claude-opus-4-7', timeout: 60000,
    };

    const completed = new Promise((resolve) => {
      executeCliRun({ runId: 'run-fallback-exit0', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onData: undefined, onComplete: resolve, timeout: 60000 });
    });

    await flushMicrotasks();
    child.stderr.emit('data', Buffer.from('Now using extra usage\n'));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    // SIGTERM races and the child happens to exit 0 — must NOT be recorded as
    // success, or the usage-limit fallback (onRunFailed) silently never fires.
    child.emit('close', 0);
    const metadata = await completed;
    expect(metadata.success).toBe(false);
    expect(metadata.errorAnalysis).toMatchObject({ requiresFallback: true });
  });
});

describe('executeCliRun — Windows .cmd/.bat shim spawning (#1865)', () => {
  it('wraps a resolved .cmd shim via cmd.exe /c — the actual #1865 fix (never shell:true)', async () => {
    const { resolveWindowsExecutable, prepareWindowsSafeSpawn } = await import('../lib/bufferedSpawn.js');
    const resolvedPath = 'C:\\Users\\Joe\\AppData\\Roaming\\npm\\opencode.cmd';
    vi.mocked(resolveWindowsExecutable).mockReturnValueOnce(resolvedPath);
    // Exercise the REAL wrap logic (not the describe-level identity stub) so
    // this test pins the actual cmd.exe /c contract, with isWin32 forced true
    // since the host running this suite is never win32.
    const { prepareWindowsSafeSpawn: realPrepare } = await vi.importActual('../lib/bufferedSpawn.js');
    vi.mocked(prepareWindowsSafeSpawn).mockImplementationOnce((cmd, args) => realPrepare(cmd, args, true));

    const child = makeChild();
    spawn.mockReturnValue(child);

    const provider = { id: 'codex', command: 'codex', args: ['exec', '-'], timeout: 5000 };

    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('output'));
      child.emit('close', 0);
    });

    await executeCliRun({ runId: 'run-resolved', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    const [command, args, options] = spawn.mock.calls.at(-1);
    expect(command).toBe('cmd.exe');
    // buildCliArgs injects/transforms provider.args per-provider convention —
    // assert the WRAPPING contract (/c + resolved path prepended), not the
    // exact downstream arg list.
    expect(args[0]).toBe('/c');
    expect(args[1]).toBe(resolvedPath);
    // Never set shell:true — DEP0190's unescaped-join hazard. The cmd.exe
    // wrapper relies on Node's own correct non-shell argv escaping instead.
    expect(options.shell).toBeFalsy();
  });

  it('falls back to the bare command when resolution finds nothing (e.g. off win32, or not on PATH)', async () => {
    const { resolveWindowsExecutable } = await import('../lib/bufferedSpawn.js');
    vi.mocked(resolveWindowsExecutable).mockReturnValueOnce(null);

    const child = makeChild();
    spawn.mockReturnValue(child);

    const provider = { id: 'codex', command: 'codex', args: [], timeout: 5000 };

    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('output'));
      child.emit('close', 0);
    });

    await executeCliRun({ runId: 'run-unresolved', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    const [command, , options] = spawn.mock.calls.at(-1);
    expect(command).toBe('codex');
    expect(options.shell).toBeFalsy();
  });
});

describe('executeCliRun — credential-bootstrap wrapping', () => {
  it('spawns the bootstrap CLI in front of the harness when credentialBootstrap is configured', async () => {
    const { resolveWindowsExecutable } = await import('../lib/bufferedSpawn.js');
    vi.mocked(resolveWindowsExecutable).mockReturnValueOnce(null);

    const child = makeChild();
    spawn.mockReturnValue(child);

    const provider = {
      id: 'claude',
      command: 'claude',
      args: [],
      timeout: 5000,
      credentialBootstrap: { command: 'token-cli', args: ['run'], harnessId: 'claude-code', argsSeparator: '--' },
    };

    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('output'));
      child.emit('close', 0);
    });

    await executeCliRun({ runId: 'run-credential-bootstrap', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    const [command, args] = spawn.mock.calls.at(-1);
    expect(command).toBe('token-cli');
    // Exact order: bootstrap args, then the harness by its bootstrap-side id,
    // then the separator, then the harness's own argv — whose prompt-delivery
    // convention (claude's `-p -`) is still resolved against `provider.command`,
    // not the bootstrap CLI. `arrayContaining` would pass with the separator
    // after the harness args, the exact mistake the wrap exists to prevent.
    expect(args).toEqual(['run', 'claude-code', '--', '-p', '-']);
  });

  // #7496. With a bootstrap provider the direct child is the WRAPPER, not the
  // harness, and nothing obliges it to exec-replace itself. A per-pid SIGTERM
  // would then leave the harness running — possibly with
  // `--dangerously-skip-permissions` in a worktree, holding a freshly minted
  // credential — after the run is finalized and the lane released. These assert
  // the group reaches it, and that an unwrapped provider is untouched.
  const bootstrapProvider = (timeout = 5000) => ({
    id: 'claude',
    command: 'claude',
    args: [],
    timeout,
    credentialBootstrap: { command: 'token-cli', args: ['run'], argsSeparator: '--' },
  });

  it('spawns a bootstrap-wrapped child detached, so its process group is signalable', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);

    setImmediate(() => { child.emit('close', 0); });
    await executeCliRun({ runId: 'run-bootstrap-detached', provider: bootstrapProvider(), prompt: 'p', workspacePath: TEST_WORKSPACE });

    const [, , options] = spawn.mock.calls.at(-1);
    expect(options.detached).toBe(EXPECT_GROUP);
  });

  it('leaves an unwrapped provider attached — its direct child IS the harness', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);

    setImmediate(() => { child.emit('close', 0); });
    await executeCliRun({
      runId: 'run-unwrapped-attached',
      provider: { id: 'codex', command: 'codex', args: [], timeout: 5000 },
      prompt: 'p',
      workspacePath: TEST_WORKSPACE,
    });

    const [, , options] = spawn.mock.calls.at(-1);
    expect(options.detached).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('signals the whole process group on timeout for a bootstrap-wrapped run', async () => {
    // Spy so the negative pid never reaches a real process group.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = makeChild();
    child.pid = 424242;
    spawn.mockReturnValue(child);

    const run = executeCliRun({ runId: 'run-bootstrap-timeout', provider: bootstrapProvider(10), prompt: 'p', workspacePath: TEST_WORKSPACE });
    await vi.waitFor(() => expect(killSpy).toHaveBeenCalledWith(-424242, 'SIGTERM'));

    // The wrapper's own pid is never signalled directly: the group signal
    // succeeded, so killProcessTree returns without the per-pid fallback.
    expect(child.kill).not.toHaveBeenCalled();

    child.emit('close', null);
    await run;
    killSpy.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('signals only the child pid on timeout for an unwrapped run', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = makeChild();
    child.pid = 515151;
    spawn.mockReturnValue(child);

    const run = executeCliRun({
      runId: 'run-unwrapped-timeout',
      provider: { id: 'codex', command: 'codex', args: [], timeout: 10 },
      prompt: 'p',
      workspacePath: TEST_WORKSPACE,
    });
    // Wait for the positive signal (the timeout fired) before asserting the
    // group signal was never sent.
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith('SIGTERM'));
    expect(killSpy).not.toHaveBeenCalledWith(-515151, expect.anything());

    child.emit('close', null);
    await run;
    killSpy.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('registers a group-aware killable so /runs Stop reaches the harness, not just the wrapper', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const registered = [];
    const toolkit = fakeToolkit();
    toolkit.services.runner.registerExternalRun = vi.fn((runId, killable) => registered.push(killable));
    setAIToolkit(toolkit, { dataDir: '/tmp/test-runner' });

    const child = makeChild();
    child.pid = 616161;
    spawn.mockReturnValue(child);

    setImmediate(() => { child.emit('close', 0); });
    await executeCliRun({ runId: 'run-bootstrap-stop', provider: bootstrapProvider(), prompt: 'p', workspacePath: TEST_WORKSPACE });

    expect(registered).toHaveLength(1);
    // The toolkit's vendored killProcessTree has no processGroup option and
    // reaches a non-ChildProcess killable through its own .kill().
    expect(registered[0]).not.toBe(child);
    expect(registered[0].pid).toBe(616161);
    registered[0].kill('SIGTERM');
    expect(killSpy).toHaveBeenCalledWith(-616161, 'SIGTERM');
    killSpy.mockRestore();
  });

  it('registers the raw child for an unwrapped run, unchanged', async () => {
    const registered = [];
    const toolkit = fakeToolkit();
    toolkit.services.runner.registerExternalRun = vi.fn((runId, killable) => registered.push(killable));
    setAIToolkit(toolkit, { dataDir: '/tmp/test-runner' });

    const child = makeChild();
    child.pid = 717171;
    spawn.mockReturnValue(child);

    setImmediate(() => { child.emit('close', 0); });
    await executeCliRun({
      runId: 'run-unwrapped-stop',
      provider: { id: 'codex', command: 'codex', args: [], timeout: 5000 },
      prompt: 'p',
      workspacePath: TEST_WORKSPACE,
    });

    expect(registered).toEqual([child]);
  });
});

describe('executeCliRun — stdin pipe containment (#5655)', () => {
  const provider = {
    id: 'codex', command: 'codex', args: [],
    defaultModel: 'codex-configured-default', timeout: 5000,
  };

  it('guards the pipe before writing, so a dead child\'s EPIPE cannot crash the server', async () => {
    // executeCliRun runs outside the Express request lifecycle: an unlistened
    // 'error' on the stdin stream is re-thrown by Node and takes the whole
    // server process down with every live run on it.
    const child = makeChild();
    let listenersAtWriteTime = null;
    child.stdin.write = vi.fn(() => { listenersAtWriteTime = child.stdin.listenerCount('error'); });
    spawn.mockReturnValue(child);

    await executeCliRun({ runId: 'run-stdin-guard', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE });

    expect(listenersAtWriteTime).toBe(1);
    expect(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    child.emit('close', 0);
  });

  it('closes the pipe and logs when the write throws, rather than stranding the run', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const child = makeChild();
    child.stdin.write = vi.fn(() => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }); });
    spawn.mockReturnValue(child);

    const onComplete = vi.fn();
    // The synchronous throw is contained — executeCliRun still returns normally.
    await executeCliRun({ runId: 'run-stdin-throw', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onComplete });

    // A child still reading stdin must see EOF instead of waiting on a write that never lands.
    expect(child.stdin.destroy).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('run run-stdin-throw stdin write failed'));

    child.emit('close', 0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onComplete).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});

describe('executeCliRun — spawn-site error containment (#5792)', () => {
  const provider = {
    id: 'codex', command: 'codex', args: [],
    defaultModel: 'codex-configured-default', timeout: 5000,
  };

  it('contains a throwing onRunStarted instead of orphaning the spawned child', async () => {
    // Pre-fix, onRunStarted was the one hook invocation in runner.js not routed
    // through safeSettle: a throw rejected executeCliRun with the child already
    // spawned and registered, and the terminal 'error'/'close' handlers ~150
    // lines below never got wired.
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunStarted: () => { throw new Error('started hook boom'); } },
    });

    const onComplete = vi.fn();
    await expect(executeCliRun({
      runId: 'run-started-hook-throws', provider, prompt: 'test prompt',
      workspacePath: TEST_WORKSPACE, onComplete,
    })).resolves.toBe('run-started-hook-throws');

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('onRunStarted hook threw during recovery'));

    // The run is still fully wired: its terminal handler settles the caller.
    child.emit('close', 0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: true });
    errorSpy.mockRestore();
  });

  it('replays an error emitted before setup finishes into the terminal handler exactly once', async () => {
    // An unlistened 'error' on a ChildProcess is re-thrown by Node and kills the
    // server process, so the listener is claimed in the same tick as spawn() and
    // buffered until the real handler exists. onRunStarted fires inside that
    // window, which makes it a faithful stand-in for the racing child.
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: {
        onRunStarted: () => {
          child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        },
      },
    });

    const onComplete = vi.fn();
    await executeCliRun({
      runId: 'run-early-spawn-error', provider, prompt: 'test prompt',
      workspacePath: TEST_WORKSPACE, onComplete,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: false, errorCategory: 'spawn_error' });

    // Node commonly follows a failed spawn's 'error' with 'close'; the run stays settled once.
    child.emit('close', null);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onComplete).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});

describe('executeCliRun — close handler crash guard', () => {
  // Drive a codex run whose first write (output) succeeds and second write
  // (metadata) rejects, so the close handler's recovery path runs. Returns the
  // onComplete spy + console.error spy for assertions.
  async function runWithMetadataWriteFailure(runId, { hooks } = {}) {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFile
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('ENOSPC: disk full'));
    if (hooks) setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner', hooks });

    const provider = {
      id: 'codex', command: 'codex', args: [],
      defaultModel: 'codex-configured-default', timeout: 5000,
    };
    const onComplete = vi.fn();
    await executeCliRun({ runId, provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onComplete });

    child.stdout.emit('data', Buffer.from('output'));
    child.emit('close', 0);
    await new Promise((resolve) => setImmediate(resolve)); // let the detached handler settle
    return { onComplete, errorSpy };
  }

  it('does not crash and still settles the caller when a metadata write fails on close', async () => {
    const { onComplete, errorSpy } = await runWithMetadataWriteFailure('run-write-fail');

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('run-write-fail close handler error'));
    // The caller must still be settled with failure metadata, not left hanging.
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: false, errorCategory: 'finalization_error' });
    errorSpy.mockRestore();
  });

  it('still settles onComplete when the recovery onRunFailed hook itself throws', async () => {
    // Metadata write fails AND the recovery onRunFailed hook throws — the
    // caller must STILL be settled (the hook must not block onComplete).
    const { onComplete, errorSpy } = await runWithMetadataWriteFailure('run-hook-throws', {
      hooks: { onRunFailed: () => { throw new Error('hook boom'); } },
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: false, errorCategory: 'finalization_error' });
    errorSpy.mockRestore();
  });

  it('does not flip a successful run to failed when onRunCompleted throws', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Writes succeed (success path runs); the success hook throws — the caller
    // must still receive success:true, not a finalization-failure flip.
    writeFile.mockResolvedValue(undefined);
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunCompleted: () => { throw new Error('hook boom'); } },
    });

    const provider = {
      id: 'codex', command: 'codex', args: [],
      defaultModel: 'codex-configured-default', timeout: 5000,
    };
    const onComplete = vi.fn();
    await executeCliRun({ runId: 'run-success-hook-throws', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onComplete });

    child.stdout.emit('data', Buffer.from('output'));
    child.emit('close', 0);
    await new Promise((resolve) => setImmediate(resolve));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: true });
    errorSpy.mockRestore();
  });

  it('observes a rejected promise from an async completion hook (no unhandled rejection)', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFile.mockResolvedValue(undefined);
    // An async hook that REJECTS — safeSettle must attach a .catch so it does
    // not escape as an unhandled rejection, and onComplete must still settle.
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunCompleted: () => Promise.reject(new Error('async hook boom')) },
    });

    const provider = {
      id: 'codex', command: 'codex', args: [],
      defaultModel: 'codex-configured-default', timeout: 5000,
    };
    const onComplete = vi.fn();
    await executeCliRun({ runId: 'run-async-hook-rejects', provider, prompt: 'test prompt', workspacePath: TEST_WORKSPACE, onComplete });

    child.stdout.emit('data', Buffer.from('output'));
    child.emit('close', 0);
    await new Promise((resolve) => setImmediate(resolve));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: true });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('onRunCompleted hook threw during recovery'));
    errorSpy.mockRestore();
  });

  it('finalizes a spawn error exactly once when error is followed by close', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onRunFailed = vi.fn();
    const onComplete = vi.fn();
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunFailed },
    });
    readFile.mockResolvedValueOnce(JSON.stringify({
      id: 'run-spawn-error',
      providerId: 'configured-provider',
      providerName: 'Configured Provider',
      model: 'configured-model',
      workspacePath: '/configured/workspace',
      workspaceName: 'configured-workspace',
      source: 'test-source',
      startTime: '2026-07-10T00:00:00.000Z',
    }));

    const provider = {
      id: 'codex', name: 'Codex', command: 'codex', args: [],
      defaultModel: 'codex-configured-default', timeout: 5000,
    };
    await executeCliRun({
      runId: 'run-spawn-error',
      provider,
      prompt: 'test prompt',
      workspacePath: TEST_WORKSPACE,
      onComplete,
    });

    child.emit('error', new Error('spawn ENOENT'));
    child.emit('close', -1);

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onRunFailed).toHaveBeenCalledTimes(1);
    const metadataWrites = atomicWrite.mock.calls.filter(([path]) => path.endsWith('metadata.json'));
    expect(metadataWrites).toHaveLength(1);

    const persisted = metadataWrites[0][1];
    expect(persisted).toMatchObject({
      id: 'run-spawn-error',
      providerId: 'configured-provider',
      providerName: 'Configured Provider',
      model: 'configured-model',
      workspacePath: '/configured/workspace',
      workspaceName: 'configured-workspace',
      source: 'test-source',
      exitCode: -1,
      success: false,
      error: 'Spawn failed: spawn ENOENT',
      errorCategory: 'spawn_error',
    });
    expect(onComplete).toHaveBeenCalledWith(persisted);
    errorSpy.mockRestore();
  });
});

describe('buildCliArgs — claude-code defaultModel honoring', () => {
  it('appends --model <id> after `-p -` for claude-code', () => {
    const provider = { id: 'claude-code', command: 'claude', args: [], defaultModel: 'claude-opus-4-7' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['-p', '-', '--model', 'claude-opus-4-7']);
  });

  it('omits --model when defaultModel is unset', () => {
    const provider = { id: 'claude-code', command: 'claude', args: [], defaultModel: null };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['-p', '-']);
  });

  it('respects a user-baked --model in provider.args and does NOT duplicate', () => {
    const provider = {
      id: 'claude-code',
      command: 'claude',
      args: ['--model', 'claude-sonnet-4-5'],
      defaultModel: 'claude-opus-4-7',
    };
    const args = buildCliArgs(provider);
    // baked model wins, no extra trailing flag
    expect(args).toEqual(['--model', 'claude-sonnet-4-5', '-p', '-']);
    expect(args.filter((a) => a === '--model').length).toBe(1);
  });

  it('respects a user-baked --model=value joined form', () => {
    const provider = {
      id: 'claude-code',
      command: 'claude',
      args: ['--model=claude-sonnet-4-5'],
      defaultModel: 'claude-opus-4-7',
    };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--model=claude-sonnet-4-5', '-p', '-']);
  });
});

describe('buildCliArgs — gemini-cli defaultModel honoring', () => {
  it('appends -m <id> for legacy gemini-cli', () => {
    const provider = { id: 'gemini-cli', command: 'gemini', args: [], defaultModel: 'gemini-2.5-pro' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['-m', 'gemini-2.5-pro']);
  });

  it('omits -m when defaultModel is unset', () => {
    const provider = { id: 'gemini-cli', command: 'gemini', args: [], defaultModel: null };
    const args = buildCliArgs(provider);
    expect(args).toEqual([]);
  });

  it('respects a user-baked -m in provider.args', () => {
    const provider = {
      id: 'gemini-cli',
      command: 'gemini',
      args: ['-m', 'gemini-2.0-flash'],
      defaultModel: 'gemini-2.5-pro',
    };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['-m', 'gemini-2.0-flash']);
    expect(args.filter((a) => a === '-m').length).toBe(1);
  });

  it('respects a user-baked --model in provider.args (long-form)', () => {
    const provider = {
      id: 'gemini-cli',
      command: 'gemini',
      args: ['--model', 'gemini-2.0-flash'],
      defaultModel: 'gemini-2.5-pro',
    };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--model', 'gemini-2.0-flash']);
  });
});

describe('buildCliArgs — antigravity-cli headless mode', () => {
  it('uses agy print mode and does not pass model flags', () => {
    const provider = { id: 'antigravity-cli', command: 'agy', args: [], defaultModel: 'antigravity-configured-default' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--dangerously-skip-permissions', '--print']);
  });

  it('strips legacy Gemini flags during invocation', () => {
    const provider = { id: 'antigravity-cli', command: 'agy', args: ['--yolo', '-m', 'gemini-2.5-pro', '--output-format', 'text'], defaultModel: 'antigravity-configured-default' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--dangerously-skip-permissions', '--print']);
  });
});

describe('buildCliArgs — codex (regression coverage for the existing logic)', () => {
  it('omits --model when defaultModel is the sentinel', () => {
    const provider = { id: 'codex', command: 'codex', args: [], defaultModel: 'codex-configured-default' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['exec', '-c', 'check_for_update_on_startup=false', '-']);
  });

  it('appends --model when a real model is given', () => {
    const provider = { id: 'codex', command: 'codex', args: [], defaultModel: 'o4-mini' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['exec', '-c', 'check_for_update_on_startup=false', '--model', 'o4-mini', '-']);
  });
});

describe('buildCliArgs — strips dangling --model from baseArgs before injecting', () => {
  it('drops a bare --model at end of args (claude-code) and appends the valid one', () => {
    const provider = { id: 'claude-code', command: 'claude', args: ['--model'], defaultModel: 'sonnet-3.7' };
    const args = buildCliArgs(provider);
    // Bare --model would survive into argv and conflict with our injected
    // --model sonnet-3.7. The sanitizer drops it so only the valid pair remains.
    expect(args).toEqual(['-p', '-', '--model', 'sonnet-3.7']);
  });

  it('drops a --model followed by another flag (gemini-cli) and appends the valid one', () => {
    const provider = { id: 'gemini-cli', command: 'gemini', args: ['-m', '--other'], defaultModel: 'gemini-flash' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--other', '-m', 'gemini-flash']);
  });

  it('drops an empty joined model flag (--model=) and appends the valid one', () => {
    const provider = { id: 'claude-code', command: 'claude', args: ['--model='], defaultModel: 'sonnet-3.7' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['-p', '-', '--model', 'sonnet-3.7']);
  });

  it('drops dangling --model on codex too (regression)', () => {
    const provider = { id: 'codex', command: 'codex', args: ['--model'], defaultModel: 'o4-mini' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['exec', '-c', 'check_for_update_on_startup=false', '--model', 'o4-mini', '-']);
  });

  it('preserves a properly-pinned --model and does NOT inject our own', () => {
    const provider = { id: 'claude-code', command: 'claude', args: ['--model', 'baked-in'], defaultModel: 'would-be-ignored' };
    const args = buildCliArgs(provider);
    expect(args).toEqual(['--model', 'baked-in', '-p', '-']);
  });
});

describe('hasModelFlag', () => {
  it('detects separated long form (--model X)', () => {
    expect(hasModelFlag(['--model', 'foo'])).toBe(true);
  });
  it('detects separated short form (-m X)', () => {
    expect(hasModelFlag(['-m', 'foo'])).toBe(true);
  });
  it('detects joined long form (--model=X)', () => {
    expect(hasModelFlag(['--model=foo'])).toBe(true);
  });
  it('detects joined short form (-m=X)', () => {
    expect(hasModelFlag(['-m=foo'])).toBe(true);
  });
  it('returns false when no model flag is present', () => {
    expect(hasModelFlag(['--other', 'foo'])).toBe(false);
    expect(hasModelFlag([])).toBe(false);
  });
  it('returns false for non-array input', () => {
    expect(hasModelFlag(null)).toBe(false);
    expect(hasModelFlag(undefined)).toBe(false);
    expect(hasModelFlag('--model foo')).toBe(false);
  });
  it('returns false for a separated flag at end of argv (no value follows)', () => {
    expect(hasModelFlag(['--model'])).toBe(false);
    expect(hasModelFlag(['-m'])).toBe(false);
    expect(hasModelFlag(['--other', '--model'])).toBe(false);
  });
  it('returns false when the value following looks like another flag', () => {
    expect(hasModelFlag(['--model', '--other'])).toBe(false);
    expect(hasModelFlag(['-m', '-x'])).toBe(false);
  });
  it('returns false for an empty joined value (--model= / -m=)', () => {
    expect(hasModelFlag(['--model='])).toBe(false);
    expect(hasModelFlag(['-m='])).toBe(false);
  });
});

describe('extractBakedModel', () => {
  it('extracts from separated long form', () => {
    expect(extractBakedModel(['--model', 'sonnet-3.7'])).toBe('sonnet-3.7');
  });
  it('extracts from separated short form', () => {
    expect(extractBakedModel(['-m', 'gemini-2.5-pro'])).toBe('gemini-2.5-pro');
  });
  it('extracts from joined long form', () => {
    expect(extractBakedModel(['--model=opus-4.7'])).toBe('opus-4.7');
  });
  it('extracts from joined short form', () => {
    expect(extractBakedModel(['-m=gemini-flash'])).toBe('gemini-flash');
  });
  it('returns null when separated form has no value following the flag', () => {
    expect(extractBakedModel(['--model'])).toBe(null);
  });
  it('returns null when the value following looks like another flag (matches hasModelFlag)', () => {
    // Without this guard, extractBakedModel would extract '--other' as the
    // model id while hasModelFlag returned false, leaving the two functions
    // out of sync. Both must agree on what counts as a real pin.
    expect(extractBakedModel(['--model', '--other'])).toBe(null);
    expect(extractBakedModel(['-m', '-x'])).toBe(null);
  });
  it('returns null when no model flag is present', () => {
    expect(extractBakedModel(['--other', 'foo'])).toBe(null);
    expect(extractBakedModel([])).toBe(null);
  });
  it('returns null for non-array input', () => {
    expect(extractBakedModel(null)).toBe(null);
    expect(extractBakedModel(undefined)).toBe(null);
  });
  it('returns the FIRST baked flag when more than one is present', () => {
    expect(extractBakedModel(['--model', 'first', '-m', 'second'])).toBe('first');
  });
});

// emitRunStarted's payload-flattening contract is consumed by tuiPromptRunner.js
// (and any future non-toolkit execution path) — the TUI tests mock emitRunStarted
// itself, so this is the only place the `name || id` and `model ?? defaultModel`
// fallbacks are pinned. A regression here would silently break run-tracking
// attribution without any other suite catching it.
describe('emitRunStarted — payload-flattening contract', () => {
  function captureHook() {
    const onRunStarted = vi.fn();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner', hooks: { onRunStarted } });
    return onRunStarted;
  }

  it('prefers provider.name over provider.id when both are present', () => {
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r1',
      provider: { name: 'codex', id: 'codex-id', defaultModel: 'gpt-5' },
      model: 'gpt-4o',
    });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r1', provider: 'codex', model: 'gpt-4o' });
  });

  it('falls back to provider.id when provider.name is missing', () => {
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r2',
      provider: { id: 'gemini-cli', defaultModel: 'gemini-2.5-pro' },
      model: 'gemini-2.0-flash',
    });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r2', provider: 'gemini-cli', model: 'gemini-2.0-flash' });
  });

  it('uses the explicit model argument when given (overrides provider.defaultModel)', () => {
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r3',
      provider: { name: 'claude-code', defaultModel: 'claude-opus-4-7' },
      model: 'claude-sonnet-4-6',
    });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r3', provider: 'claude-code', model: 'claude-sonnet-4-6' });
  });

  it('falls back to provider.defaultModel when model is undefined', () => {
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r4',
      provider: { name: 'codex', defaultModel: 'codex-configured-default' },
      model: undefined,
    });
    expect(onRunStarted).toHaveBeenCalledWith({
      runId: 'r4',
      provider: 'codex',
      model: 'codex-configured-default',
    });
  });

  it('falls back to provider.defaultModel when model is null (?? semantics)', () => {
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r5',
      provider: { name: 'codex', defaultModel: 'o4-mini' },
      model: null,
    });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r5', provider: 'codex', model: 'o4-mini' });
  });

  it('keeps an empty-string model rather than falling back (?? treats "" as defined)', () => {
    // Guards the ?? semantics — if this ever flips to ||, intentionally-empty
    // models would be silently rewritten to defaultModel.
    const onRunStarted = captureHook();
    emitRunStarted({
      runId: 'r6',
      provider: { name: 'codex', defaultModel: 'o4-mini' },
      model: '',
    });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r6', provider: 'codex', model: '' });
  });

  it('emits undefined provider/model when provider is missing entirely', () => {
    const onRunStarted = captureHook();
    emitRunStarted({ runId: 'r7', provider: undefined, model: undefined });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'r7', provider: undefined, model: undefined });
  });

  it('is a no-op when no onRunStarted hook is registered', () => {
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner' });
    expect(() => emitRunStarted({
      runId: 'r8',
      provider: { name: 'codex', defaultModel: 'o4-mini' },
      model: 'gpt-4',
    })).not.toThrow();
  });

  it('contains a throwing onRunStarted hook instead of rejecting the TUI spawn path (#6002)', () => {
    // emitRunStarted fires after the PTY is already registered in the
    // active-run map (tuiPromptRunner.js), so a throw here would reject the
    // spawn with a live PTY and no terminal settlement — the same orphaned
    // shape #5792 closed for the CLI path.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setAIToolkit(fakeToolkit(), {
      dataDir: '/tmp/test-runner',
      hooks: { onRunStarted: () => { throw new Error('tui started hook boom'); } },
    });
    expect(() => emitRunStarted({
      runId: 'r-tui-throw',
      provider: { name: 'codex', defaultModel: 'gpt-5' },
      model: 'gpt-4o',
    })).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('onRunStarted hook threw during recovery'));
    errorSpy.mockRestore();
  });
});

describe('executeCliRun — workspace validation (#3180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner' });
  });

  const provider = { id: 'codex', name: 'Codex', command: 'codex', args: [], timeout: 5000 };

  // The bug: a workspace that doesn't exist used to fall through to spawn(),
  // which quietly ran the agent in the PortOS checkout. A prompt naming a
  // relative file then wrote into the wrong repo with no error anywhere.
  // Also asserts the call RESOLVES rather than rejecting: the /runs route
  // invokes executeCliRun without awaiting it, so a bare throw would surface
  // only as an unhandled rejection and leave the run looking stuck.
  it('fails the run instead of spawning when the workspace does not exist', async () => {
    const onComplete = vi.fn();
    const onData = vi.fn();

    await expect(executeCliRun({
      runId: 'run-bad-workspace',
      provider,
      prompt: 'test prompt',
      workspacePath: '/definitely/not/a/real/repo/path',
      onData,
      onComplete,
    })).resolves.toBeUndefined();

    expect(spawn).not.toHaveBeenCalled();
    expect(onData).toHaveBeenCalledWith(expect.stringContaining('Workspace path does not exist'));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ success: false });
  });
});

describe('resolveRunCwd — callback containment (#3180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner' });
  });

  // /runs never awaits its executor, so a throwing onComplete here would reject
  // resolveRunCwd AFTER the failed run was persisted — landing as the unhandled
  // rejection and hung-looking run this helper exists to prevent.
  it('does not reject when the caller onComplete throws on the failure path', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onComplete = vi.fn(() => { throw new Error('caller exploded'); });

    await expect(runner.resolveRunCwd({
      runId: 'run-cb-throws',
      workspacePath: '/definitely/not/a/real/repo/path',
      label: 'Run cb',
      onComplete,
    })).resolves.toMatchObject({ failure: expect.objectContaining({ success: false }) });

    expect(onComplete).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it('does not reject when the caller onComplete rejects asynchronously', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onComplete = vi.fn(async () => { throw new Error('async caller exploded'); });

    await expect(runner.resolveRunCwd({
      runId: 'run-cb-rejects',
      workspacePath: '/definitely/not/a/real/repo/path',
      label: 'Run cb2',
      onComplete,
    })).resolves.toBeTruthy();
    errSpy.mockRestore();
  });

  // The whitespace-only repoPath z.string().min(1) still lets through.
  it('fails the run for a whitespace-only workspace rather than using the root', async () => {
    const onComplete = vi.fn();
    const { failure, cwd } = await runner.resolveRunCwd({
      runId: 'run-blank-ws', workspacePath: '   ', label: 'Run blank', onComplete,
    });
    expect(cwd).toBeUndefined();
    expect(failure).toMatchObject({ success: false });
    expect(failure.error).toMatch(/blank/);
  });
});

// launchModel is the model the child actually runs: a `--model` baked into
// provider.args wins over provider.defaultModel. Ollama context setup, the
// child env and the onRunStarted hook must all see that model, not the default.
describe('executeCliRun — launchModel threading for a baked --model', () => {
  const bakedProvider = {
    id: 'claude-ollama', name: 'claude-ollama', command: 'claude', ollamaBacked: true, timeout: 5000,
    args: ['--model', 'baked-model'], defaultModel: 'default-model',
  };

  it('passes the baked launchModel to Ollama context setup and onRunStarted', async () => {
    const { ensureOllamaAgentContext } = await import('./ollamaAgentContext.js');
    const onRunStarted = vi.fn();
    setAIToolkit(fakeToolkit(), { dataDir: '/tmp/test-runner', hooks: { onRunStarted } });
    const child = makeChild();
    child.pid = 123458;
    spawn.mockReturnValueOnce(child);

    await executeCliRun({ runId: 'baked-model-run', provider: bakedProvider, prompt: 'Example', workspacePath: TEST_WORKSPACE, onComplete: vi.fn() });
    expect(ensureOllamaAgentContext).toHaveBeenCalledWith(bakedProvider, { model: 'baked-model' });
    expect(onRunStarted).toHaveBeenCalledWith({ runId: 'baked-model-run', provider: 'claude-ollama', model: 'baked-model' });

    child.emit('exit', 0, null);
  });
});

// #17341: an Ollama-backed CLI run is in-flight daemon work for its child's
// lifetime, so another agent's context reload defers instead of restarting
// Ollama under it.
describe('executeCliRun — in-flight Ollama registration', () => {
  const ollamaProvider = { id: 'claude-ollama', command: 'claude', ollamaBacked: true, timeout: 5000 };

  it('registers after the context is prepared, before spawn, and releases when the child exits', async () => {
    const { beginOllamaAgentWork, ensureOllamaAgentContext } = await import('./ollamaAgentContext.js');
    const release = vi.fn();
    beginOllamaAgentWork.mockResolvedValueOnce(release);
    const child = makeChild();
    child.pid = 123457;
    spawn.mockReturnValueOnce(child);

    await executeCliRun({ runId: 'ollama-run', provider: ollamaProvider, prompt: 'Example', workspacePath: TEST_WORKSPACE, onComplete: vi.fn() });
    expect(beginOllamaAgentWork).toHaveBeenCalledWith(ollamaProvider);
    expect(ensureOllamaAgentContext.mock.invocationCallOrder[0]).toBeLessThan(beginOllamaAgentWork.mock.invocationCallOrder[0]);
    expect(beginOllamaAgentWork.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0]);
    expect(release).not.toHaveBeenCalled();

    child.emit('exit', 0, null);
    expect(release).toHaveBeenCalledOnce();
    child.emit('close', 0);
    await flushMicrotasks();
  });

  it('checks admission after waiting for the Ollama daemon and releases a refused hold', async () => {
    const { beginOllamaAgentWork } = await import('./ollamaAgentContext.js');
    const prepared = Promise.withResolvers();
    const release = vi.fn();
    const controller = new AbortController();
    beginOllamaAgentWork.mockReturnValueOnce(prepared.promise);

    const running = executeCliRun({
      runId: 'ollama-canceled', provider: ollamaProvider, prompt: 'Example', workspacePath: TEST_WORKSPACE,
      beforeExecute: () => controller.signal.throwIfAborted(),
    });
    const settled = expect(running).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(beginOllamaAgentWork).toHaveBeenCalledWith(ollamaProvider));
    controller.abort();
    prepared.resolve(release);
    await settled;
    expect(release).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not register a cloud CLI run', async () => {
    const { beginOllamaAgentWork } = await import('./ollamaAgentContext.js');
    const child = makeChild();
    child.pid = 123458;
    spawn.mockReturnValueOnce(child);
    await executeCliRun({ runId: 'cloud-run', provider: { id: 'example', command: 'codex', timeout: 5000 }, prompt: 'Example', workspacePath: TEST_WORKSPACE, onComplete: vi.fn() });
    expect(beginOllamaAgentWork).not.toHaveBeenCalled();
    child.emit('close', 0);
    await flushMicrotasks();
  });
});
