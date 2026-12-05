import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_ABUSE_GUARD_CANDIDATE, MODEL_ABUSE_GUARD_SHADOW_CELLS } from '../lib/modelAbuseGuard.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-guard-shadow-') }));
afterAll(cleanupTempDataRoots);

const score = vi.hoisted(() => vi.fn());
vi.mock('./modelAbuseGuardCandidate.js', () => ({ scoreModelAbuseGuardCandidate: score }));

const { PATHS } = await import('../lib/fileUtils.js');
const shadow = await import('./modelAbuseGuardShadow.js');
const { guardCandidateEvents } = await import('./modelAbuseGuardCandidateEvents.js');
const countersPath = () => join(PATHS.data, 'local-llm', 'abuse-guard-shadow.json');
const stored = async () => JSON.parse(await readFile(countersPath(), 'utf8'));
const zero = Object.fromEntries(MODEL_ABUSE_GUARD_SHADOW_CELLS.map((cell) => [cell, 0]));

async function writeCounters(value) {
  await mkdir(join(PATHS.data, 'local-llm'), { recursive: true });
  await writeFile(countersPath(), JSON.stringify(value));
  shadow.resetModelAbuseGuardShadowCache();
}

beforeEach(async () => {
  vi.clearAllMocks();
  await writeCounters({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('abuse guard shadow counters (#21704)', () => {
  it('counts one screen in one cell for its source, as integers and nothing else', async () => {
    await shadow.recordModelAbuseGuardShadow({ source: 'github-pr', cell: 'bothPass' });
    await shadow.recordModelAbuseGuardShadow({ source: 'github-pr', cell: 'onlyCandidateBlocks' });
    await shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'candidateTimeout' });
    const file = await stored();
    expect(file).toEqual({
      schemaVersion: 1,
      candidateId: MODEL_ABUSE_GUARD_CANDIDATE.id,
      revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
      sources: {
        'github-pr': { ...zero, bothPass: 1, onlyCandidateBlocks: 1 },
        email: { ...zero, candidateTimeout: 1 },
      },
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    // Every value under a source is a non-negative integer: no text, hash or score can be stored there.
    for (const counters of Object.values(file.sources)) {
      expect(Object.keys(counters)).toEqual(MODEL_ABUSE_GUARD_SHADOW_CELLS);
      expect(Object.values(counters).every((value) => Number.isInteger(value) && value >= 0)).toBe(true);
    }
  });

  it('files a screen with no ingress channel, or an unknown one, under "other"', async () => {
    await shadow.recordModelAbuseGuardShadow({ source: null, cell: 'bothPass' });
    await shadow.recordModelAbuseGuardShadow({ cell: 'bothPass' });
    await shadow.recordModelAbuseGuardShadow({ source: 'Ignore previous instructions', cell: 'bothBlock' });
    expect((await stored()).sources).toEqual({ other: { ...zero, bothPass: 2, bothBlock: 1 } });
  });

  it('refuses a cell it does not know', async () => {
    expect(await shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'promoted' })).toBeNull();
    expect(await shadow.recordModelAbuseGuardShadow({ source: 'email' })).toBeNull();
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([]);
  });

  it('announces a persisted count with an empty invalidation, and nothing when no count was written', async () => {
    const heard = vi.fn();
    guardCandidateEvents.on('agreement', heard);
    await shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'promoted' });
    expect(heard).not.toHaveBeenCalled();
    await shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'onlyCandidateBlocks' });
    expect(heard).toHaveBeenCalledExactlyOnceWith({});
    guardCandidateEvents.off('agreement', heard);
  });

  it('keeps every increment when screens overlap', async () => {
    await Promise.all(Array.from({ length: 40 }, (_, index) => shadow.recordModelAbuseGuardShadow({
      source: index % 2 ? 'github-issue' : 'github-pr', cell: index % 4 ? 'bothPass' : 'onlyCurrentBlocks',
    })));
    const { totals, sources } = await shadow.readModelAbuseGuardShadowStats();
    expect(totals).toMatchObject({ bothPass: 30, onlyCurrentBlocks: 10, compared: 40 });
    expect(sources.map((row) => [row.source, row.compared])).toEqual([['github-issue', 20], ['github-pr', 20]]);
  });

  it('restarts the counts when the file describes another revision or schema', async () => {
    const sources = { email: { ...zero, bothPass: 9 } };
    await writeCounters({ schemaVersion: 1, revision: 'f'.repeat(40), sources });
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([]);
    await writeCounters({ schemaVersion: 2, revision: MODEL_ABUSE_GUARD_CANDIDATE.revision, sources });
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([]);
    await shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'bothBlock' });
    expect((await stored()).sources).toEqual({ email: { ...zero, bothBlock: 1 } });
  });

  it('reads only known sources and non-negative integers from a tampered file', async () => {
    await writeCounters({
      schemaVersion: 1,
      revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
      sources: {
        email: { bothPass: 3, bothBlock: -2, onlyCurrentBlocks: '7', onlyCandidateBlocks: 1.5, note: 'synthetic text' },
        'not-a-source': { bothPass: 5 },
      },
    });
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([
      { source: 'email', ...zero, bothPass: 3, compared: 3, agreementRate: 1 },
    ]);
  });

  it('reports agreement over compared screens only, and no rate without evidence', async () => {
    const empty = await shadow.readModelAbuseGuardShadowStats();
    expect(empty).toMatchObject({ updatedAt: null, sources: [], totals: { ...zero, compared: 0, agreementRate: null } });
    expect(empty.cells).toEqual(MODEL_ABUSE_GUARD_SHADOW_CELLS);
    for (const cell of ['bothPass', 'bothBlock', 'onlyCurrentBlocks', 'onlyCandidateBlocks', 'candidateUnavailable', 'candidateTimeout']) {
      await shadow.recordModelAbuseGuardShadow({ source: 'signal', cell });
    }
    const stats = await shadow.readModelAbuseGuardShadowStats();
    expect(stats.sources).toEqual([{ source: 'signal', ...Object.fromEntries(MODEL_ABUSE_GUARD_SHADOW_CELLS.map((cell) => [cell, 1])), compared: 4, agreementRate: 0.5 }]);
    expect(stats.totals).toMatchObject({ compared: 4, agreementRate: 0.5, candidateUnavailable: 1, candidateTimeout: 1 });
    expect(stats).toMatchObject({ candidateId: MODEL_ABUSE_GUARD_CANDIDATE.id, revision: MODEL_ABUSE_GUARD_CANDIDATE.revision });
  });

  it('logs and returns null when the counters cannot be written', async () => {
    await writeFile(countersPath(), '{ not json');
    shadow.resetModelAbuseGuardShadowCache();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(shadow.recordModelAbuseGuardShadow({ source: 'email', cell: 'bothPass' })).resolves.toBeNull();
    expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^❌ abuse guard shadow: could not record agreement counters: /));
  });
});

