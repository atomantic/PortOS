import { describe, expect, it, vi, beforeEach, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { creativeReview, doubles, runOf, service, settled, store } from './autonomousService.testFixtures.js';

// The real journal, in a temporary folder.
const gate = vi.hoisted(() => ({ root: null, admission: null }));
vi.mock('../../../lib/maintenanceAdmission.js', async (load) => {
  const actual = await load();
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  gate.root = mkdtempSync(join(tmpdir(), 'portos-mv-maintenance-'));
  gate.admission = actual.createMaintenanceAdmission(gate.root);
  return { ...actual, maintenance: gate.admission };
});

const beginHold = () => gate.admission.begin({ reason: 'Fixture update', owner: 'Fixture' });
const endHold = () => {
  const { hold } = gate.admission.status();
  if (hold) gate.admission.resume({ id: hold.id, revision: hold.revision });
};
const listeners = () => gate.admission.events.listenerCount('changed');
const ORCHESTRATOR = { providerId: 'orch', model: 'judge' };
/** An orchestrator double: `answers[checkpoint]` queue verdicts, anything else approves. */
function orchestrate(answers = {}) {
  const checkpointOf = (prompt) => ['the LYRICS', 'SOUND AND LOOK', 'finished SONG', 'ART DIRECTION', 'STORYBOARD', 'the STILLS']
    .find((marker) => prompt.includes(marker)) || 'final';
  doubles.orchestrate = vi.fn(async ({ prompt }) => ({
    text: JSON.stringify(answers[checkpointOf(prompt)]?.shift() || { verdict: 'approve', score: 8 }),
    route: ORCHESTRATOR, visual: true }));
  doubles.addFeedback = vi.fn(async () => ({ feedbackId: 'feedback-1' }));
  doubles.closeFeedback = vi.fn(async () => {});
  doubles.alignLyrics = vi.fn(async () => {});
  doubles.galleryImagePath = vi.fn(async (name) => `/gallery/${name}`);
  doubles.finalReviewFrames = vi.fn(async () => ({ images: [], frameTimes: [], facts: {}, cleanup: async () => {} }));
  service.__setAutonomousDepsForTests(doubles);
}
const reviewed = (checkpoint) => (runOf().orchestration?.reviews || []).filter((r) => r.checkpoint === checkpoint);
async function toProduction(brief = {}) {
  await service.startAutonomousVideo({ prompt: 'p', orchestrator: ORCHESTRATOR, ...brief }, { autoApproveAuthorized: true });
  await vi.waitFor(() => expect(runOf()?.output.productionRunId, JSON.stringify([runOf()?.status, runOf()?.error, runOf()?.stage])).toBe('mvpr-1'), { timeout: 5000 });
}
const production = (status, patch = {}) => {
  const run = { id: 'mvpr-1', status, createdAt: '2026-01-01T00:00:00.000Z', ...patch };
  store.get('mv-auto').productionRuns = [run];
  return service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run });
};
const rendered = (jobId) => {
  doubles.activeRenderJobId.mockResolvedValue(null);
  store.get('mv-auto').renderHistoryId = jobId;
  return service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId, status: 'completed' });
};
/** Make a provider double ask admission, as the real provider and render calls do. */
const admitted = (name) => {
  const impl = doubles[name].getMockImplementation();
  doubles[name].mockImplementation((...args) => gate.admission.run('fixture', name, () => impl(...args)));
};
const waitsForMaintenance = (stage) => vi.waitFor(() => {
  expect(runOf()).toMatchObject({ status: 'running', stage, stages: { [stage]: { status: 'running', step: 'maintenance', error: null } } });
});

beforeEach(endHold);
afterAll(() => rm(gate.root, { recursive: true, force: true }));

