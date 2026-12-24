/**
 * Strict-read regression for the weekly goal check-in (#4115).
 *
 * `runGoalCheckIn` reads goals.json, appends a check-in to each active goal,
 * and writes the whole file back. While the read swallowed unreadable files, a
 * corrupt goals.json read as `{ goals: [] }` and the run reported
 * `{ checked: 0 }` — indistinguishable from a user who genuinely has no active
 * goals, and the check-in silently never happened.
 *
 * Corrupt JSON is the portable way to produce "present but unreadable": it
 * fails the parse identically on every platform and needs no privileges.
 */

import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Allocate lazily: `vi.mock` is hoisted above this file's static imports, so a
// `const` here would still be in its TDZ when goalCheckIn.js resolves
// GOALS_FILE at module load. `var` + a function declaration both hoist without
// a TDZ, so the factory can call it.
var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'goal-checkin-test-'));
  return tempRoot;
}

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => getTempRoot() }));

const provider = { id: 'p1', defaultModel: 'test-model' };
const pinnedProvider = { id: 'pinned-provider', defaultModel: 'pinned-default-model' };
vi.mock('./provider/providers.js', () => ({
  getActiveProvider: vi.fn(async () => provider),
  getProviderById: vi.fn(async id => id === pinnedProvider.id ? pinnedProvider : null),
}));

vi.mock('./aiProvider.js', () => ({
  callProviderAISimple: vi.fn(async () => ({ text: '{"status":"at-risk","assessment":"ok","recommendations":["keep going"]}' })),
  parseLLMJSON: (text) => JSON.parse(text),
}));

vi.mock('./settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({ timezone: 'America/Los_Angeles' })),
}));

vi.mock('./notifications.js', () => ({
  addNotification: vi.fn(async () => {}),
}));

// MortalLoom is the swappable active source for our goal updates —
// `ml.enabled` toggles isMortalLoomEnabled() without touching a real iCloud path.
const ml = vi.hoisted(() => ({ enabled: false }));
vi.mock('./mortalLoomStore.js', () => ({
  isMortalLoomEnabled: vi.fn(async () => ml.enabled),
  mlArrayIfEnabled: vi.fn(async () => null),
  mlApplyGoalChanges: vi.fn(async () => {}),
}));

import { runGoalCheckIn } from './goalCheckIn.js';
import { executeScriptJob } from './autonomousJobs/execution.js';
import { addProgressEntry, checkInGoal } from './identity/goals.js';
import { getActiveProvider } from './provider/providers.js';
import { addNotification } from './notifications.js';
import { mlApplyGoalChanges } from './mortalLoomStore.js';
import { callProviderAISimple } from './aiProvider.js';
import { dashboardEvents } from './dashboardEvents.js';

afterEach(() => vi.restoreAllMocks());
afterAll(() => { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); });