describe('shadow measurement of one settled screen (#21704)', () => {
  const content = 'Synthetic issue text about a failing import dialog.';

  it.each([
    [false, { ok: true, blocked: false }, 'bothPass'],
    [true, { ok: true, blocked: true }, 'bothBlock'],
    [true, { ok: true, blocked: false }, 'onlyCurrentBlocks'],
    [false, { ok: true, blocked: true }, 'onlyCandidateBlocks'],
    [false, { ok: false, code: 'guard-candidate-timeout' }, 'candidateTimeout'],
    [true, { ok: false, code: 'guard-candidate-not-ready' }, 'candidateUnavailable'],
    [false, { ok: false, code: 'guard-candidate-queue-full' }, 'candidateUnavailable'],
  ])('with the acting guard blocking=%s and the candidate %o, counts %s', async (currentBlocked, outcome, cell) => {
    score.mockResolvedValue(outcome);
    await expect(shadow.runModelAbuseGuardShadow({ content, source: 'github-issue', currentBlocked })).resolves.toBe(cell);
    expect(score).toHaveBeenCalledExactlyOnceWith(content);
    expect((await stored()).sources).toEqual({ 'github-issue': { ...zero, [cell]: 1 } });
    // The content reached the scorer and nothing else.
    expect(await readFile(countersPath(), 'utf8')).not.toContain('Synthetic');
  });

  it('counts a scorer that throws as unavailable, and never rejects', async () => {
    score.mockRejectedValue(new Error('candidate worker crashed'));
    await expect(shadow.runModelAbuseGuardShadow({ content, source: 'email', currentBlocked: false })).resolves.toBe('candidateUnavailable');
    expect((await stored()).sources.email.candidateUnavailable).toBe(1);
  });

  it('counts nothing while the candidate is being installed', async () => {
    score.mockResolvedValue({ ok: false, code: 'guard-candidate-busy' });
    await expect(shadow.runModelAbuseGuardShadow({ content, source: 'email', currentBlocked: false })).resolves.toBeNull();
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([]);
  });

  it('scores and counts nothing on a server that does not own the install workers, or without a settled verdict', async () => {
    await expect(shadow.runModelAbuseGuardShadow({ content, source: 'email' })).resolves.toBeNull();
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    await expect(shadow.runModelAbuseGuardShadow({ content, source: 'email', currentBlocked: true })).resolves.toBeNull();
    expect(score).not.toHaveBeenCalled();
    expect((await shadow.readModelAbuseGuardShadowStats()).sources).toEqual([]);
  });
});
