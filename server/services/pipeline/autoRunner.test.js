import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

const fileStore = new Map();

vi.mock('../../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  PATHS: { data: '/mock/data' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn(async (path, data) => { fileStore.set(path, data); }),
  readJSONFile: vi.fn(async (path, fallback) => (fileStore.has(path) ? fileStore.get(path) : fallback)),
}));

let uuidCounter = 0;
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomUUID: () => `uuid-${++uuidCounter}` };
});

vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

// Inline generator that flips the stage to ready without doing any real work.
// We're testing the coordinator, not the LLM call site.
const generated = [];
vi.mock('./textStages.js', async () => {
  const issuesSvc = await import('./issues.js');
  return {
    generateStage: vi.fn(async (issueId, stageId) => {
      generated.push(stageId);
      const { issue, stage } = await issuesSvc.updateStage(issueId, stageId, {
        status: 'ready',
        output: `OUTPUT-${stageId}`,
        lastRunId: `run-${stageId}`,
      });
      return { issue, stage, runId: `run-${stageId}` };
    }),
  };
});

// Mock the episode-video handoff so the coordinator test stays focused on
// the text-stage chain and doesn't transitively load the CD module graph
// (which hits services/appActivity.js at import time and needs PATHS.cos).
const videoKickoffs = [];
vi.mock('./episodeVideo.js', () => ({
  ERR_NO_STORYBOARDS: 'PIPELINE_EPISODE_NO_STORYBOARDS',
  startEpisodeVideoForIssue: vi.fn(async (issueId, opts) => {
    videoKickoffs.push({ issueId, opts });
    return { cdProjectId: `cd-mock-${issueId.slice(0, 6)}`, scenes: 2, reused: false };
  }),
}));

