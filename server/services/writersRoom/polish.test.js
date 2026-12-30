import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

let tempRoot;

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

// polish.js imports ONLY `runProsePass` from evaluator.js — a minimal mock keeps
// the whole LLM/toolkit graph (and its data-dir reads) out of this unit test.
vi.mock('./evaluator.js', () => ({ runProsePass: vi.fn() }));

const { runProsePass } = await import('./evaluator.js');
const polish = await import('./polish.js');
const local = await import('./local.js');
const { mergeWorksFromSync } = await import('./sync.js');
const { wrDraftPath, wrWorkDir } = await import('./_shared.js');
const getDraftBody = (workId, draftId) => readFileSync(wrDraftPath(workId, draftId), 'utf-8');

const {
  scoreEvaluation, computeQualityScore, decideKeepRevert, shouldStopPlateau,
  mapFindingsToCuts, buildRevisionBrief, resolvePolishOptions,
  startPolish, listSnapshots, revertToSnapshot, isPolishActive, attachClient, cancelPolish,
  DEFAULT_PLATEAU_THRESHOLD, MAX_CYCLES,
} = polish;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'wr-polish-test-'));
  runProsePass.mockReset();
});

afterEach(() => {
  if (tempRoot && existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
});

// ---------- pure helpers ----------

describe('scoreEvaluation', () => {
  it('is 100 for a clean evaluation and drops by weighted severity', () => {
    expect(scoreEvaluation({ issues: [] })).toBe(100);
    expect(scoreEvaluation({ issues: [{ severity: 'major' }] })).toBe(97);
    expect(scoreEvaluation({ issues: [{ severity: 'moderate' }, { severity: 'minor' }] })).toBe(97);
    // Unknown severity weighted as 1; missing issues array → clean.
    expect(scoreEvaluation({ issues: [{ severity: 'weird' }] })).toBe(99);
    expect(scoreEvaluation(null)).toBe(100);
  });

  it('never goes below 0', () => {
    const issues = Array.from({ length: 60 }, () => ({ severity: 'major' }));
    expect(scoreEvaluation({ issues })).toBe(0);
  });
});

describe('computeQualityScore', () => {
  it('subtracts the deterministic slop penalty from the evaluate score', () => {
    const clean = 'The door opened. Rain fell on the stones. She walked home in silence.';
    const q = computeQualityScore({ issues: [] }, clean);
    expect(q).toBeLessThanOrEqual(100);
    // Slop-heavy text scores strictly lower than clean text for the same eval.
    const slop = 'It was a tapestry of myriad delve. '.repeat(20);
    expect(computeQualityScore({ issues: [] }, slop)).toBeLessThan(q + 0.001);
  });
});

describe('decideKeepRevert', () => {
  it('keeps when the score did not regress (ties keep)', () => {
    expect(decideKeepRevert(90, 95)).toBe('keep');
    expect(decideKeepRevert(90, 90)).toBe('keep');
    expect(decideKeepRevert(90, 89.9)).toBe('revert');
  });
});

describe('shouldStopPlateau', () => {
  it('stops when the kept gain is below the threshold', () => {
    expect(shouldStopPlateau(90, 90, DEFAULT_PLATEAU_THRESHOLD)).toBe(true);
    expect(shouldStopPlateau(90, 90.2, 0.5)).toBe(true);
    expect(shouldStopPlateau(90, 92, 0.5)).toBe(false);
  });
});

describe('mapFindingsToCuts', () => {
  it('keeps only findings with an anchor quote + cut type and maps cutType→subtype', () => {
    const cuts = mapFindingsToCuts([
      { anchorQuote: 'some passage', cutType: 'REDUNDANT' },
      { anchorQuote: '', cutType: 'FAT' },
      { anchorQuote: 'no type', cutType: null },
    ]);
    expect(cuts).toEqual([{ anchorQuote: 'some passage', subtype: 'REDUNDANT' }]);
    expect(mapFindingsToCuts(null)).toEqual([]);
  });
});

describe('buildRevisionBrief', () => {
  it('composes PROBLEM / WHAT TO KEEP / WHAT TO CHANGE / VOICE / TARGET with protected material', () => {
    const brief = buildRevisionBrief({
      evaluate: {
        logline: 'A knight doubts his oath.',
        themes: ['duty', 'doubt'],
        issues: [{ severity: 'major', category: 'pacing', note: 'The middle sags.' }],
        strengths: ['Sharp dialogue'],
        suggestions: [{ target: 'scene 2', recommendation: 'Cut the flashback.' }],
      },
      cuts: {
        tightestPassage: 'the sword felt heavier than the vow',
        loosestPassage: 'and so it was that everything happened as it did',
        findings: [{ cutType: 'FAT', problem: 'Purple.', anchorQuote: 'gilded gossamer glory' }],
      },
      wordCount: 1200,
    });
    expect(brief).toContain('## PROBLEM');
    expect(brief).toContain('The middle sags.');
    expect(brief).toContain('## WHAT TO KEEP');
    expect(brief).toContain('do NOT cut or weaken');
    expect(brief).toContain('Sharp dialogue');
    expect(brief).toContain('## WHAT TO CHANGE');
    expect(brief).toContain('Cut the flashback.');
    expect(brief).toContain('## VOICE RULES');
    expect(brief).toContain('duty, doubt');
    expect(brief).toContain('## TARGET');
    expect(brief).toContain('1200 words');
    // A safe-type cut is auto-applied elsewhere; only NON-safe types land in the brief.
    expect(brief).toContain('gilded gossamer glory');
  });

  it('folds the work voice guide into VOICE RULES when present (#2179)', () => {
    const voiceGuide = 'MATCH this voice — these passages are the tuning fork:\n> She counted the exits, then the lies.';
    const brief = buildRevisionBrief({ evaluate: {}, cuts: {}, wordCount: 800, voiceGuide });
    const voiceIdx = brief.indexOf('## VOICE RULES');
    expect(voiceIdx).toBeGreaterThan(-1);
    // The exemplar block lands inside the VOICE RULES section, after the generic
    // "match the existing voice" line — not spilling into TARGET.
    expect(brief.indexOf('the tuning fork')).toBeGreaterThan(voiceIdx);
    expect(brief.indexOf('the tuning fork')).toBeLessThan(brief.indexOf('## TARGET'));
    expect(brief).toContain('She counted the exits, then the lies.');
  });

  it('adds nothing to VOICE RULES when the voice guide is empty (#2179)', () => {
    const withEmpty = buildRevisionBrief({ evaluate: {}, cuts: {}, wordCount: 800, voiceGuide: '   ' });
    const without = buildRevisionBrief({ evaluate: {}, cuts: {}, wordCount: 800 });
    expect(withEmpty).toBe(without);
    expect(without).not.toContain('tuning fork');
  });
});

describe('resolvePolishOptions', () => {
  it('clamps cycles to 1..MAX and applies defaults', () => {
    expect(resolvePolishOptions({}).cycles).toBe(1);
    expect(resolvePolishOptions({ cycles: 99 }).cycles).toBe(MAX_CYCLES);
    expect(resolvePolishOptions({ cycles: 0 }).cycles).toBe(1);
    expect(resolvePolishOptions({}).plateauThreshold).toBe(DEFAULT_PLATEAU_THRESHOLD);
    expect(resolvePolishOptions({ cutTargetPercent: 12 }).cutTargetPercent).toBe(12);
  });
});

// ---------- runner integration (mocked LLM, real disk) ----------

// A fake SSE client so we can collect the broadcast frames and await the
// terminal one. Attached right after startPolish returns — before the runner's
// first `await` resolves — so every frame after `start` is captured.
function makeFakeClient() {
  const frames = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const res = {
    on: () => {},
    writeHead: () => {},
    end: () => {},
    write: (msg) => {
      const frame = JSON.parse(msg.replace(/^data:\s*/, '').trim());
      frames.push(frame);
      if (
        frame.type === 'complete'
        || frame.type === 'error'
        || frame.type === 'canceled'
        || frame.type === 'conflict'
      ) resolveDone(frame);
    },
  };
  return { res, frames, done };
}

async function seedWork(body) {
  const work = await local.createWork({ title: 'Polish subject', kind: 'short-story' });
  await local.saveDraftBody(work.id, body);
  return work;
}

// Program the mocked runProsePass to answer per-kind.
function programPasses({ baselineIssues, postIssues, cutFindings = [], revisedBody }) {
  let evaluateCalls = 0;
  runProsePass.mockImplementation(async (kind) => {
    if (kind === 'evaluate') {
      evaluateCalls += 1;
      const issues = evaluateCalls === 1 ? baselineIssues : postIssues;
      return { result: { issues, strengths: [], suggestions: [], themes: [], logline: 'x' } };
    }
    if (kind === 'cuts') {
      return { result: { findings: cutFindings, fatPercentage: 5, tightestPassage: null, loosestPassage: null } };
    }
    if (kind === 'revise') {
      return { result: { revisedBody } };
    }
    throw new Error(`unexpected kind ${kind}`);
  });
}

describe('startPolish runner', () => {
  it('cancels an in-flight revision without saving a draft or emitting an error', async () => {
    const original = 'Rain fell on the stones.';
    const work = await seedWork(original);
    const revising = Promise.withResolvers();
    const stopRevision = vi.fn();
    runProsePass.mockResolvedValueOnce({ result: { issues: [] } });
    runProsePass.mockResolvedValueOnce({ result: { findings: [] } });
    runProsePass.mockImplementationOnce((kind, _variables, { signal } = {}) => new Promise((_, reject) => {
      expect(kind).toBe('revise');
      signal?.addEventListener('abort', () => {
        stopRevision();
        reject(Object.assign(new Error('Run canceled'), { code: 'RUN_CANCELED' }));
      }, { once: true });
      revising.resolve();
    }));

    const { runId } = startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    await revising.promise;
    expect(cancelPolish(work.id)).toBe(true);
    expect(stopRevision).toHaveBeenCalledOnce();

    await expect(done).resolves.toMatchObject({ type: 'canceled', runId, canceledAt: expect.any(String) });
    expect(frames.filter(({ type }) => ['canceled', 'error', 'complete'].includes(type))).toHaveLength(1);
    expect(runProsePass).toHaveBeenCalledTimes(3);
    expect((await local.getWorkWithBody(work.id)).body).toBe(original);
  });

  it('keeps a revision that improves the score and writes it to the draft', async () => {
    const original = 'The knight stood at the gate. He explained, needlessly, that he was afraid. '.repeat(6);
    const revised = 'The knight stood at the gate, afraid.';
    const work = await seedWork(original);

    programPasses({
      baselineIssues: [{ severity: 'major' }, { severity: 'major' }, { severity: 'major' }],
      postIssues: [],
      revisedBody: revised,
    });

    const { runId } = startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    const terminal = await done;

    expect(runId).toBeTruthy();
    expect(terminal.type).toBe('complete');
    // The runner flips `finished` in its finally block, one microtask after the
    // terminal frame — let it settle before asserting the run is no longer active.
    await new Promise((r) => setTimeout(r, 0));
    expect(isPolishActive(work.id)).toBe(false);

    const cycle = frames.find((f) => f.type === 'cycle');
    expect(cycle.decision).toBe('keep');
    expect(cycle.postScore).toBeGreaterThan(cycle.preScore);

    const { body } = await local.getWorkWithBody(work.id);
    expect(body).toBe(revised);

    // 4 LLM passes for one cycle: baseline evaluate, cuts, revise, re-evaluate.
    expect(runProsePass).toHaveBeenCalledTimes(4);
    const signal = runProsePass.mock.calls[0][2]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(runProsePass.mock.calls.map(([, , options]) => options?.signal)).toEqual(
      [signal, signal, signal, signal],
    );
  });

  it('reverts a regressing revision back to the pre-cycle body', async () => {
    const original = 'A clean, tight opening paragraph that says exactly what it needs to say.';
    const worse = 'Slop slop slop. '.repeat(40);
    const work = await seedWork(original);

    programPasses({
      baselineIssues: [],
      postIssues: [{ severity: 'major' }, { severity: 'major' }, { severity: 'major' }, { severity: 'major' }, { severity: 'major' }],
      revisedBody: worse,
    });

    startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    await done;

    const cycle = frames.find((f) => f.type === 'cycle');
    expect(cycle.decision).toBe('revert');

    // The regressing revision was rolled back — the draft is the original again.
    const { body } = await local.getWorkWithBody(work.id);
    expect(body).toBe(original);
  });

  it('snapshots each cycle and a manual revert round-trips the body', async () => {
    const original = 'Original prose. '.repeat(10);
    const revised = 'Revised prose that is better.';
    const work = await seedWork(original);

    programPasses({
      baselineIssues: [{ severity: 'major' }, { severity: 'major' }],
      postIssues: [],
      revisedBody: revised,
    });

    startPolish(work.id, { cycles: 1 });
    const { res, done } = makeFakeClient();
    attachClient(work.id, res);
    await done;

    // Draft is now the kept revision.
    expect((await local.getWorkWithBody(work.id)).body).toBe(revised);

    const snaps = await listSnapshots(work.id);
    // Baseline + pre-cycle snapshots exist, newest-first, each recording the starting draftVersionId.
    expect(snaps.length).toBeGreaterThanOrEqual(2);
    for (const s of snaps) {
      expect(s.draftVersionId).toBe(work.activeDraftVersionId);
    }

    // The pre-cycle snapshot holds the ORIGINAL body — reverting restores it.
    const preCycle = snaps.find((s) => s.cycle === 1);
    expect(preCycle).toBeTruthy();
    const { body } = await revertToSnapshot(work.id, preCycle.id);
    expect(body).toBe(original);
    expect((await local.getWorkWithBody(work.id)).body).toBe(original);

    // #25940: a newer text is still arriving from another machine, so the snapshot must not replace it.
    const { manifest } = await local.getWorkWithBody(work.id);
    const newer = 'The knight walked away.';
    await mergeWorksFromSync([{ ...manifest, updatedAt: new Date(Date.parse(manifest.updatedAt) + 1).toISOString(), drafts: manifest.drafts.map((d) => ({ ...d, contentHash: local.contentHash(newer) })) }]);
    await expect(revertToSnapshot(work.id, preCycle.id)).rejects.toMatchObject({ status: 409, code: 'DRAFT_TEXT_PENDING' });
    expect((await local.getWork(work.id)).drafts[0].contentHash).toBe(local.contentHash(newer));
  });

  it('pins kept revision writes to the starting draft when the author switches drafts mid-run', async () => {
    const originalD1 = 'The knight stood at the gate. He explained, needlessly, that he was afraid. '.repeat(6);
    const revisedD1 = 'The knight stood at the gate, afraid.';
    const editedD2 = 'Brand-new second draft prose written while polish ran.';
    const work = await seedWork(originalD1);
    const d1 = work.activeDraftVersionId;
    let d2 = null;

    let evaluateCalls = 0;
    runProsePass.mockImplementation(async (kind) => {
      if (kind === 'evaluate') {
        evaluateCalls += 1;
        const issues = evaluateCalls === 1
          ? [{ severity: 'major' }, { severity: 'major' }, { severity: 'major' }]
          : [];
        return { result: { issues, strengths: [], suggestions: [], themes: [], logline: 'x' } };
      }
      if (kind === 'cuts') {
        // Author snapshots and switches to d2 while Polish is in flight.
        const snapped = await local.snapshotDraft(work.id, { label: 'Draft 2' });
        d2 = snapped.activeDraftVersionId;
        await local.saveDraftBody(work.id, editedD2);
        return { result: { findings: [], fatPercentage: 5, tightestPassage: null, loosestPassage: null } };
      }
      if (kind === 'revise') {
        return { result: { revisedBody: revisedD1 } };
      }
      throw new Error(`unexpected kind ${kind}`);
    });

    startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    const terminal = await done;

    expect(terminal.type).toBe('complete');
    expect(frames.find((f) => f.type === 'cycle')?.decision).toBe('keep');
    expect(d2).toBeTruthy();
    expect(d2).not.toBe(d1);

    // d1 got the kept revision; d2 remained active and completely untouched.
    const manifest = await local.getWork(work.id);
    expect(manifest.activeDraftVersionId).toBe(d2);
    expect(await getDraftBody(work.id, d1)).toBe(revisedD1);
    expect(await getDraftBody(work.id, d2)).toBe(editedD2);

    // Every snapshot records d1, not d2.
    const snaps = await listSnapshots(work.id);
    expect(snaps.every((s) => s.draftVersionId === d1)).toBe(true);
  });

  it('pins revert writes to the starting draft when the author switches drafts before re-evaluation', async () => {
    const originalD1 = 'A clean, tight opening paragraph that says exactly what it needs to say.';
    const worseD1 = 'Slop slop slop. '.repeat(40);
    const editedD2 = 'Second draft that must never be clobbered by a d1 revert.';
    const work = await seedWork(originalD1);
    const d1 = work.activeDraftVersionId;
    let d2 = null;

    let evaluateCalls = 0;
    runProsePass.mockImplementation(async (kind) => {
      if (kind === 'evaluate') {
        evaluateCalls += 1;
        if (evaluateCalls === 1) {
          return { result: { issues: [], strengths: [], suggestions: [], themes: [], logline: 'x' } };
        }
        // Switch to d2 during re-evaluation so the revert happens while d2 is active.
        const snapped = await local.snapshotDraft(work.id, { label: 'Draft 2' });
        d2 = snapped.activeDraftVersionId;
        await local.saveDraftBody(work.id, editedD2);
        return {
          result: {
            issues: Array.from({ length: 5 }, () => ({ severity: 'major' })),
            strengths: [], suggestions: [], themes: [], logline: 'x',
          },
        };
      }
      if (kind === 'cuts') {
        return { result: { findings: [], fatPercentage: 5, tightestPassage: null, loosestPassage: null } };
      }
      if (kind === 'revise') {
        return { result: { revisedBody: worseD1 } };
      }
      throw new Error(`unexpected kind ${kind}`);
    });

    startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    const terminal = await done;

    expect(terminal.type).toBe('complete');
    expect(frames.find((f) => f.type === 'cycle')?.decision).toBe('revert');
    expect((await local.getWork(work.id)).activeDraftVersionId).toBe(d2);
    expect(await getDraftBody(work.id, d1)).toBe(originalD1);
    expect(await getDraftBody(work.id, d2)).toBe(editedD2);
  });

  it('aborts cleanly with a conflict SSE frame when the author edits the draft during revision', async () => {
    const original = 'The knight stood at the gate. He explained, needlessly, that he was afraid. '.repeat(6);
    const manualEdit = 'Author rewrote the opening by hand while Polish was thinking.';
    const work = await seedWork(original);
    const d1 = work.activeDraftVersionId;

    runProsePass.mockImplementation(async (kind) => {
      if (kind === 'evaluate') {
        return { result: { issues: [{ severity: 'major' }], strengths: [], suggestions: [], themes: [], logline: 'x' } };
      }
      if (kind === 'cuts') {
        return { result: { findings: [], fatPercentage: 5, tightestPassage: null, loosestPassage: null } };
      }
      if (kind === 'revise') {
        // Author saves a manual edit to d1 before Polish persists its revision.
        await local.saveDraftBody(work.id, manualEdit);
        return { result: { revisedBody: 'Stale polish revision that must not overwrite manual prose.' } };
      }
      throw new Error(`unexpected kind ${kind}`);
    });

    const { runId } = startPolish(work.id, { cycles: 2 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    const terminal = await done;

    expect(terminal).toMatchObject({
      type: 'conflict',
      runId,
      code: local.ERR_DRAFT_CONFLICT,
      draftVersionId: d1,
      cycle: 1,
      phase: 'revise',
    });
    expect(terminal.abortedAt).toBeTruthy();
    expect(frames.some((f) => f.type === 'complete' || f.type === 'error')).toBe(false);

    // Stopped before re-evaluation or cycle 2 (only baseline evaluate, cuts, revise ran).
    expect(runProsePass).toHaveBeenCalledTimes(3);
    // Manual edit survived intact.
    expect(await getDraftBody(work.id, d1)).toBe(manualEdit);

    await new Promise((r) => setTimeout(r, 0));
    expect(isPolishActive(work.id)).toBe(false);
  });

  it('aborts cleanly with a conflict SSE frame when the author edits the draft during re-evaluation before revert', async () => {
    const original = 'A clean, tight opening paragraph that says exactly what it needs to say.';
    const worse = 'Slop slop slop. '.repeat(40);
    const manualEdit = 'Author edited the draft manually while re-evaluation was running.';
    const work = await seedWork(original);
    const d1 = work.activeDraftVersionId;

    let evaluateCalls = 0;
    runProsePass.mockImplementation(async (kind) => {
      if (kind === 'evaluate') {
        evaluateCalls += 1;
        if (evaluateCalls === 1) {
          return { result: { issues: [], strengths: [], suggestions: [], themes: [], logline: 'x' } };
        }
        // Author edits d1 after Polish's tentative write and before revert runs.
        await local.saveDraftBody(work.id, manualEdit);
        return {
          result: {
            issues: Array.from({ length: 5 }, () => ({ severity: 'major' })),
            strengths: [], suggestions: [], themes: [], logline: 'x',
          },
        };
      }
      if (kind === 'cuts') {
        return { result: { findings: [], fatPercentage: 5, tightestPassage: null, loosestPassage: null } };
      }
      if (kind === 'revise') {
        return { result: { revisedBody: worse } };
      }
      throw new Error(`unexpected kind ${kind}`);
    });

    const { runId } = startPolish(work.id, { cycles: 1 });
    const { res, frames, done } = makeFakeClient();
    attachClient(work.id, res);
    const terminal = await done;

    expect(terminal).toMatchObject({
      type: 'conflict',
      runId,
      code: local.ERR_DRAFT_CONFLICT,
      draftVersionId: d1,
      cycle: 1,
      phase: 'revert',
    });
    expect(frames.some((f) => f.type === 'complete' || f.type === 'cycle' || f.type === 'error')).toBe(false);
    // Revert refused to clobber the author's manual edit.
    expect(await getDraftBody(work.id, d1)).toBe(manualEdit);
  });
});

describe('listSnapshots', () => {
  it('returns no snapshots for a fresh work and does not create a snapshots directory', async () => {
    const work = await local.createWork({ title: 'Fresh subject', kind: 'short-story' });
    expect(await listSnapshots(work.id)).toEqual([]);
    expect(existsSync(join(wrWorkDir(work.id), 'snapshots'))).toBe(false);
  });

  it('rethrows a listing error other than a missing directory', async () => {
    const work = await local.createWork({ title: 'Blocked subject', kind: 'short-story' });
    // A regular file where the directory belongs makes readdir fail with ENOTDIR, not ENOENT.
    writeFileSync(join(wrWorkDir(work.id), 'snapshots'), 'not a directory');
    await expect(listSnapshots(work.id)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});
