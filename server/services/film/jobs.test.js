import { afterEach, expect, it } from 'vitest';
import { listActiveRenders } from '../renderActivity.js';
import { __resetBlenderJobsForTests, createBlenderJob, listBlenderJobs, updateBlenderJob } from './jobs.js';

afterEach(__resetBlenderJobsForTests);

it('counts a film job as waiting until it runs, then as live work until it ends', () => {
  const owner = { kind: 'music-video', id: 'proj-1', emit: () => {} };
  const entry = createBlenderJob(owner, { kind: 'render', shotId: 'shot-1', quality: 'final' });
  const [waiting] = listActiveRenders();
  expect(waiting).toMatchObject({ kind: 'film', to: '/music-video/proj-1', queued: true });
  updateBlenderJob(entry, { status: 'running' });
  updateBlenderJob(entry, { index: 4, total: 10 });
  const [running] = listActiveRenders();
  expect(running).toMatchObject({ kind: 'film', id: waiting.id, to: '/music-video/proj-1' });
  expect(running).not.toHaveProperty('queued');
  updateBlenderJob(entry, { status: 'error', error: 'Render failed' });
  expect(listActiveRenders()).toEqual([]);
});

it('links a Code Animation or World Builder scene film job to its own page', () => {
  createBlenderJob({ kind: 'code-animation', id: 'film-1', emit: () => {} }, { kind: 'render', shotId: 'shot-1', quality: 'final' });
  expect(listActiveRenders()).toEqual([expect.objectContaining({ to: '/code-animation/production/films/film-1' })]);
});

it('keeps why a shot failed through a long batch, until that shot is rendered again', () => {
  const owner = { kind: 'music-video', id: 'proj-1', emit: () => {} };
  const queue = (count, quality = 'final') => Array.from({ length: count }, (_, i) => createBlenderJob(owner, { kind: 'render', shotId: `s${i}`, quality }));
  const finish = (jobs) => jobs.forEach((entry) => updateBlenderJob(entry, { status: 'done' }));
  const failures = () => listBlenderJobs(owner).filter((job) => job.status === 'error');

  const batch = queue(55);
  const failed = batch.splice(4, 1)[0];
  updateBlenderJob(failed, { status: 'error', error: 'Shot s4 has no camera', logFile: 's4.log' });
  finish(batch);
  // The same shot at another quality says nothing about this failure.
  finish(queue(30, 'preview'));
  expect(failures()).toEqual([expect.objectContaining({ id: failed.job.id, error: 'Shot s4 has no camera', logFile: 's4.log' })]);
  expect(listBlenderJobs(owner)).toHaveLength(21);

  finish(queue(25));
  expect(failures()).toEqual([]);
  expect(listBlenderJobs(owner)).toHaveLength(20);
});