// The real journal, in a temporary folder.
const gate = vi.hoisted(() => ({ root: null, admission: null }));
vi.mock('../../lib/maintenanceAdmission.js', async (load) => {
  const actual = await load();
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  gate.root = mkdtempSync(join(tmpdir(), 'portos-auto-runner-maintenance-'));
  // This file replaces `crypto.randomUUID`; the journal requires real ids.
  let id = 0;
  gate.admission = actual.createMaintenanceAdmission(gate.root, { makeId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}` });
  return { ...actual, maintenance: gate.admission };
});

afterAll(() => rm(gate.root, { recursive: true, force: true }));

const seriesSvc = await import('./series.js');
const issuesSvc = await import('./issues.js');
const autoRunner = await import('./autoRunner.js');

// Drain any in-flight microtasks/promises spawned by startAutoRunTextStages.
const _flush = () => new Promise((r) => setImmediate(r));

const waitFor = async (predicate, { timeoutMs = 1000, intervalMs = 5 } = {}) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: predicate never became true');
};

describe('pipeline auto-runner', () => {
  beforeEach(() => {
    fileStore.clear();
    uuidCounter = 0;
    generated.length = 0;
    // Clear the in-memory run map between tests.
    autoRunner.__testing.runs.clear();
    vi.clearAllMocks();
  });

  async function seed() {
    const series = await seriesSvc.createSeries({ name: 'Series', logline: 'L', premise: 'P' });
    const issue = await issuesSvc.createIssue({ seriesId: series.id, title: 'Issue' });
    return { series, issue };
  }

  it('runs idea → prose → (comicScript + teleplay in parallel) end to end', async () => {
    const { issue } = await seed();
    const { runId, alreadyRunning } = await autoRunner.startAutoRunTextStages(issue.id);
    expect(runId).toBeTruthy();
    expect(alreadyRunning).toBe(false);

    await waitFor(() => generated.length === 4);
    // idea must come before prose (sequential); the two script stages may
    // resolve in either order but both must follow prose.
    expect(generated[0]).toBe('idea');
    expect(generated[1]).toBe('prose');
    expect(new Set(generated.slice(2))).toEqual(new Set(['comicScript', 'teleplay']));

    // Issue status flips to needs-review when all stages complete (user must
    // review before marking shipped).
    const final = await issuesSvc.getIssue(issue.id);
    expect(final.status).toBe('needs-review');
  });

  it('only generates the requested script stages via the scripts option', async () => {
    const { issue } = await seed();
    await autoRunner.startAutoRunTextStages(issue.id, { scripts: ['comicScript'] });
    await waitFor(() => {
      const run = autoRunner.__testing.runs.get(issue.id);
      return run?.lastPayload?.type === 'complete';
    });
    expect(generated).toContain('idea');
    expect(generated).toContain('prose');
    expect(generated).toContain('comicScript');
    expect(generated).not.toContain('teleplay');
  });

  it('skips a stage that is already ready (no force)', async () => {
    const { issue } = await seed();
    await issuesSvc.updateStage(issue.id, 'idea', { status: 'ready', output: 'PREFILLED-IDEA' });
    await autoRunner.startAutoRunTextStages(issue.id);
    await waitFor(() => generated.length === 3);
    expect(generated).not.toContain('idea');
    expect(generated).toContain('prose');
    expect(generated).toContain('comicScript');
    expect(generated).toContain('teleplay');
  });

  it('reruns a ready stage when force=true', async () => {
    const { issue } = await seed();
    await issuesSvc.updateStage(issue.id, 'idea', { status: 'ready', output: 'PREFILLED-IDEA' });
    await autoRunner.startAutoRunTextStages(issue.id, { force: true });
    await waitFor(() => generated.length === 4);
    expect(generated).toContain('idea');
  });

  it('does NOT back-fill prose when a script stage is already authored (imported script-first)', async () => {
    // An imported comic seeds stages.comicScript ready with prose empty.
    // Forward-generating prose would synthesize content the script wasn't
    // derived from and (via editorialAnalysis's prose-preference) shadow the
    // verbatim script — so the auto-runner must skip prose here.
    const { issue } = await seed();
    await issuesSvc.updateStage(issue.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nA scene.' });
    await autoRunner.startAutoRunTextStages(issue.id);
    await waitFor(() => {
      const run = autoRunner.__testing.runs.get(issue.id);
      return run?.lastPayload?.type === 'complete';
    });
    expect(generated).not.toContain('prose');      // skipped — script-first
    expect(generated).not.toContain('comicScript'); // already ready
    // teleplay must NOT be generated from empty prose — it has no source to
    // adapt, so generating it would burn an LLM call + persist a bogus stage.
    expect(generated).not.toContain('teleplay');
    const final = await issuesSvc.getIssue(issue.id);
    expect(final.stages?.prose?.output || '').toBe('');
    expect(final.stages?.teleplay?.output || '').toBe('');
  });

  it('DOES generate prose for a script-first issue when force=true', async () => {
    const { issue } = await seed();
    await issuesSvc.updateStage(issue.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nA scene.' });
    await autoRunner.startAutoRunTextStages(issue.id, { force: true });
    await waitFor(() => generated.includes('prose'));
    expect(generated).toContain('prose');
  });

  it('returns alreadyRunning=true on concurrent start', async () => {
    const { issue } = await seed();
    const first = await autoRunner.startAutoRunTextStages(issue.id);
    const second = await autoRunner.startAutoRunTextStages(issue.id);
    expect(second.alreadyRunning).toBe(true);
    expect(second.runId).toBe(first.runId);
    await waitFor(() => generated.length === 4);
  });

  it('does NOT kick off episodeVideo by default', async () => {
    const { issue } = await seed();
    await autoRunner.startAutoRunTextStages(issue.id);
    await waitFor(() => generated.length === 4);
    // Give the coordinator's terminal broadcast a chance to land.
    await waitFor(() => {
      const run = autoRunner.__testing.runs.get(issue.id);
      return run?.lastPayload?.type === 'complete';
    });
    expect(videoKickoffs).toHaveLength(0);
  });

  it('kicks off episodeVideo when includeVideo:true', async () => {
    const { issue } = await seed();
    await issuesSvc.updateStage(issue.id, 'storyboards', {
      status: 'edited',
      scenes: [{ description: 'a scene' }, { description: 'another' }],
    });
    await autoRunner.startAutoRunTextStages(issue.id, { includeVideo: true });
    await waitFor(() => videoKickoffs.length === 1, { timeoutMs: 2000 });
    expect(videoKickoffs[0].issueId).toBe(issue.id);
  });

  it('cancelAutoRun stops the chain between stages', async () => {
    const { issue } = await seed();
    // Generator needs a real timer delay so the test can poll generated,
    // fire cancel, and have the coordinator's cancelRequested check land
    // BEFORE the next stage kicks off. setImmediate microtask yielding
    // isn't enough — vitest's setTimeout polling won't get a chance to run
    // between micro-tasks.
    const textStages = await import('./textStages.js');
    textStages.generateStage.mockImplementation(async (issueId, stageId) => {
      generated.push(stageId);
      await new Promise((r) => setTimeout(r, 50));
      const { issue: i, stage } = await issuesSvc.updateStage(issueId, stageId, {
        status: 'ready', output: `O-${stageId}`, lastRunId: `r-${stageId}`,
      });
      return { issue: i, stage, runId: `r-${stageId}` };
    });

    autoRunner.startAutoRunTextStages(issue.id);
    // Wait until at least the first stage starts, then cancel.
    await waitFor(() => generated.length >= 1);
    autoRunner.cancelAutoRun(issue.id);
    // Coordinator must broadcast a terminal frame (canceled or complete)
    // before we assert. The finished run lingers in `runs` for the SSE replay
    // grace window (so its `lastPayload` is still readable) even though
    // `isAutoRunActive` already reports false — so we read the frame directly.
    await waitFor(() => {
      const run = autoRunner.__testing.runs.get(issue.id);
      const t = run?.lastPayload?.type;
      return t === 'canceled' || t === 'complete' || t === 'error';
    });
    expect(generated.length).toBeLessThan(4);
    const finalRun = autoRunner.__testing.runs.get(issue.id);
    expect(finalRun?.lastPayload?.type).toBe('canceled');
  });

  describe('recoverStuckAutoRuns', () => {
    it('demotes any issue in status: running to needs-review on boot', async () => {
      const series = await seriesSvc.createSeries({ name: 'S' });
      const a = await issuesSvc.createIssue({ seriesId: series.id, title: 'Stuck A' });
      const b = await issuesSvc.createIssue({ seriesId: series.id, title: 'Stuck B' });
      const c = await issuesSvc.createIssue({ seriesId: series.id, title: 'Not stuck' });
      await issuesSvc.updateIssue(a.id, { status: 'running' });
      await issuesSvc.updateIssue(b.id, { status: 'running' });
      await issuesSvc.updateIssue(c.id, { status: 'needs-review' });

      const count = await autoRunner.recoverStuckAutoRuns();
      expect(count).toBe(2);

      expect((await issuesSvc.getIssue(a.id)).status).toBe('needs-review');
      expect((await issuesSvc.getIssue(b.id)).status).toBe('needs-review');
      // Already-terminal issue is left untouched
      expect((await issuesSvc.getIssue(c.id)).status).toBe('needs-review');
    });

    it('returns 0 when no issues are stuck (idempotent — safe to call on every boot)', async () => {
      const count = await autoRunner.recoverStuckAutoRuns();
      expect(count).toBe(0);
    });
  });

  describe('during a maintenance hold', () => {
    const beginHold = () => gate.admission.begin({ reason: 'Fixture update', owner: 'Fixture' });
    const endHold = () => {
      const { hold } = gate.admission.status();
      if (hold) gate.admission.resume({ id: hold.id, revision: hold.revision });
    };
    const finished = (issueId) => !autoRunner.isAutoRunActive(issueId);

    // Refuse like the provider call does while the hold is on.
    async function refuseWhileHeld() {
      const { generateStage } = await import('./textStages.js');
      const impl = generateStage.getMockImplementation();
      generateStage.mockImplementation(async (...args) => { gate.admission.assertOpen(); return impl(...args); });
      return () => generateStage.mockImplementation(impl);
    }

    async function startWaiting(options) {
      const restore = await refuseWhileHeld();
      const { issue } = await seed();
      beginHold();
      await autoRunner.startAutoRunTextStages(issue.id, options);
      await waitFor(() => autoRunner.__testing.runs.get(issue.id)?.lastPayload?.type === 'stage:waiting');
      return { issue, restore };
    }

    it('waits, then runs every stage once when the hold ends', async () => {
      const { issue, restore } = await startWaiting();
      expect(generated).toEqual([]);
      endHold();
      await waitFor(() => finished(issue.id));
      expect([...generated].sort()).toEqual(['comicScript', 'idea', 'prose', 'teleplay']);
      expect(gate.admission.events.listenerCount('changed')).toBe(0);
      restore();
    });

    it.each([
      ['the run is canceled', {}, (id) => autoRunner.cancelAutoRun(id)],
      ['the delegating autopilot was canceled', { isCanceled: () => true }, () => {}],
    ])('starts no stage when %s during the wait', async (_label, options, act) => {
      const { issue, restore } = await startWaiting(options);
      act(issue.id);
      endHold();
      await waitFor(() => finished(issue.id));
      expect(generated).toEqual([]);
      expect(autoRunner.__testing.runs.get(issue.id).lastPayload.type).toBe('canceled');
      expect(gate.admission.events.listenerCount('changed')).toBe(0);
      restore();
    });
  });
});
