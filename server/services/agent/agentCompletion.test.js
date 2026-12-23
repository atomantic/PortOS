import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Mock dependencies before importing the module under test
// getConfig moved to cosState.js (cos.js re-exports it) to break an import
// cycle, and agentCompletion.js imports it from there — so this mock has to
// name cosState.js or it intercepts nothing and the real loadState() runs,
// reading data/cos/ and asserting against the running install's config.
// importOriginal keeps cosState's other exports intact; only getConfig is stubbed.
vi.mock('../cos/cosState.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getConfig: vi.fn().mockResolvedValue({ appReviewCooldownMs: 1800000 })
}));
vi.mock('../appActivity.js', () => ({
  startAppCooldown: vi.fn().mockResolvedValue(undefined),
  updateAppActivity: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('../cos/cosEvents.js', () => ({
  emitLog: vi.fn()
}));
const createMemory = vi.hoisted(() => vi.fn(async (data) => ({ id: 'mem-example', ...data })));
vi.mock('../memory/memoryBackend.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createMemory
}));
vi.mock('../malwareScanReports.js', () => ({
  finalizeMalwareScan: vi.fn().mockResolvedValue(null)
}));

import { processAgentCompletion } from './agentCompletion.js';
import { privateSecurityScratchCwd } from '../../lib/privateSecuritySandbox.js';
import * as appActivity from '../appActivity.js';
import { getConfig } from '../cos/cosState.js';
import { finalizeMalwareScan } from '../malwareScanReports.js';

// Completion scans no transcript for memories (#25801), and the two steps that
// shared that path must still run.
describe('processAgentCompletion - malware scan and app cooldown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('finalizes the malware scan and starts the app cooldown for a successful run', async () => {
    const task = {
      id: 'task-scan-test',
      metadata: { app: 'example-app', malwareScan: { linkId: 'link-1', reportId: '11111111-1111-4111-8111-111111111111' } }
    };
    // The transcript carries a block the retired scan would have stored.
    await processAgentCompletion('agent-scan-test', task, true,
      `<MEMORY type="fact" confidence="0.99">The sample report names an owner for each follow-up.</MEMORY> ${'x'.repeat(200)}`);

    expect(createMemory).not.toHaveBeenCalled();
    expect(finalizeMalwareScan).toHaveBeenCalledExactlyOnceWith({ agentId: 'agent-scan-test', task, success: true });
    expect(appActivity.startAppCooldown).toHaveBeenCalledExactlyOnceWith('example-app', 1800000);
  });
});

describe('processAgentCompletion - cooldown handling for recovery tasks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps a private assessment out of app improvement scoring', async () => {
    await processAgentCompletion('agent-private-test', {
      metadata: { analysisType: 'private-security-assessment', app: 'example' },
    }, true);
    expect(appActivity.startAppCooldown).not.toHaveBeenCalled();
  });

  it('deletes the private source copy when the assessment ends', async () => {
    const agentId = `agent-private-scratch-${process.pid}`;
    const scratch = privateSecurityScratchCwd(agentId);
    await mkdir(scratch, { recursive: true });
    try {
      await writeFile(join(scratch, 'sample.js'), '// synthetic source');
      await processAgentCompletion(agentId, { metadata: { analysisType: 'private-security-assessment' } }, true);
      expect(existsSync(scratch)).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('bumps cooldown for normal app improvement tasks', async () => {
    const task = {
      id: 'sys-abc',
      description: '[App Improvement: PortOS] Code Quality Review',
      metadata: { app: 'portos-default' }
    };
    await processAgentCompletion('agent-1', task, true);

    expect(appActivity.startAppCooldown).toHaveBeenCalledWith('portos-default', 1800000);
  });

  it('preserves an explicit zero app review cooldown', async () => {
    getConfig.mockResolvedValueOnce({ appReviewCooldownMs: 0 });
    const task = {
      id: 'sys-zero-cooldown',
      description: '[App Improvement: Example App] Code Quality Review',
      metadata: { app: 'example-app' }
    };

    await processAgentCompletion('agent-zero', task, true);

    expect(appActivity.startAppCooldown).toHaveBeenCalledWith('example-app', 0);
  });

  it('clears the active agent without a cooldown for a perpetual drain task', async () => {
    const task = { id: 'sys-drain', description: 'Drain the sample queue', metadata: { app: 'example-app', perpetual: true } };
    await processAgentCompletion('agent-drain', task, true);

    expect(appActivity.updateAppActivity).toHaveBeenCalledWith('example-app', { activeAgentId: null });
    expect(appActivity.startAppCooldown).not.toHaveBeenCalled();
  });

  it('does NOT bump cooldown when task.metadata.isRecovery is true', async () => {
    const task = {
      id: 'task-xyz',
      description: '[Recovery] Investigate and retry failed PR for branch foo',
      metadata: { app: 'portos-default', isRecovery: true }
    };
    await processAgentCompletion('agent-2', task, true);

    expect(appActivity.startAppCooldown).not.toHaveBeenCalled();
  });

  it('does NOT bump cooldown when description starts with [Recovery] (back-compat)', async () => {
    // Existing in-flight tasks created before isRecovery metadata was added
    const task = {
      id: 'task-legacy',
      description: '[Recovery] Resolve merge conflict and clean up stale branch foo in BarnHub',
      metadata: { app: 'barnhub-app-id' } // no isRecovery flag
    };
    await processAgentCompletion('agent-3', task, true);

    expect(appActivity.startAppCooldown).not.toHaveBeenCalled();
  });

  it('still bumps cooldown when description merely mentions recovery (not at start)', async () => {
    const task = {
      id: 'sys-mentions',
      description: 'Improve test coverage and document the [Recovery] flow',
      metadata: { app: 'some-app' }
    };
    await processAgentCompletion('agent-4', task, true);

    expect(appActivity.startAppCooldown).toHaveBeenCalled();
  });

  it('skips cooldown logic entirely for tasks without an app', async () => {
    const task = {
      id: 'task-no-app',
      description: 'Generic user task',
      metadata: {}
    };
    await processAgentCompletion('agent-5', task, true);

    expect(appActivity.startAppCooldown).not.toHaveBeenCalled();
  });
});
