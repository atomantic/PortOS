import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import {
  projects, service, jobs, runPrompt, queueJob, enqueue, keyOf, current, until, runTo, seed, testDeps,
} from './castAndSetsService.testFixtures.js';
import { musicVideoEvents } from '../events.js';
import { presentProjectCastAndSets } from '../processPins.js';

// The real journal, in a temporary folder.
const gate = vi.hoisted(() => ({ root: null, admission: null }));
vi.mock('../../../lib/maintenanceAdmission.js', async (load) => {
  const actual = await load();
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  gate.root = mkdtempSync(join(tmpdir(), 'portos-cast-maintenance-'));
  gate.admission = actual.createMaintenanceAdmission(gate.root);
  return { ...actual, maintenance: gate.admission };
});

const beginHold = () => gate.admission.begin({ reason: 'Fixture update', owner: 'Fixture' });
const endHold = () => {
  const { hold } = gate.admission.status();
  if (hold) gate.admission.resume({ id: hold.id, revision: hold.revision });
};
const listeners = () => gate.admission.events.listenerCount('changed');
const admitted = (work) => gate.admission.run('fixture', 'cast-sets', work);
const waiting = () => vi.waitFor(() => expect(listeners()).toBe(1));
const stageOf = async (id) => (await current(id)).castAndSets;
const shownStage = (project) => presentProjectCastAndSets(project).castAndSets;

beforeEach(endHold);
afterAll(() => rm(gate.root, { recursive: true, force: true }));

describe('Cast & Sets during a maintenance hold', () => {
  it('runs a refused creative direction once when the hold ends', async () => {
    const answer = await runPrompt();
    runPrompt.mockClear().mockImplementation(() => admitted(async () => answer));
    const project = await seed();
    const events = [];
    musicVideoEvents.on('cast-and-sets', (event) => events.push(event));
    beginHold();
    await service.startCastAndSets(project.id);
    await waiting();
    expect(await stageOf(project.id)).toMatchObject({ status: 'directing', stopReason: null });
    expect(shownStage(await current(project.id))).toMatchObject({ waitingForMaintenance: true });
    await vi.waitFor(() => expect(events.at(-1)?.stage).toMatchObject({ waitingForMaintenance: true }));
    endHold();
    await runTo(project.id, 'review');
    expect(events.at(-1).stage).not.toHaveProperty('waitingForMaintenance');
    expect(shownStage(await current(project.id))).not.toHaveProperty('waitingForMaintenance');
    expect(runPrompt).toHaveBeenCalledTimes(2); // refused, then run
  });

  it('keeps a refused image pending, uncounted, and queues it once after the hold', async () => {
    enqueue.mockImplementation((job) => admitted(() => queueJob(job)));
    const project = await seed();
    beginHold();
    await service.startCastAndSets(project.id);
    await waiting();
    const held = await stageOf(project.id);
    expect(held.status).toBe('imaging');
    expect(Object.values(held.images).filter((image) => image.status !== 'pending' || image.failures)).toEqual([]);
    expect(jobs).toEqual([]);
    endHold();
    await runTo(project.id, 'review');
    expect(new Set(jobs.map(keyOf)).size).toBe(jobs.length);
  });

  it('records no verdict for a refused inspection and reviews each image once after the hold', async () => {
    const reviewImage = vi.fn(({ beforeExecute }) => admitted(async () => {
      await beforeExecute();
      return { verdict: 'pass', discrepancy: '' };
    }));
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage }));
    const project = await seed();
    // The hold starts as the first image reaches review.
    reviewImage.mockImplementationOnce((args) => { beginHold(); return admitted(async () => args); });
    await service.startCastAndSets(project.id);
    await expect(runTo(project.id, 'review', { timeoutMs: 1500 })).rejects.toThrow('timed out');
    await waiting();
    expect(Object.values((await stageOf(project.id)).images).filter((image) => image.inspection)).toEqual([]);
    endHold();
    await runTo(project.id, 'review');
    const images = Object.values((await stageOf(project.id)).images);
    expect(images.map((image) => image.inspection.attempts)).toEqual(images.map(() => 1));
    expect(reviewImage).toHaveBeenCalledTimes(images.length + 1);
  });

  it('stays interrupted when the run driving it is stopped during the wait', async () => {
    runPrompt.mockImplementation(() => admitted(async () => ({ text: '' })));
    const project = await seed();
    const setRun = (status) => projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, autonomousRun: { status } } }));
    await setRun('running');
    beginHold();
    await service.startCastAndSets(project.id);
    await waiting();
    await setRun('stopped');
    endHold();
    await until(async () => (await stageOf(project.id)).processId === null, 'the stage to be released');
    expect(runPrompt).toHaveBeenCalledOnce();
  });
});
