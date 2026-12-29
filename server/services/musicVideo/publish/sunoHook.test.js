import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const timerState = vi.hoisted(() => ({ now: 1_000_000, delays: [] }));
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn(async (ms = 0) => {
    timerState.delays.push(ms);
    timerState.now += ms;
  }),
}));

import { sunoHookAdapter } from './sunoHook.js';
import { pickSongRow } from '../../../lib/sunoSongPicker.js';
import { buildPublishPayload } from './payloads.js';
import { captureMusicVideoEvidence } from '../../../lib/musicVideo/musicVideoDependencies.js';

const ID = '12345678-abcd-4abc-8abc-123456789abc';
const project = (extra = {}) => {
  const base = {
    name: 'Night Drive', scenes: [], renderHistoryId: 'r1', audioAnalysis: { durationSec: 187 },
    publishKit: { links: { song: `https://suno.com/song/${ID}` }, copy: { tiktok: { caption: 'Hook caption' } } },
  };
  const excerpts = [{ id: 'e1', status: 'complete', aspect: '9:16', filename: 'cut.mp4', startSec: 42, endSec: 62, dependencies: captureMusicVideoEvidence(base, { startSec: 42, endSec: 62 }) }];
  return { ...base, excerpts, ...extra };
};

describe('Suno Hook payload', () => {
  it('sets the window to the cut start and keeps the song id, title, length and caption', () => {
    const p = buildPublishPayload('sunoHook', project());
    expect(p).toMatchObject({ songId: ID, title: 'Night Drive', durationSec: 187, startSec: 42, caption: 'Hook caption', showLyrics: false, video: { dir: 'videos', name: 'cut.mp4' } });
  });
  it('prefers Hook copy while retaining legacy caption fallbacks', () => {
    const p = project();
    p.publishKit.copy.sunoHook = { caption: 'Own caption' };
    p.publishKit.copy.shorts = { description: 'Shorts caption' };
    expect(buildPublishPayload('sunoHook', p).caption).toBe('Own caption');
    delete p.publishKit.copy.sunoHook;
    expect(buildPublishPayload('sunoHook', p).caption).toBe('Hook caption');
    delete p.publishKit.copy.tiktok;
    expect(buildPublishPayload('sunoHook', p).caption).toBe('Shorts caption');
  });
  it('says whether the cut it posts is native 9:16 or the fitted master', () => {
    expect(buildPublishPayload('sunoHook', project()).cutLayout).toBe('native');
    const fitted = project({ excerpts: [], renderHistoryId: 'r1', publishKit: {
      ...project().publishKit, master: { renderHistoryId: 'r1' },
      exports: [{ kind: 'vertical-9x16', filename: 'kit.mp4', startSec: 20, endSec: 50, layout: 'fit', fitReason: 'unavailable' }],
    } });
    expect(buildPublishPayload('sunoHook', fitted)).toMatchObject({ startSec: 20, cutLayout: 'fit', video: { name: 'kit.mp4' } });
  });
  const fitted = (duration, startSec) => project({ audioAnalysis: { durationSec: duration }, excerpts: [], publishKit: {
    ...project().publishKit, master: { renderHistoryId: 'r1' },
    exports: [{ kind: 'vertical-9x16', filename: 'window.mp4', startSec, endSec: startSec + 20, layout: 'fit' }],
  } });
  it('uses the actual fractional duration and restricts shorter songs to zero', () => {
    expect(buildPublishPayload('sunoHook', fitted(258.75, 198.75)).startSec).toBe(198.75);
    // The kit's own cut is replaced by a rebuild, which cuts a window a Hook can play.
    expect(() => buildPublishPayload('sunoHook', fitted(258.75, 198.76))).toThrow(/Rebuild the publishing kit/);
    expect(buildPublishPayload('sunoHook', fitted(40, 0))).toMatchObject({ durationSec: 40, startSec: 0 });
    expect(() => buildPublishPayload('sunoHook', fitted(40, 1))).toThrow(/Rebuild the publishing kit/);
    expect(() => buildPublishPayload('sunoHook', fitted(null, 0))).toThrow(/Analyze the song audio/);
  });
  it('does not send the director to a rebuild that could not cut a playable window', () => {
    // Under a minute only 0:00 can open a Hook, and this song's first sung line is later than that.
    const late = { ...fitted(40, 5), lyricCues: [5, 12, 20, 30].map((startSec) => ({ text: 'example line', startSec, endSec: startSec + 4 })) };
    expect(() => buildPublishPayload('sunoHook', late)).toThrow(/Choose or render an earlier 9:16 cut/);
  });
  it('rejects a late default cut but keeps an explicitly selected earlier video and audio together', () => {
    const p = project();
    p.excerpts.push({ id: 'late', status: 'complete', aspect: '9:16', filename: 'late.mp4', startSec: 150, endSec: 170,
      dependencies: captureMusicVideoEvidence(p, { startSec: 150, endSec: 170 }) });
    expect(() => buildPublishPayload('sunoHook', p)).toThrow(/latest Suno Hook window start 2:07/);
    expect(buildPublishPayload('sunoHook', p, { cutId: 'e1' })).toMatchObject({ startSec: 42, video: { name: 'cut.mp4' } });
  });
  it('refuses a missing song URL and a project with no vertical cut', () => {
    expect(() => buildPublishPayload('sunoHook', project({ publishKit: {} }))).toThrow(/Suno song URL/);
    expect(() => buildPublishPayload('sunoHook', project({ excerpts: [] }))).toThrow(/9:16/);
  });
});

