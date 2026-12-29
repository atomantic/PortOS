import { describe, expect, it } from 'vitest';
import { substackNotesAdapter } from './substackNotes.js';

function fakePage(url = 'https://substack.com/home') {
  const log = [];
  const element = name => ({
    first: () => element(name), or: () => element(name), count: async () => 1, waitFor: async () => {},
    click: async () => log.push(name),
  });
  return { log, goto: async to => log.push(to), url: () => url, getByRole: (_, { name }) => element(name) };
}

describe('Substack Notes handoff', () => {
  it('opens the documented Note composer and returns prepared material without posting or attaching', async () => {
    const page = fakePage();
    const result = await substackNotesAdapter.prepare(page, { caption: 'Synthetic caption', video: { name: 'clip.mp4', path: '/test/clip.mp4' } });
    expect(page.log).toEqual(['https://substack.com/home', 'Create', 'Note']);
    expect(result).toMatchObject({ note: 'Synthetic caption', video: 'clip.mp4', 'File to attach': '/test/clip.mp4' });
    expect(result.next).toContain('Nothing has been uploaded or posted');
  });
  it('refuses an unexpected origin', async () => {
    await expect(substackNotesAdapter.prepare(fakePage('https://example.com/home'), { caption: 'Synthetic' }))
      .rejects.toMatchObject({ code: 'PUBLISH_WRONG_ACCOUNT' });
  });
});
