import { expect, it, vi } from 'vitest';
import { getAppById, updateApp } from '../apps.js';
import { persistState } from './state.js';

vi.mock('../apps.js', () => ({ getAppById: vi.fn(), updateApp: vi.fn() }));

it('merges overlapping patches onto the latest persisted reviewer state', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let app = { issueWatcherState: {} };
  getAppById.mockImplementation(async () => app);
  updateApp.mockImplementationOnce(async (_id, patch) => {
    entered.resolve();
    await release.promise;
    app = { ...app, ...patch };
    return app;
  }).mockImplementation(async (_id, patch) => {
    app = { ...app, ...patch };
    return app;
  });

  const approval = persistState('demo', { approvedPullRequests: [{ number: 42 }] });
  await entered.promise;
  const poll = persistState('demo', (state) => ({ checked: state.approvedPullRequests?.length ?? 0 }));
  try {
    await Promise.resolve();
    expect(getAppById).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await Promise.all([approval, poll]);
  }
  expect(app.issueWatcherState).toEqual({ approvedPullRequests: [{ number: 42 }], checked: 1 });
});