describe('pickSongRow', () => {
  const row = (text, html = '') => ({ text, html });
  it('prefers an id match, then the same length, and refuses an ambiguous pick', () => {
    const rows = [row('Night Drive 2:10 synthwave'), row('Night Drive 3:07 synthwave', `<a href="/song/${ID}">`)];
    expect(pickSongRow(rows, { songId: ID, title: 'Night Drive', durationSec: 130 })).toBe(1);
    const noIds = [row('Night Drive 2:10'), row('Night Drive 3:07')];
    expect(pickSongRow(noIds, { songId: ID, title: 'Night Drive', durationSec: 187 })).toBe(1);
    expect(pickSongRow(noIds, { songId: ID, title: 'Night Drive', durationSec: null })).toBe(-1);
    expect(pickSongRow([row('Night Drive 3:07')], { songId: ID, title: 'Night Drive', durationSec: null })).toBe(0);
  });
  it('rejects a different linked take even with the same title and duration', () => {
    const other = row('Night Drive 3:07', '<a href="/song/87654321-dcba-4cba-8cba-cba987654321">');
    expect(pickSongRow([other], { songId: ID, title: 'Night Drive', durationSec: 187 })).toBe(-1);
  });
  it('requires an exact title and uses length to disambiguate exact-title rows', () => {
    expect(pickSongRow([row('Another Song 3:07')], { title: 'Night Drive', durationSec: 187 })).toBe(-1);
    expect(pickSongRow([row('Night Drive (Remix) 3:07')], { title: 'Night Drive', durationSec: 187 })).toBe(-1);
    expect(pickSongRow([row('Night Drive 13:07')], { title: 'Night Drive', durationSec: 187 })).toBe(-1);
    expect(pickSongRow([row('Night Drive 3:07 • synthwave')], { title: 'Night Drive', durationSec: 187 })).toBe(0);
    expect(pickSongRow([row('  NIGHT   DRIVE... 3:07')], { title: 'Night Drive', durationSec: 187 })).toBe(0);
    expect(pickSongRow([row('Use Me 3:07')], { title: 'Use Me', durationSec: 187 })).toBe(0);
    expect(pickSongRow([row('Night Drive 2:10'), row('Night Drive 3:07')], { title: 'Night Drive', durationSec: 187 })).toBe(1);
  });
});

