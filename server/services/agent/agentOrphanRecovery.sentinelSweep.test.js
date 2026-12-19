import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { STALE_SENTINEL_MIN_AGE_MS } from './agentSentinelSweep.js';
import { activeAgents } from './agentState.js';
import {
  DAILY_SENTINEL_SWEEP_INTERVAL_MS,
  __resetDailySentinelSweepForTests,
  maybeSweepStaleSentinels,
} from './agentOrphanRecovery.js';

let tempDir;

async function writeMarker(dir, name, ageMs) {
  const filePath = join(dir, name);
  await writeFile(filePath, '{"summary":"test"}');
  const at = new Date(Date.now() - ageMs);
  await utimes(filePath, at, at);
  return filePath;
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'portos-orphan-sentinel-'));
  activeAgents.clear();
  __resetDailySentinelSweepForTests();
});

afterEach(async () => {
  activeAgents.clear();
  __resetDailySentinelSweepForTests();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe('maybeSweepStaleSentinels (orphan recovery daily sweep)', () => {
  it('removes markers older than an hour for completed or unknown agents while keeping paused and running ones', async () => {
    const oldAge = STALE_SENTINEL_MIN_AGE_MS + 60_000;
    const completedMarker = await writeMarker(tempDir, '.agent-done-agent-completed', oldAge);
    const unknownMarker = await writeMarker(tempDir, '.agent-done-agent-unknown', oldAge);
    const auditCheckpoint = await writeMarker(tempDir, '.agent-audit-findings-agent-unknown.json', oldAge);
    const pausedMarker = await writeMarker(tempDir, '.agent-done-agent-paused', oldAge);
    const runningMarker = await writeMarker(tempDir, '.agent-done-agent-running', oldAge);
    const activeInMemMarker = await writeMarker(tempDir, '.agent-done-agent-inmem', oldAge);
    const freshMarker = await writeMarker(tempDir, '.agent-done-agent-fresh', 60_000);

    activeAgents.set('agent-inmem', { id: 'agent-inmem' });

    const result = await maybeSweepStaleSentinels({
      now: Date.now(),
      repoRoots: [tempDir],
      listStoredAgentStatusesFn: async () => [
        { id: 'agent-completed', status: 'completed' },
        { id: 'agent-paused', status: 'paused' },
        { id: 'agent-running', status: 'running' },
      ],
    });

    expect(result).toEqual({ ran: true, removed: 3 });
    expect(existsSync(completedMarker)).toBe(false);
    expect(existsSync(unknownMarker)).toBe(false);
    expect(existsSync(auditCheckpoint)).toBe(false);
    expect(existsSync(pausedMarker)).toBe(true);
    expect(existsSync(runningMarker)).toBe(true);
    expect(existsSync(activeInMemMarker)).toBe(true);
    expect(existsSync(freshMarker)).toBe(true);
  });

  it('removes nothing when stored agent statuses are unreadable', async () => {
    const oldAge = STALE_SENTINEL_MIN_AGE_MS + 60_000;
    const completedMarker = await writeMarker(tempDir, '.agent-done-agent-completed', oldAge);
    const unknownMarker = await writeMarker(tempDir, '.agent-done-agent-unknown', oldAge);

    const result = await maybeSweepStaleSentinels({
      now: Date.now(),
      repoRoots: [tempDir],
      listStoredAgentStatusesFn: async () => {
        throw new Error('disk read failed');
      },
    });

    expect(result).toEqual({ ran: false, removed: 0 });
    expect(existsSync(completedMarker)).toBe(true);
    expect(existsSync(unknownMarker)).toBe(true);
  });

  it('runs at most once per day', async () => {
    const oldAge = STALE_SENTINEL_MIN_AGE_MS + 60_000;
    const first = await writeMarker(tempDir, '.agent-done-agent-first', oldAge);
    const t0 = Date.now();

    const firstRun = await maybeSweepStaleSentinels({
      now: t0,
      repoRoots: [tempDir],
      listStoredAgentStatusesFn: async () => [],
    });
    expect(firstRun).toEqual({ ran: true, removed: 1 });
    expect(existsSync(first)).toBe(false);

    const second = await writeMarker(tempDir, '.agent-done-agent-second', oldAge);
    const tooSoon = await maybeSweepStaleSentinels({
      now: t0 + DAILY_SENTINEL_SWEEP_INTERVAL_MS - 1000,
      repoRoots: [tempDir],
      listStoredAgentStatusesFn: async () => [],
    });
    expect(tooSoon).toEqual({ ran: false, removed: 0 });
    expect(existsSync(second)).toBe(true);

    const nextDay = await maybeSweepStaleSentinels({
      now: t0 + DAILY_SENTINEL_SWEEP_INTERVAL_MS,
      repoRoots: [tempDir],
      listStoredAgentStatusesFn: async () => [],
    });
    expect(nextDay).toEqual({ ran: true, removed: 1 });
    expect(existsSync(second)).toBe(false);
  });
});
