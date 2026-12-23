import { afterEach, expect, it } from 'vitest';
import { listActiveRenders } from '../renderActivity.js';
import { __resetBlenderJobsForTests, createBlenderJob, updateBlenderJob } from './jobs.js';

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