// The Create Hook page as the adapter sees it (#10860): the player clock ("0:00 / 0:26") beside the
// window pill, a window that opens at Suno's own suggestion, and a waveform where 22.2 px of drag
// moves the window one second (dragging right moves it earlier). `stuckAt` stops the window there.
const fmt = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const fmtMs = (sec) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(3).padStart(6, '0')}`;
function hookPage({ windowAt = 158, pxPerSec = 22.2, stuckAt = null, restored = false, delayedSongResults = false, failedSearch = false, searchStatus = 200, searchStatuses = [searchStatus], pageRetries = false, otherCall = null, songIdInRows = false, readoutBottom = 390, hoverTimes = false, hoverDelayMs = 0, cutSec = 26, nextDisabled = false, appliedAfterPoll = 1, ambiguousReadout = false, noWindowReadout = false, waveformKind = 'identified', ambiguousWaveform = false, lyricsMode = 'normal' } = {}) {
  const state = { windowAt, clicked: [], drags: 0, lyrics: true, lyricsPolls: 0, lyricsReadTimeouts: [], songRows: [{ text: 'Night Drive 3:42', html: '' }], songPolls: 0, typed: 0, searches: 0, searchDue: false, appliedAt: null, paintedHoverX: null, pendingHover: null };
  // A label is 26 px tall, like Suno's window pill.
  const rect = (bottom) => ({ left: 100, right: 200, top: bottom - 26, bottom });
  const leaf = (text, bottom, parentText = text) => ({ children: [], textContent: text,
    getClientRects: () => [rect(bottom)], getBoundingClientRect: () => rect(bottom),
    parentElement: { textContent: parentText, querySelector: () => null } });
  const waveform = { getClientRects: () => [{}], getBoundingClientRect: () => ({ left: 100, right: 700, top: 400, width: 600, height: 80 }),
    getAttribute: (name) => name === 'aria-label' ? 'Audio window' : null, contains: () => false, setAttribute: () => {}, removeAttribute: () => {} };

  const dom = {
    'body *': () => {
      if (state.pendingHover && Date.now() >= state.pendingHover.readyAt) {
        state.paintedHoverX = state.pendingHover.x;
        state.pendingHover = null;
      }
      return [
        leaf('0:00', 399, '0:00 / 0:26'),
        ...(noWindowReadout ? [] : [leaf(fmt(state.windowAt), readoutBottom)]),
        leaf('3:42', ambiguousReadout ? 390 : 250), leaf('3:42', 500),
        // The 2026-11 editor shows the song time under the pointer; the window box is centred on the pill (x = 150).
        ...(hoverTimes && state.paintedHoverX != null ? [leaf(fmtMs(state.windowAt + cutSec / 2 + (state.paintedHoverX - 150) / pxPerSec), 470)] : []),
      ];
    },
    video: () => (hoverTimes ? [{ duration: cutSec }] : []),
    '[data-testid*="waveform" i]': () => waveformKind === 'identified' ? [waveform] : [],
    '[class*=waveform]': () => waveformKind === 'legacy' ? [waveform] : [],
    '[role="slider"]': () => waveformKind === 'slider' ? [waveform] : [],
    canvas: () => waveformKind === 'canvas' ? (ambiguousWaveform ? [waveform, { ...waveform }] : [waveform]) : [],
    '[role=dialog] button': () => state.songRows.map(({ text, html }) => ({ innerText: 'Use', innerHTML: html, parentElement: { innerText: `${text}\nUse`, innerHTML: html, querySelectorAll: () => [1] } })),
    'button,[role=button]': () => [{ offsetParent: {}, innerText: 'Next', disabled: nextDisabled, click: () => state.clicked.push('Next') }],
    'span,div,label': () => [{ children: [], textContent: 'Show Lyrics', parentElement: { querySelector: () => ({ getAttribute: () => 'true', click: () => state.clicked.push('Show Lyrics') }) } }],
  };
  const visibleSongButton = restored ? 'Replace Song' : 'Select Song';
  const pageEvents = new Map();
  const emitPageEvent = (name, value) => (pageEvents.get(name) || []).forEach((handler) => handler(value));
  const locator = (sel, hasText, index = 0) => ({
    first: () => locator(sel, hasText, 0),
    locator: (next) => locator(next),
    nth: (nextIndex) => locator(sel, hasText, nextIndex),
    filter: (o) => locator(sel, o.hasText, index),
    count: async () => sel.includes('aria-busy') || sel.includes('progressbar') ? 0 : 1,
    waitFor: async () => {},
    // Typing in the song search is what makes the page search.
    fill: async (value) => { if (sel.includes('Search by song name') && value) { state.typed += 1; state.searchDue = true; } },
    inputValue: async () => 'Night Drive',
    setInputFiles: async () => {},
    evaluateAll: async () => [],
    boundingBox: async () => ({ x: 100, y: 400, width: 600, height: 80 }),
    click: async () => {
      if (sel === 'text=Select Song' && restored) throw new Error('element is not visible');
      if (sel === 'button:visible' && !hasText.test(visibleSongButton)) throw new Error('no visible song button');
      state.clicked.push(sel === 'button:visible' ? visibleSongButton : `${sel}[${index}]`);
    },
  });
  let downX = null;
  const page = {
    state,
    goto: async () => {},
    url: () => 'https://suno.com/hooks/create',
    on: (name, handler) => pageEvents.set(name, [...(pageEvents.get(name) || []), handler]),
    off: (name, handler) => pageEvents.set(name, (pageEvents.get(name) || []).filter((candidate) => candidate !== handler)),
    locator: (sel) => locator(sel),
    viewportSize: () => ({ width: 1280, height: 800 }),
    getByRole: () => ({ or: () => ({
      count: async () => 1,
      evaluate: async (fn, _arg, opts) => {
        state.lyricsReadTimeouts.push(opts?.timeout);
        if (lyricsMode !== 'normal' && state.clicked.includes('Show Lyrics')) {
          state.lyricsPolls += 1;
          if (!opts?.timeout || opts.timeout <= 0) throw new Error('unbounded evaluate timeout');
          if (lyricsMode === 'disappeared') {
            timerState.now += opts.timeout;
            throw Object.assign(new Error(`locator.evaluate: Timeout ${opts.timeout}ms exceeded`), { name: 'TimeoutError' });
          }
          if (lyricsMode === 'ambiguous') {
            throw new Error('locator.evaluate: Error: strict mode violation: resolved to 2 elements');
          }
          if (lyricsMode === 'replaced' && state.lyricsPolls === 1) {
            // Transiently detached/replaced control still reports pre-click state on first read.
            timerState.now += 120;
            return fn({ getAttribute: () => String(!state.lyrics) });
          }
        }
        return fn({ getAttribute: () => String(state.lyrics) });
      },
      click: async () => { state.lyrics = !state.lyrics; state.clicked.push('Show Lyrics'); },
    }) }),
    waitForFunction: async (fn, arg) => {
      globalThis.getComputedStyle = () => ({ visibility: 'visible' });
      globalThis.location = { href: 'https://suno.com/hooks/create' };
      globalThis.document = { querySelector: () => ({}), querySelectorAll: (sel) => sel === 'video' ? [{ readyState: 2, videoWidth: 100, currentSrc: "blob:uploaded" }] : dom[sel]?.() ?? [] };
      const value = fn(arg);
      if (!value) throw new Error('state did not change');
      return { jsonValue: async () => value };
    },
    evaluate: async (fn, arg) => {
      if (state.typed > 0 && fn.toString().includes('[role=dialog] button')) {
        state.songPolls += 1;
        if (delayedSongResults) {
          if (state.songPolls === 1) {
            state.songRowsRequest = { resourceType: () => 'fetch', url: () => '/api/search?q=Night%20Drive', postData: () => null };
            emitPageEvent('request', state.songRowsRequest);
            state.songRows = [{ text: 'Other Song 3:07', html: '' }];
          }
          if (state.songPolls === 2) {
            emitPageEvent('response', { request: () => state.songRowsRequest, ok: () => true, status: () => 200, json: async () => ({ clips: [{ id: ID }] }) });
            emitPageEvent('requestfinished', state.songRowsRequest);
            state.songRows = [{ text: 'Night Drive 3:42', html: '' }, { text: 'Night Drive 3:07', html: '' }];
          }
        } else {
          if (state.searchDue) {
            state.searchDue = false;
            const status = searchStatuses[Math.min(state.searches, searchStatuses.length - 1)];
            state.searches += 1;
            const request = { resourceType: () => 'fetch', url: () => '/api/search?q=Night%20Drive', postData: () => null };
            emitPageEvent('request', request);
            if (failedSearch) emitPageEvent('requestfailed', request);
            else {
              emitPageEvent('response', { request: () => request, ok: () => status === 200, status: () => status, headers: () => (status === 429 ? { 'retry-after': '1' } : {}), json: async () => ({ clips: [{ id: ID }] }) });
              emitPageEvent('requestfinished', request);
              if (status === 200) state.appliedAt = state.songPolls + appliedAfterPoll - 1;
              // A page that retries a refused search does it without the box being typed in again.
              else if (pageRetries) state.searchDue = true;
            }
            // Another call that carries the title (not the search) and is refused.
            if (otherCall && state.searches === 1) {
              const other = { resourceType: () => 'fetch', url: () => '/telemetry', postData: () => '{"query":"Night Drive"}' };
              emitPageEvent('request', other);
              emitPageEvent('response', { request: () => other, ok: () => false, status: () => otherCall, headers: () => ({}), json: async () => ({}) });
              emitPageEvent('requestfinished', other);
            }
          }
          if (state.songPolls === state.appliedAt) state.songRows = [{ text: 'Night Drive 3:42', html: songIdInRows ? `<a href="/song/${ID}">` : '<span>Search result</span>' }];
        }
      }
      globalThis.document = { querySelectorAll: (sel) => dom[sel]?.() ?? [] };
      return fn(arg);
    },
    mouse: {
      move: async (x) => {
        page.lastX = x;
        if (hoverDelayMs > 0) state.pendingHover = { x, readyAt: Date.now() + hoverDelayMs };
        else state.paintedHoverX = x;
      },
      down: async () => { downX = page.lastX ?? 400; },
      up: async () => {
        state.drags += 1;
        const moved = ((page.lastX ?? downX) - downX) / pxPerSec;
        let next = Math.max(0, state.windowAt - moved);
        if (stuckAt != null && next < stuckAt) next = stuckAt;
        state.windowAt = next;
        downX = null;
      },
    },
  };
  return page;
}

const hookPayload = (over = {}) => ({ video: { path: '/tmp/cut.mp4' }, songId: ID, title: 'Night Drive', durationSec: 222, startSec: 20, caption: 'Hook caption', showLyrics: false, cutLayout: 'native', ...over });

describe('Suno Hook fill (#10860)', () => {
  beforeEach(() => {
    timerState.now = 1_000_000;
    timerState.delays = [];
    vi.spyOn(Date, 'now').mockImplementation(() => timerState.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.getComputedStyle;
  });

  it('moves a window Suno opened at 2:38 to 0:20, reading the pill rather than the player clock', async () => {
    const page = hookPage({ windowAt: 158 });
    const summary = await sunoHookAdapter.prepare(page, hookPayload());
    expect(Math.abs(summary.windowStart - 20)).toBeLessThanOrEqual(1);
    expect(Math.abs(page.state.windowAt - 20)).toBeLessThanOrEqual(1);
    expect(page.state.drags).toBeGreaterThan(1); // the waveform is narrower than 138 s of drag
    expect(page.state.clicked).not.toContain('Post');
    expect(summary).not.toHaveProperty('cut');
  });

  it.each(['slider', 'canvas', 'legacy'])('finds the window through the %s compatibility path', async (waveformKind) => {
    const page = hookPage({ windowAt: 20, waveformKind });
    expect(await sunoHookAdapter.prepare(page, hookPayload())).toMatchObject({ windowStart: 20 });
  });

  it("reads a window pill that straddles the waveform's top edge, as Suno draws it", async () => {
    // The waveform's top is at 400; the pill's bottom sits two pixels below it.
    const page = hookPage({ windowAt: 80, readoutBottom: 402 });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ startSec: 35 }));
    expect(Math.abs(summary.windowStart - 35)).toBeLessThanOrEqual(1);
    expect(page.state.drags).toBeGreaterThan(0);
  });

  it('sets the window from the hover time to a tenth of a second where the page shows one', async () => {
    const page = hookPage({ windowAt: 80.78, hoverTimes: true });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ startSec: 35.41 }));
    expect(Math.abs(summary.windowStart - 35.41)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(page.state.windowAt - 35.41)).toBeLessThanOrEqual(0.1);

    // A window that will not go where the cut starts is refused at that precision too.
    const stuck = hookPage({ windowAt: 80.78, hoverTimes: true, stuckAt: 60 });
    await expect(sunoHookAdapter.prepare(stuck, hookPayload({ startSec: 35.41 })))
      .rejects.toThrow('Suno Hook: set the audio window (the window starts at 1:00.00, wanted 0:35.41)');
    expect(stuck.state.clicked).not.toContain('Next');
  });

  it('waits for an async hover tooltip repaint instead of reading the previous hover position', async () => {
    const page = hookPage({ windowAt: 80.78, hoverTimes: true, hoverDelayMs: 120 });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ startSec: 35.41 }));
    expect(Math.abs(summary.windowStart - 35.41)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(page.state.windowAt - 35.41)).toBeLessThanOrEqual(0.1);
  });

  it('waits for Next instead of clicking it while Suno is still processing the upload', async () => {
    const page = hookPage({ windowAt: 20, nextDisabled: true });
    await expect(sunoHookAdapter.prepare(page, hookPayload())).rejects.toThrow(/open the Post Hook dialog/);
    expect(page.state.clicked).not.toContain('Next');
  });

  it('refuses a missing window readout even when another timestamp matches the requested start', async () => {
    const page = hookPage({ noWindowReadout: true });
    await expect(sunoHookAdapter.prepare(page, hookPayload({ startSec: 222 }))).rejects.toThrow('no window label to read');
    expect(page.state.drags).toBe(0);
    expect(page.state.clicked).not.toContain('Next');
  });

  it('refuses ambiguous readouts and canvas strips before opening the Post dialog', async () => {
    const readout = hookPage({ ambiguousReadout: true });
    await expect(sunoHookAdapter.prepare(readout, hookPayload())).rejects.toThrow('no window label to read');
    expect(readout.state.clicked).not.toContain('Next');
    const waveform = hookPage({ waveformKind: 'canvas', ambiguousWaveform: true });
    await expect(sunoHookAdapter.prepare(waveform, hookPayload())).rejects.toThrow('state did not change');
    expect(waveform.state.drags).toBe(0);
  });

  it('recalibrates when the page drags at another rate, and moves a window that opened early later', async () => {
    const page = hookPage({ windowAt: 5, pxPerSec: 40 });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ startSec: 95 }));
    expect(Math.abs(summary.windowStart - 95)).toBeLessThanOrEqual(1);
  });

  it('fails clearly when it cannot get the window within a second', async () => {
    const page = hookPage({ windowAt: 158, stuckAt: 60 });
    await expect(sunoHookAdapter.prepare(page, hookPayload())).rejects.toThrow('Suno Hook: set the audio window (the window reads 1:00, wanted 0:20)');
  });

  it('picks the song through the visible Replace Song button of a restored draft, and says a fitted cut is fitted', async () => {
    const page = hookPage({ windowAt: 158, restored: true });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ cutLayout: 'fit' }));
    expect(page.state.clicked).toContain('Replace Song');
    expect(summary).toMatchObject({ caption: 'Hook caption', showLyrics: false, cut: expect.stringMatching(/Fitted/) });
  });

  it('waits for changing search rows to settle before clicking the exact matching song', async () => {
    const page = hookPage({ delayedSongResults: true });
    await sunoHookAdapter.prepare(page, hookPayload({ songId: ID, durationSec: 187 }));
    expect(page.state.clicked).toContain('[role=dialog] button[1]');
    expect(page.state.clicked).not.toContain('[role=dialog] button[0]');
  });

  it.each([{ failedSearch: true }, { searchStatus: 503 }])('refuses stale matching rows after an unsuccessful search (%j)', async options => {
    const page = hookPage(options);
    await expect(sunoHookAdapter.prepare(page, hookPayload())).rejects.toThrow(/Suno search.*fail/i);
    expect(page.state.clicked).not.toContain('[role=dialog] button[0]');
    expect(page.state.clicked).not.toContain('Next');
  });

  it.each([
    { pageRetries: true, typed: 1 },
    { pageRetries: false, typed: 2 },
  ])('gets past a search Suno limited (HTTP 429), whether the page retries it ($pageRetries) or the title has to be typed again', async ({ pageRetries, typed }) => {
    const page = hookPage({ searchStatuses: [429, 200], pageRetries });
    await sunoHookAdapter.prepare(page, hookPayload());
    expect(page.state.typed).toBe(typed);
    expect(page.state.clicked).toContain('[role=dialog] button[0]');
  });

  it('stops after three limited searches and says to wait, naming the call Suno refused', async () => {
    const page = hookPage({ searchStatus: 429 });
    await expect(sunoHookAdapter.prepare(page, hookPayload())).rejects.toThrow(
      'Suno Hook: select the song (Suno search failed (HTTP 429 from suno.com/api/search) on each of 3 tries. Suno is limiting requests: wait a minute, then Fill again)');
    expect(page.state.typed).toBe(3);
    expect(timerState.delays.filter((ms) => ms >= 2000)).toEqual([2000, 2000]);
    expect(page.state.clicked).not.toContain('[role=dialog] button[0]');
  });

  it('lets a refused call that is not the search block the pick only while the song is not identified outright', async () => {
    const identified = hookPage({ otherCall: 429, songIdInRows: true });
    await sunoHookAdapter.prepare(identified, hookPayload());
    expect(identified.state.typed).toBe(1);
    expect(identified.state.clicked).toContain('[role=dialog] button[0]');

    const unidentified = hookPage({ otherCall: 429 });
    await expect(sunoHookAdapter.prepare(unidentified, hookPayload())).rejects.toThrow(/HTTP 429 from suno\.com\/telemetry/);
    expect(unidentified.state.clicked).not.toContain('[role=dialog] button[0]');
  });

  it('waits for successful search results to be applied before selecting a matching old row', async () => {
    const page = hookPage({ appliedAfterPoll: 6 });
    await sunoHookAdapter.prepare(page, hookPayload());
    expect(page.state.songPolls).toBeGreaterThanOrEqual(6);
    expect(page.state.clicked).toContain('[role=dialog] button[0]');
  });

  it('recovers when the Show Lyrics control is transiently replaced and bounds every read timeout', async () => {
    const page = hookPage({ windowAt: 20, lyricsMode: 'replaced' });
    const summary = await sunoHookAdapter.prepare(page, hookPayload({ showLyrics: false }));
    expect(summary.showLyrics).toBe(false);
    expect(page.state.lyricsReadTimeouts).toEqual([60_000, 60_000, 59_630]);
    expect(page.state.clicked).toContain('Show Lyrics');
    expect(page.state.clicked).not.toContain('Post');
  });

  it('fails at the step timeout without posting when the Show Lyrics control disappears', async () => {
    const page = hookPage({ windowAt: 20, lyricsMode: 'disappeared' });
    const startedAt = timerState.now;
    await expect(sunoHookAdapter.prepare(page, hookPayload({ showLyrics: false })))
      .rejects.toMatchObject({ status: 409, code: 'PUBLISH_STEP_TIMEOUT' });
    expect(timerState.now - startedAt).toBeLessThanOrEqual(60_000 + 5_000);
    expect(page.state.lyricsReadTimeouts).toEqual([60_000, 60_000]);
    expect(page.state.clicked).toContain('Show Lyrics');
    expect(page.state.clicked).not.toContain('Post');
  });

  it('fails closed without posting when the Show Lyrics control becomes ambiguous during polling', async () => {
    const page = hookPage({ windowAt: 20, lyricsMode: 'ambiguous' });
    await expect(sunoHookAdapter.prepare(page, hookPayload({ showLyrics: false })))
      .rejects.toThrow(/strict mode violation/);
    expect(page.state.clicked).not.toContain('Post');
  });
});
