import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const chrome = vi.hoisted(() => ({ tabs: [] }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-browser-help-') }));
vi.mock('./cdpClient.js', async (importOriginal) => ({ ...await importOriginal(), listCdpPages: async () => chrome.tabs }));
afterAll(cleanupTempDataRoots);

const { completeTabHelp, listTabHelpRequests, requestTabHelp } = await import('./helpRequests.js');
const { clearAll, getNotifications, removeNotification } = await import('../notifications.js');

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  chrome.tabs = [
    { id: 'TAB1', type: 'page', title: 'Private inbox', url: 'https://login.example.com/start?token=secret' },
    { id: 'TAB2', type: 'page', title: 'Blank', url: 'about:blank' },
    { id: 'FRAME', type: 'iframe', url: 'https://example.com/' },
  ];
  for (const { metadata } of await getNotifications({ includeHidden: true })) await completeTabHelp(metadata.targetId);
  await clearAll();
});

it('keeps one notification per tab, which links to the tab and holds the latest reason', async () => {
  const result = await requestTabHelp({ targetId: 'TAB1', reason: 'Sign in\n  please' });
  expect(result).toEqual({ targetId: 'TAB1', status: 'waiting' });
  const [first] = await getNotifications();
  expect(first).toMatchObject({
    type: 'browser_help_request', description: 'Sign in please', read: false,
    link: `/browser/live/TAB1?${new URLSearchParams({ site: 'https://login.example.com', control: '1' })}`,
  });
  expect(JSON.stringify(first)).not.toMatch(/secret|Private inbox/);

  await requestTabHelp({ targetId: 'TAB1', reason: 'Sign in please' });
  expect((await getNotifications()).map(({ id }) => id)).toEqual([first.id]);

  await requestTabHelp({ targetId: 'TAB1', reason: 'Enter the code' });
  await requestTabHelp({ targetId: 'TAB2', reason: 'Pick a plan' });
  expect((await getNotifications()).map(({ description }) => description).sort()).toEqual(['Enter the code', 'Pick a plan']);
});

it('reports whether the user is done, and asks again after that', async () => {
  await requestTabHelp({ targetId: 'TAB1', reason: 'Sign in' });
  const [{ id }] = await getNotifications();
  await removeNotification(id);
  const waiting = { targetId: 'TAB1', reason: 'Sign in', requestedAt: expect.any(String), status: 'waiting' };
  expect(await listTabHelpRequests()).toEqual([waiting]);

  await completeTabHelp('TAB1');
  expect(await listTabHelpRequests()).toEqual([{ ...waiting, status: 'done' }]);

  await requestTabHelp({ targetId: 'TAB1', reason: 'Sign in' });
  expect(await listTabHelpRequests()).toEqual([waiting]);
});

it.each(['GONE', 'FRAME'])('refuses %s, which is not an open tab', async (targetId) => {
  await expect(requestTabHelp({ targetId, reason: 'Sign in' })).rejects.toMatchObject({ status: 404, code: 'TAB_NOT_FOUND' });
  expect(await getNotifications()).toEqual([]);
});
