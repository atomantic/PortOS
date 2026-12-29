import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const timerState = vi.hoisted(() => ({ now: 1_000_000, delays: [] }));
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn(async (ms = 0) => {
    timerState.delays.push(ms);
    timerState.now += ms;
  }),
}));

import { sunoAdapter } from './suno.js';
import { PUBLISH_STEP_TIMEOUT_MS as T } from './browser.js';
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

// Exercise the real caption prepare flow without touching a live browser or clicking Publish.
const captionPage = ({ captionMode = 'normal' } = {}) => {
  const calls = { visibleClicked: [], fillTimeouts: [], inputValueTimeouts: [], detailsHidden: false };
  let filledValue = '';
  let captionPolls = 0;

  return {
    calls,
    goto: async () => {},
    url: () => SONG_URL,
    waitForFunction: async () => ({ jsonValue: async () => 'ready' }),
    evaluate: async (fn, arg) => {
      if (fn === markSunoSongMenu) return true;
      // clickVisibleText(page, text) passes [selector, text]
      if (Array.isArray(arg)) {
        calls.visibleClicked.push(arg[1]);
        return true;
      }
      return true;
    },
    locator: (sel) => {
      const node = {
        count: async () => 1,
        click: async () => {},
        waitFor: async () => {},
        filter: () => node,
        first: () => node,
        getByText: () => node,
        fill: async (value, opts) => {
          calls.fillTimeouts.push(opts?.timeout);
          filledValue = value;
        },
        inputValue: async (opts) => {
          calls.inputValueTimeouts.push(opts?.timeout);
          if (!opts?.timeout || opts.timeout <= 0) throw new Error('unbounded inputValue timeout');
          captionPolls += 1;
          if (captionMode === 'disappeared') {
            timerState.now += opts.timeout;
            throw Object.assign(new Error(`locator.inputValue: Timeout ${opts.timeout}ms exceeded`), { name: 'TimeoutError' });
          }
          if (captionMode === 'ambiguous') {
            throw new Error('locator.inputValue: Error: strict mode violation: resolved to 2 elements');
          }
          if (captionMode === 'replaced' && captionPolls === 1) {
            // Transiently detached/replaced textarea still reads empty before re-mounting with the caption.
            timerState.now += 120;
            return '';
          }
          return filledValue;
        },
        locator: (sub) => ({
          waitFor: async ({ state } = {}) => {
            if (sub.includes('ancestor::*[@role="dialog"]') && state === 'hidden') calls.detailsHidden = true;
          },
        }),
      };
      return node;
    },
  };
};

describe('Suno prepare caption polling', () => {
  beforeEach(() => {
    timerState.now = 1_000_000;
    timerState.delays = [];
    vi.spyOn(Date, 'now').mockImplementation(() => timerState.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recovers when the caption field is transiently replaced, bounds every read, and saves without publishing', async () => {
    const page = captionPage({ captionMode: 'replaced' });
    const summary = await sunoAdapter.prepare(page, { songUrl: SONG_URL, caption: 'Watch the video' });
    expect(summary).toEqual({ songUrl: SONG_URL, cover: false, caption: 'Watch the video', pinned: false });
    expect(page.calls.fillTimeouts).toEqual([T]);
    expect(page.calls.inputValueTimeouts).toEqual([T, T - 120 - 250]);
    expect(page.calls.visibleClicked).toEqual(['Save']);
    expect(page.calls.detailsHidden).toBe(true);
  });

  it('fails at the step deadline without clicking Save or Publish when the caption field disappears', async () => {
    const page = captionPage({ captionMode: 'disappeared' });
    const startedAt = timerState.now;
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL, caption: 'Watch the video' }))
      .rejects.toMatchObject({ status: 409, code: 'PUBLISH_STEP_TIMEOUT' });
    expect(timerState.now - startedAt).toBe(T);
    expect(page.calls.inputValueTimeouts).toEqual([T]);
    expect(page.calls.visibleClicked).toEqual([]);
    expect(page.calls.detailsHidden).toBe(false);
  });

  it('fails closed without clicking Save or Publish when the caption locator is ambiguous', async () => {
    const page = captionPage({ captionMode: 'ambiguous' });
    await expect(sunoAdapter.prepare(page, { songUrl: SONG_URL, caption: 'Watch the video' }))
      .rejects.toThrow(/strict mode violation/);
    expect(page.calls.visibleClicked).toEqual([]);
    expect(page.calls.detailsHidden).toBe(false);
  });
});