describe('runGoalCheckIn strict reads (#4115)', () => {
  const CORRUPT = '{"goals": [{"id": "g1", "status": "active"';
  const goalsFile = () => join(getTempRoot(), 'digital-twin', 'goals.json');

  const activeGoal = {
    id: 'g1',
    title: 'Example Goal',
    status: 'active',
    targetDate: '2027-01-01',
    createdAt: '2026-01-01T00:00:00.000Z',
    progress: 40,
  };

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(join(getTempRoot(), 'digital-twin'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('rejects instead of reporting a check-in over zero goals', async () => {
    writeFileSync(goalsFile(), CORRUPT);
    await expect(runGoalCheckIn()).rejects.toThrow(/Unreadable identity file/);
  });

  it('leaves the unreadable goals file byte-for-byte intact', async () => {
    writeFileSync(goalsFile(), CORRUPT);
    await expect(runGoalCheckIn()).rejects.toThrow(/Unreadable identity file/);
    expect(
      readFileSync(goalsFile(), 'utf8'),
      'goals.json is the digital twin — a failed read must never rewrite it'
    ).toBe(CORRUPT);
  });

  it('still reports a genuine zero when the file is absent', async () => {
    const result = await runGoalCheckIn();
    expect(result, 'ENOENT is the one errno that proves absence').toEqual({ success: true, checked: 0, failed: [] });
  });

  it('runs and persists normally when the file is readable', async () => {
    writeFileSync(goalsFile(), JSON.stringify({ goals: [activeGoal] }));
    const result = await runGoalCheckIn();
    expect(result.checked).toBe(1);
    const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
    expect(written.goals[0].checkIns).toHaveLength(1);
    expect(written.goals[0].checkIns[0].assessment).toBe('ok');
  });
});

// #8755: runGoalCheckIn used to read goals.json once, await one LLM call per
// goal (which can take seconds to minutes), then write back the WHOLE snapshot
// it captured before the calls started — silently dropping any edit made while
// the run was in flight. It now routes through `mutateGoals`, which re-reads
// goals.json right before saving.
describe('runGoalCheckIn concurrency and MortalLoom mirroring (#8755)', () => {
  const goalsFile = () => join(getTempRoot(), 'digital-twin', 'goals.json');

  const activeGoal = {
    id: 'g1',
    title: 'Example Goal',
    status: 'active',
    targetDate: '2027-01-01',
    createdAt: '2026-01-01T00:00:00.000Z',
    progress: 40,
  };

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(join(getTempRoot(), 'digital-twin'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    ml.enabled = false;
    vi.mocked(mlApplyGoalChanges).mockClear();
  });

  it('judges a companion-app goal against elapsed time and its check-ins', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-02T12:00:00Z'));
    const { createdAt, ...rest } = activeGoal;
    writeFileSync(goalsFile(), JSON.stringify({ goals: [{
      ...rest,
      createdDate: '2026-01-01',
      checkIns: [{ date: '2026-03-01', progressPct: 40 }, { date: '2026-02-01', progressPct: 10 }],
    }] }));

    const checkIn = await checkInGoal('g1', { providerId: pinnedProvider.id });
    vi.useRealTimers();

    expect(checkIn.expectedProgress).toBe(50);
    const prompt = vi.mocked(callProviderAISimple).mock.lastCall[2];
    expect(prompt).toContain('Created: 2026-01-01');
    expect(prompt).toMatch(/Velocity: \d+(\.\d)?%\/month/);
    expect(prompt).not.toMatch(/undefined|NaN/);
  });

  it('keeps a progress entry added while the LLM call is in flight', async () => {
    writeFileSync(goalsFile(), JSON.stringify({ goals: [activeGoal] }));

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    vi.mocked(callProviderAISimple).mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });

    const checkInPromise = runGoalCheckIn();

    // Let runGoalCheckIn get past its initial read and into the pending LLM
    // call before the concurrent edit lands.
    await entered.promise;
    const entry = await addProgressEntry('g1', { date: '2026-06-01', note: 'did the thing', durationMinutes: 30 });
    expect(entry).not.toBeNull();

    release.resolve({ text: '{"status":"at-risk","assessment":"ok","recommendations":["keep going"]}' });
    const result = await checkInPromise;
    expect(result.checked).toBe(1);

    const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
    const goal = written.goals[0];
    expect(goal.checkIns, 'the check-in itself must still land').toHaveLength(1);
    expect(goal.progressLog, 'the concurrent progress entry must not be clobbered').toHaveLength(1);
    expect(goal.progressLog[0].note).toBe('did the thing');
  });

  it('retains the AI check-in locally and emits goals:changed when MortalLoom is enabled', async () => {
    ml.enabled = true;
    writeFileSync(goalsFile(), JSON.stringify({ goals: [activeGoal] }));

    const changed = new Promise((resolve) => dashboardEvents.once('goals:changed', resolve));
    const result = await runGoalCheckIn();
    expect(result.checked).toBe(1);

    const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
    expect(written.goals[0].checkIns).toMatchObject([{ assessment: 'ok' }]);
    await changed;
    ml.enabled = false;
  });
});

// 01:30 UTC is still the previous evening in the user's zone (UTC-8); the
// check-in's day key is the user's local day, matching the Daily Review.
describe('runGoalCheckIn dates by the user-local day', () => {
  const goalsFile = () => join(getTempRoot(), 'digital-twin', 'goals.json');

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(join(getTempRoot(), 'digital-twin'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T01:30:00Z'));
  });
  afterEach(() => { ml.enabled = false; vi.useRealTimers(); });

  it('stamps the check-in with the configured timezone day', async () => {
    writeFileSync(goalsFile(), JSON.stringify({ goals: [{
      id: 'g1', title: 'Example Goal', status: 'active', targetDate: '2027-01-01',
      createdAt: '2026-01-01T00:00:00.000Z', progress: 40,
    }] }));
    await runGoalCheckIn();
    const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
    expect(written.goals[0].checkIns[0].date).toBe('2026-11-06');
  });
});

