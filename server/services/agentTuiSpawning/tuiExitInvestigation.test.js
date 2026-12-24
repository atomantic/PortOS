/**
 * Synthetic runner-to-investigation coverage for nonzero CoS TUI shell exits (#21973).
 *
 * Exercises the real session controller, raw PTY spooler, failure analyzer,
 * retry decision, and investigation-task builder together so regressions in
 * exit-status propagation, provider/model attribution, structured-error
 * priority, or transcript redaction fail here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../cos/cosEvents.js', () => ({ emitLog: vi.fn() }));
vi.mock('../cos/cosState.js', () => ({ getConfig: vi.fn().mockResolvedValue({ autoApproveInvestigations: true }) }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn().mockResolvedValue('fixture-local'), UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../cos/cosTaskStore.js', () => ({ addTask: vi.fn(), updateTask: vi.fn(), getAllTasks: vi.fn() }));
vi.mock('../ownTextDecisions.js', () => ({
  resolveOwnTextMode: vi.fn().mockResolvedValue('disabled'),
  measureOwnTextDecision: vi.fn(),
  askOwnTextDecision: vi.fn(),
}));
vi.mock('../cos/cosAgentLifecycle.js', () => ({ appendAgentOutputLines: vi.fn().mockResolvedValue(undefined) }));

import { addTask, getAllTasks } from '../cos/cosTaskStore.js';
import { __resetInvestigationCircuit } from '../investigationTaskProducer.js';
import { MAX_TASK_RETRIES, resolveFailedTaskUpdate } from '../agent/agentErrorAnalysis.js';
import { createOutputSpooler } from './outputSpooler.js';
import { resolveErrorAnalysis } from './finalizeHelpers.js';
import { createTuiSessionController } from './sessionController.js';

const TUI_CONFIG = {
  command: 'agy',
  spawnCommand: '/usr/local/bin/agy',
  spawnArgs: [],
  commandLine: 'agy',
  promptDelayMs: 50,
};

describe('TUI nonzero shell-exit runner-to-investigation path (#21973)', () => {
  let dir;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    dir = await mkdtemp(join(tmpdir(), 'tui-exit-investigation-'));
    addTask.mockResolvedValue({ id: 'inv-21973' });
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
    __resetInvestigationCircuit();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  function buildRunnerHarness({ task, provider, model, prompt }) {
    const rawFile = join(dir, 'raw.txt');
    const outputFile = join(dir, 'output.txt');
    const spooler = createOutputSpooler({ agentId: 'agent-21973', outputFile, rawFile, prompt });
    let capturedFinalize = null;

    const controller = createTuiSessionController({
      agentId: 'agent-21973',
      task,
      runId: 'run-21973',
      model,
      provider,
      tuiConfig: TUI_CONFIG,
      launchShape: { loginShell: false },
      cwd: dir,
      rawFile,
      prompt,
      prOwnership: { prClaimExpected: false },
      mergeGateIsOwed: false,
      spooler,
      session: {
        write: vi.fn(),
        paste: vi.fn(),
        isAlive: vi.fn().mockReturnValue(true),
        kill: vi.fn().mockResolvedValue(undefined),
      },
      persistence: {
        updateAgent: vi.fn().mockResolvedValue(undefined),
        readRunRecord: vi.fn().mockReturnValue({ startedAt: Date.now() - 6000, pid: 4242 }),
        releaseRunRecord: vi.fn().mockResolvedValue(undefined),
      },
      sentinel: {
        path: join(dir, '.agent-done-agent-21973'),
        exists: vi.fn().mockReturnValue(false),
        read: vi.fn().mockResolvedValue(''),
        remove: vi.fn().mockResolvedValue(undefined),
        watch: vi.fn(() => vi.fn()),
      },
      finalization: {
        shouldAbandonRun: () => false,
        finalizeRunCommon: ({ success, error }) => ({
          outcome: 'finalize', finalSuccess: success, finalError: error, terminatedByUser: false,
        }),
        resolveErrorAnalysis,
        finalizeAgent: vi.fn(async (payload) => {
          capturedFinalize = payload;
          await resolveFailedTaskUpdate(payload.task, payload.errorAnalysis, payload.agentId);
          return { success: false };
        }),
        runCompletionCleanup: vi.fn().mockResolvedValue(undefined),
      },
    });

    return { controller, getCapturedFinalize: () => capturedFinalize };
  }

  it('reports numeric exit 2 and recorded provider/model on a repaint-only tail without leaking private paths or raw transcript content', async () => {
    const task = {
      id: 'task-swarm-21973',
      description: 'Claim issue #21973',
      metadata: { failureCount: MAX_TASK_RETRIES - 1 },
    };
    const prompt = 'Claim issue and ship the fix.';
    const { controller, getCapturedFinalize } = buildRunnerHarness({
      task,
      provider: { id: 'antigravity-cli', name: 'Antigravity', type: 'tui', command: 'agy' },
      model: 'gemini-4-neon',
      prompt,
    });

    controller.attachSession({ sessionId: 'sess-21973', pid: 4242 });
    controller.markCommandInjected();
    await controller.handleData('\x1b[?2004h');
    await vi.advanceTimersByTimeAsync(100);
    await controller.handleData(prompt);
    await vi.advanceTimersByTimeAsync(100);

    // Earlier raw transcript content that must stay out of the investigation report,
    // followed by enough repaint/progress lines to form a repaint-only tail.
    await controller.handleData('RAW_TRANSCRIPT_SECRET_LINE_DO_NOT_LEAK_9911\n');
    const redrawLines = Array.from({ length: 220 }, (_, i) =>
      `\x1b[2K\rWorker ${i % 3 + 1}: syncing /Users/alice/private-workspace/worker-${i}.log\r${i}s`
    ).join('\n');
    await controller.handleData(`${redrawLines}\r6s\r7s\r8s`);

    await controller.handleExit({ exitCode: 2, killed: false, signal: null });

    const finalized = getCapturedFinalize();
    expect(finalized).toMatchObject({
      success: false,
      exitCode: 2,
      completionReason: 'shell-exit',
      error: 'TUI session exited with code 2',
      errorAnalysis: expect.objectContaining({
        category: 'unknown',
        actionable: false,
        origin: 'output-scan',
        exitCode: 2,
        providerId: 'antigravity-cli',
        configuredModel: 'gemini-4-neon',
        message: 'TUI session exited with code 2',
      }),
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const description = addTask.mock.calls[0][0].description;
    const headline = description.split('\n')[0];
    expect(headline).toContain('Task failed 3 times: TUI session exited with code 2');
    expect(headline).not.toMatch(/\b[678]s\b/);
    expect(description).toContain('- **Classification**: unknown — Task failed 3 times: TUI session exited with code 2');
    expect(description).toContain('- **Provider/model**: antigravity-cli/gemini-4-neon');
    expect(description).not.toContain('not attributed');
    expect(description).not.toContain('/Users/alice/private-workspace');
    expect(description).not.toContain('RAW_TRANSCRIPT_SECRET_LINE_DO_NOT_LEAK_9911');
  });

  it('keeps structured provider error classification and diagnostic priority on exit 2', async () => {
    const task = {
      id: 'task-provider-21973',
      description: 'Claim issue #21973',
      metadata: { failureCount: MAX_TASK_RETRIES - 1 },
    };
    const prompt = 'Claim issue and ship the fix.';
    const { controller, getCapturedFinalize } = buildRunnerHarness({
      task,
      provider: { id: 'antigravity-cli', name: 'Antigravity', type: 'tui', command: 'agy' },
      model: 'gemini-4-neon',
      prompt,
    });

    controller.attachSession({ sessionId: 'sess-21973-2', pid: 4243 });
    controller.markCommandInjected();
    await controller.handleData('\x1b[?2004h');
    await vi.advanceTimersByTimeAsync(100);
    await controller.handleData(prompt);
    await vi.advanceTimersByTimeAsync(100);

    await controller.handleData('\nWorking on task...\nAPI Error: 429 Too Many Requests\nRetry-After: 45\n');
    await controller.handleExit({ exitCode: 2, killed: false, signal: null });

    const finalized = getCapturedFinalize();
    expect(finalized.errorAnalysis).toMatchObject({
      category: 'rate-limit',
      origin: 'provider',
      exitCode: 2,
      providerId: 'antigravity-cli',
      configuredModel: 'gemini-4-neon',
    });
    expect(finalized.errorAnalysis.message).not.toBe('TUI session exited with code 2');
  });
});