describe('autonomous run during a maintenance hold', () => {
  it('waits at the refused stage and runs it once when the hold ends', async () => {
    admitted('draftCreativeBrief');
    beginHold();
    await service.startAutonomousVideo({ prompt: 'p' });
    await waitsForMaintenance('brief');
    endHold();
    await vi.waitFor(() => expect(runOf().output.productionRunId).toBe('mvpr-1'));
    expect(doubles.draftCreativeBrief).toHaveBeenCalledTimes(2); // refused, then run
    expect(listeners()).toBe(0);
  });

  it.each([
    ['stopAutonomousVideo', 'stopped'],
    ['cancelAutonomousVideo', 'canceled'],
  ])('%s ends the wait, and the run stays %s after the hold', async (action, status) => {
    admitted('draftCreativeBrief');
    beginHold();
    await service.startAutonomousVideo({ prompt: 'p' });
    await waitsForMaintenance('brief');
    await service[action]('mv-auto');
    expect(listeners()).toBe(0);
    endHold();
    await service.__testing.settleBackground();
    expect(runOf().status).toBe(status);
    expect(doubles.draftCreativeBrief).toHaveBeenCalledOnce();
  });

  it('a stop and resume during the hold leaves one wait, so the stage runs once', async () => {
    admitted('draftCreativeBrief');
    beginHold();
    await service.startAutonomousVideo({ prompt: 'p' });
    await waitsForMaintenance('brief');
    await service.stopAutonomousVideo('mv-auto');
    await service.resumeAutonomousVideo('mv-auto');
    await waitsForMaintenance('brief');
    expect(listeners()).toBe(1);
    endHold();
    await vi.waitFor(() => expect(runOf().output.productionRunId).toBe('mvpr-1'));
    expect(doubles.draftCreativeBrief).toHaveBeenCalledTimes(3); // two refused, one run
  });

  it('renders the final video after the hold, not the film made before it', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    admitted('renderVideo');
    beginHold();
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await waitsForMaintenance('produce');
    // A re-render (after a revision) still records the earlier, finished film.
    const project = store.get('mv-auto');
    project.renderHistoryId = 'render-old';
    project.autonomousRun.output.renderJobId = 'render-old';
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-old', status: 'completed' });
    expect(runOf().status).toBe('running');
    endHold();
    await vi.waitFor(() => expect(runOf().output.renderJobId).toBe('render-1'));
    expect(doubles.renderVideo).toHaveBeenCalledTimes(2);
    expect(runOf().stages.produce.step).toBe('rendering');
    store.get('mv-auto').renderHistoryId = 'render-1';
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    await settled('completed');
  });

  const stillsReady = async () => {
    orchestrate();
    await toProduction({ tools: ['image:local'] });
    store.get('mv-auto').scenes = [{ sceneId: 'a', referenceImageId: 'a1.png' }];
    admitted('orchestrate');
    beginHold();
    await production('awaiting-video');
    await waitsForMaintenance('produce');
  };

  it('reviews the stills once, after the hold', async () => {
    await stillsReady();
    expect(reviewed('stills')).toEqual([]);
    endHold();
    await vi.waitFor(() => expect(runOf()).toMatchObject({ status: 'awaiting-approval', awaiting: 'stills' }));
    expect(reviewed('stills')).toMatchObject([{ verdict: 'approve' }]);
  });

  it.each([
    ['stopAutonomousVideo', 'stopped'],
    ['cancelAutonomousVideo', 'canceled'],
  ])('%s during a refused stills review leaves the run %s', async (action, status) => {
    await stillsReady();
    const calls = doubles.orchestrate.mock.calls.length;
    await service[action]('mv-auto');
    endHold();
    await service.__testing.settleBackground();
    expect(listeners()).toBe(0);
    expect(runOf().status).toBe(status);
    expect(doubles.orchestrate).toHaveBeenCalledTimes(calls);
  });

  it('settles a blocked production after the hold', async () => {
    orchestrate();
    await toProduction();
    creativeReview.readiness = { storyboard: { approved: false, problems: [] } };
    doubles.approveProductionReview = vi.fn(async () => { creativeReview.readiness = {}; });
    service.__setAutonomousDepsForTests(doubles);
    admitted('orchestrate');
    beginHold();
    await production('blocked');
    await waitsForMaintenance('produce');
    expect(reviewed('storyboard')).toEqual([]);
    endHold();
    await vi.waitFor(() => expect(doubles.resumeProduction).toHaveBeenCalledOnce());
    expect(reviewed('storyboard')).toMatchObject([{ verdict: 'approve' }]);
    expect(runOf()).toMatchObject({ status: 'running', stages: { produce: { step: null } } });
  });

  it('reviews the finished film once, after the hold, without rendering it again', async () => {
    orchestrate();
    await toProduction();
    await production('completed');
    admitted('orchestrate');
    beginHold();
    await rendered('render-1');
    await waitsForMaintenance('produce');
    expect(reviewed('final')).toEqual([]);
    endHold();
    await settled('completed');
    expect(reviewed('final')).toMatchObject([{ verdict: 'approve' }]);
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
  });

  it('asks a refused final revision again, without spending the one allowed', async () => {
    const flagged = () => ({ verdict: 'revise', notes: 'Stutters.', issues: [{ atSec: 4, text: 'Frozen frame' }] });
    orchestrate({ final: [flagged(), flagged()] });
    doubles.startAutoReview = vi.fn(async () => ({ run: { id: 'mvar-fix' } }));
    service.__setAutonomousDepsForTests(doubles);
    doubles.analyzeSong.mockImplementation(async () => { store.get('mv-auto').scenes = [{ sceneId: 'a', startSec: 0, endSec: 10 }]; });
    await toProduction({ tools: ['image:local'], limits: { maxReviewAttempts: 1 } });
    await production('completed', { limits: { maxGenerations: 40, spendCapUsd: null }, usage: { generations: 10 } });
    admitted('startAutoReview');
    beginHold();
    await rendered('render-1');
    await waitsForMaintenance('produce');
    expect(reviewed('final')).toEqual([]);
    endHold();
    await vi.waitFor(() => expect(runOf().output.finalAutoReviewId).toBe('mvar-fix'));
    expect(reviewed('final')).toMatchObject([{ verdict: 'revise' }]);
  });

  it('sends overlay text findings back after the hold, then renders', async () => {
    orchestrate();
    await toProduction();
    store.get('mv-auto').composition = { mode: 'document', document: { directory: 'example', source: { kind: 'generated' } } };
    doubles.checkOverlayText.mockResolvedValue({ status: 'complete', findings: [{ atSec: 1, message: 'Off frame' }] });
    doubles.generateDocument.mockImplementation(async () => {
      doubles.checkOverlayText.mockResolvedValue({ status: 'complete', findings: [] });
      return { document: { directory: 'example' } };
    });
    admitted('generateDocument');
    admitted('renderVideo');
    beginHold();
    await production('completed');
    await waitsForMaintenance('produce');
    expect(reviewed('text')).toEqual([]);
    endHold();
    await vi.waitFor(() => expect(runOf().output.renderJobId).toBe('render-1'));
    expect(reviewed('text').map((r) => r.verdict)).toEqual(['revise', 'approve']);
  });
});