describe('scheduled and manual goal check-in parity', () => {
  const goalsFile = () => join(getTempRoot(), 'digital-twin', 'goals.json');
  const goal = {
    id: 'g1', title: 'Example Goal', status: 'active', targetDate: '2027-01-01',
    createdAt: '2026-01-01T00:00:00.000Z', progress: 40,
    linkedActivities: [{ requiredFrequency: 2 }],
    progressLog: [{ date: '2026-10-20', note: 'Example progress' }, { date: '2026-11-01', note: 'More progress' }],
  };
  const scriptJob = {
    id: 'job-goal-check-in', name: 'Goal Check-in', type: 'script', scriptHandler: 'goal-check-in',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(join(getTempRoot(), 'digital-twin'), { recursive: true });
    writeFileSync(goalsFile(), JSON.stringify({ goals: [goal] }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T01:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('stores the same assessment, status and attendance through the script job and manual action', async () => {
    const options = { providerId: pinnedProvider.id, model: 'chosen-model' };
    const manual = await checkInGoal(goal.id, options);

    await expect(executeScriptJob({ ...scriptJob, ...options })).resolves.toEqual({
      success: true, checked: 1, failed: [],
    });

    const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
    expect(written.goals[0].checkIns).toEqual([manual, { ...manual, id: expect.any(String) }]);
    expect(manual).toMatchObject({ status: 'at-risk', attendanceRate: 25 });
    expect(callProviderAISimple).toHaveBeenNthCalledWith(1, pinnedProvider, options.model, expect.any(String),
      expect.objectContaining({ background: false }));
    expect(callProviderAISimple).toHaveBeenNthCalledWith(2, pinnedProvider, options.model, expect.any(String),
      expect.objectContaining({ background: true }));
    expect(getActiveProvider).not.toHaveBeenCalled();
    expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'goal_check_in', priority: 'high' }));
  });

  it('uses the saved provider and model on Run now and inherits defaults when unpinned', async () => {
    const pins = { providerId: pinnedProvider.id, model: 'chosen-model' };
    await executeScriptJob({ ...scriptJob, ...pins }, { manual: true });
    await executeScriptJob(scriptJob);

    expect(callProviderAISimple).toHaveBeenNthCalledWith(1, pinnedProvider, pins.model, expect.any(String),
      expect.objectContaining({ background: false }));
    expect(callProviderAISimple).toHaveBeenNthCalledWith(2, provider, provider.defaultModel, expect.any(String),
      expect.objectContaining({ background: true }));
  });

  it('collects a malformed answer while saving other successful goals', async () => {
    const failingGoal = { ...goal, id: 'g2', title: 'Other goal' };
    writeFileSync(goalsFile(), JSON.stringify({ goals: [goal, failingGoal] }));
    const callModel = vi.mocked(callProviderAISimple);
    const defaultReply = callModel.getMockImplementation();
    await callModel.withImplementation(async (...args) => args[2].includes(failingGoal.title)
      ? { text: 'not JSON' }
      : defaultReply(...args), async () => {
      const result = await runGoalCheckIn();
      expect(result).toEqual({
        success: true, checked: 1, failed: [{ goalId: failingGoal.id, message: expect.stringContaining('invalid check-in data') }],
      });
      const written = JSON.parse(readFileSync(goalsFile(), 'utf8'));
      expect(written.goals[0].checkIns).toHaveLength(1);
      expect(written.goals[1]).toEqual(failingGoal);
    });
  });

  it.each([
    [{ text: '[]' }, 'Expected an object'],
    [{ error: 'Example provider failure' }, 'AI check-in failed'],
  ])('reports an all-goal failure for %j', async (reply, message) => {
    vi.mocked(callProviderAISimple).mockResolvedValueOnce(reply);
    await expect(runGoalCheckIn()).resolves.toMatchObject({
      success: false, checked: 0, failed: [{ goalId: goal.id, message: expect.stringContaining(message) }],
    });
    expect(JSON.parse(readFileSync(goalsFile(), 'utf8')).goals).toEqual([goal]);
    expect(addNotification).not.toHaveBeenCalled();
  });

  it('reports provider absence as a script job failure', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce(null);
    await expect(runGoalCheckIn()).resolves.toMatchObject({
      success: false, checked: 0, failed: [{ goalId: goal.id, message: 'No AI provider available' }],
    });

    await expect(executeScriptJob({ ...scriptJob, providerId: 'missing-provider' })).rejects.toMatchObject({
      code: 'JOB_EXECUTION_FAILED', message: 'No AI provider available',
    });
    expect(callProviderAISimple).not.toHaveBeenCalled();
    expect(addNotification).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(goalsFile(), 'utf8')).goals).toEqual([goal]);
  });
});
