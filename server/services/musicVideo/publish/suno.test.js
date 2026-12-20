import { describe, it, expect } from 'vitest';
import { sunoAdapter } from './suno.js';
import { markSunoSongMenu } from '../../../lib/sunoPage.js';

const SONG = '12345678-abcd-4abc-8abc-123456789abc';
const SONG_URL = `https://suno.com/song/${SONG}`;
const LANDED = '87654321-dcba-4cba-8cba-cba987654321';

// Stop at the dialog wait. A click before Suno handles events leaves the toggle closed.
const fakePage = ({ url = SONG_URL, marks = true, ignoredClicks = 0, missingPublish = false } = {}) => {
  const calls = { marked: [], clicked: [] };
  return {
    calls,
    goto: async () => {},
    url: () => url,
    waitForFunction: async () => ({ jsonValue: async () => /login|sign-?in/.test(url) ? 'signed-out' : 'ready' }),
    evaluate: async (fn, arg) => {
      if (fn === markSunoSongMenu) { calls.marked.push(arg.songId); return marks; }
      return true;
    },
    locator: (sel) => {
      const node = {
        count: async () => 1,
        click: async () => {
          calls.clicked.push(sel);
          if (missingPublish && sel === '[role=menuitem]:visible') throw new Error('Publish unavailable');
        },
        waitFor: async () => {
          if (sel === '[role=dialog]') throw new Error('stop here');
          if (sel !== '[data-portos-song-menu]:not([aria-expanded="false"])') throw new Error('unexpected selector');
          if (calls.clicked.length <= ignoredClicks) throw Object.assign(new Error('closed'), { name: 'TimeoutError' });
        },
        filter: () => node,
        first: () => node,
      };
      return node;
    },
  };
};

describe('Suno prepare', () => {
  it('requests login only when the readiness helper identifies a sign-in page', async () => {
    const page = fakePage({ url: 'https://suno.com/sign-in' });
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    expect(page.calls.clicked).toEqual([]);
  });

  it("opens the menu marked as the page song's own", async () => {
    const page = fakePage();
    await expect(sunoAdapter.prepare(page, { songUrl: `https://suno.com/song/${SONG}` })).rejects.toThrow(/stop here/);
    expect(page.calls.marked).toEqual([SONG]);
    expect(page.calls.clicked[0]).toBe('[data-portos-song-menu]');
  });

  it('retries a click lost before Suno handles it, then selects Publish only once', async () => {
    const page = fakePage({ ignoredClicks: 1 });
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL })).rejects.toThrow(/stop here/);
    expect(page.calls.clicked).toEqual(['[data-portos-song-menu]', '[data-portos-song-menu]', '[role=menuitem]:visible']);
  });

  it('identifies a stuck toggle without ever clicking a menu item', async () => {
    const page = fakePage({ ignoredClicks: Infinity });
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL })).rejects.toThrow(/open the song menu .*stayed closed/);
    expect(page.calls.clicked.length).toBeGreaterThan(1);
    expect(new Set(page.calls.clicked)).toEqual(new Set(['[data-portos-song-menu]']));
  });

  it('does not retry a missing Publish action once the menu opened', async () => {
    const page = fakePage({ missingPublish: true });
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL })).rejects.toThrow(/open the Publish dialog .*Publish unavailable/);
    expect(page.calls.clicked).toEqual(['[data-portos-song-menu]', '[role=menuitem]:visible']);
  });

  it('uses the song the page landed on when the link redirected', async () => {
    const page = fakePage({ url: `https://suno.com/song/${LANDED}?sh=abc` });
    await expect(sunoAdapter.prepare(page, { songUrl: `https://suno.com/song/${SONG}` })).rejects.toThrow(/stop here/);
    expect(page.calls.marked).toEqual([LANDED]);
  });

  it("fails before clicking anything when only other songs' menus are on the page", async () => {
    const page = fakePage({ marks: false });
    await expect(sunoAdapter.prepare(page, { songUrl: `https://suno.com/song/${SONG}` })).rejects.toThrow(/no menu could be tied to this page's own song/);
    expect(page.calls.clicked).toEqual([]);
  });

  it('names the URL when neither it nor the page carries a song id', async () => {
    const page = fakePage({ url: 'https://suno.com/s/abc' });
    await expect(sunoAdapter.prepare(page, { songUrl: 'https://suno.com/s/abc' })).rejects.toThrow(/no song id in https:\/\/suno\.com\/s\/abc/);
    expect(page.calls.clicked).toEqual([]);
  });
});
