import { afterAll, describe, expect, it, vi } from 'vitest';
import { callRoute, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Assert the retired Claude sync paths stay closed behind the real host-control boundary.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-calendar-authority-') }));
afterAll(cleanupTempDataRoots);
const auth = vi.hoisted(() => ({ enabled: false }));
const cli = vi.hoisted(() => vi.fn());
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../lib/cliProviderRun.js', async (importOriginal) => ({
  ...await importOriginal(),
  runCliProviderPrompt: cli,
}));
vi.mock('../services/calendarGoogleApiSync.js', () => ({}));
vi.mock('../services/dailyReview.js', () => ({}));
vi.mock('../services/googleAuth.js', () => ({}));
vi.mock('../services/googleOAuthAutoConfig.js', () => ({}));
vi.mock('../services/messageTokenExtractor.js', () => ({}));

const mounts = [['/api/calendar', (await import('./calendar.js')).default]];

describe('retired Claude Calendar sync behind host control', () => {
  it('requires local or delegated authority and has no route even then, without calling a CLI', async () => {
    auth.enabled = false;
    const { createSession } = await import('../services/auth.js');
    const session = await createSession({ label: 'agent' });
    const id = '00000000-0000-4000-8000-000000000001';
    for (const method of ['google', 'discover']) {
      const path = `/api/calendar/sync/${id}/${method}`;
      auth.enabled = false;
      expect((await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['post', path, {}])).status).toBe(403);
      const local = await callRoute(await hostControlApp('127.0.0.1', mounts), ['post', path, {}]);
      expect(local.status).toBe(404);
      auth.enabled = true;
      const agent = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['post', path, {}], { Authorization: `Bearer ${session.token}` });
      expect(agent.status).toBe(404);
    }
    expect(cli).not.toHaveBeenCalled();
  });
});
