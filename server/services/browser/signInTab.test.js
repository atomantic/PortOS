import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signInTabPath } from './signInTab.js';

const SITE = 'https://studio.example.com/upload';
let tabs;
const list = vi.fn(async () => tabs);
const open = vi.fn(async (url) => {
  const tab = { id: `NEW${open.mock.calls.length}`, type: 'page', url };
  tabs.push(tab);
  return tab;
});
const pathOf = (id, site) => `/browser/live/${id}?${new URLSearchParams({ site, control: '1' })}`;

beforeEach(() => {
  tabs = [];
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('finds a tab at the address, and leaves another tab of the same site alone', async () => {
  tabs = [{ id: 'DRAFT', type: 'page', url: 'https://studio.example.com/edit/7' }, { id: 'FRAME', type: 'iframe', url: SITE }];
  expect(await signInTabPath(SITE, { list, open })).toBe(pathOf('NEW1', SITE));
  tabs = [{ id: 'SAME', type: 'page', url: `${SITE}?lang=en` }];
  expect(await signInTabPath(SITE, { list, open })).toBe(pathOf('SAME', SITE));
  expect(open).toHaveBeenCalledOnce();
});

it('uses the tab it opened again after the site sent it to a sign-in page, but not after the user took it elsewhere', async () => {
  const site = 'https://music.example.com/create';
  await signInTabPath(site, { list, open });
  tabs[0].url = 'https://accounts.google.com/signin/v2';
  expect(await signInTabPath(site, { list, open })).toBe(pathOf('NEW1', site));
  tabs[0].url = 'https://example.org/';
  expect(await signInTabPath(site, { list, open })).toBe(pathOf('NEW2', site));
});

it('returns null when the browser cannot answer or open the site', async () => {
  expect(await signInTabPath(SITE, { list: async () => { throw new Error('Browser is off'); }, open })).toBeNull();
  expect(await signInTabPath(SITE, { list, open: async () => { throw new Error('Browser is off'); } })).toBeNull();
});
