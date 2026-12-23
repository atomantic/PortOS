import { describe, expect, it, vi, beforeEach, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { doubles, runOf, service, settled, store } from './autonomousService.testFixtures.js';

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
});
