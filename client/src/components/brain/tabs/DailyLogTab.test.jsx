import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetVisibilityEventForTests } from '../../../hooks/useVisibilityEvent';
import { awaitPageLoaded } from '../../../test/pageLoadBarrier';

// ── Mock toast ────────────────────────────────────────────────────────────────
const mockToast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: mockToast }));

// ── Mock voice client — capture handlers so tests can fire server events ──────
const voice = vi.hoisted(() => ({
  handlers: {},
  onVoiceEvent: vi.fn(),
  sendText: vi.fn(),
  setDictation: vi.fn(),
}));
voice.onVoiceEvent.mockImplementation((event, fn) => {
  voice.handlers[event] = fn;
  return () => { delete voice.handlers[event]; };
});
vi.mock('../../../services/voiceClient', () => ({
  onVoiceEvent: voice.onVoiceEvent,
  sendText: voice.sendText,
  setDictation: voice.setDictation,
}));

// ── Mock API ──────────────────────────────────────────────────────────────────
const api = vi.hoisted(() => ({
  getDailyLog: vi.fn(),
  listDailyLogs: vi.fn(),
  getDailyLogSettings: vi.fn(),
  updateDailyLogSettings: vi.fn(),
  getActivityDigestSettings: vi.fn(),
  updateActivityDigestSettings: vi.fn(),
  getProviders: vi.fn(),
  updateDailyLog: vi.fn(),
  appendDailyLog: vi.fn(),
  deleteDailyLog: vi.fn(),
  syncDailyLogsToObsidian: vi.fn(),
  draftActivityDigest: vi.fn(),
}));
vi.mock('../../../services/apiBrain.js', () => ({
  getDailyLog: api.getDailyLog,
  listDailyLogs: api.listDailyLogs,
  getDailyLogSettings: api.getDailyLogSettings,
  updateDailyLogSettings: api.updateDailyLogSettings,
  getActivityDigestSettings: api.getActivityDigestSettings,
  updateActivityDigestSettings: api.updateActivityDigestSettings,
  updateDailyLog: api.updateDailyLog,
  appendDailyLog: api.appendDailyLog,
  deleteDailyLog: api.deleteDailyLog,
  syncDailyLogsToObsidian: api.syncDailyLogsToObsidian,
  draftActivityDigest: api.draftActivityDigest,
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiNotes', () => ({ getNotesVaults: vi.fn(async () => []) }));

const DailyLogTab = (await import('./DailyLogTab')).default;
const { getNotesVaults } = await import('../../../services/apiNotes');

const TODAY = '2026-07-17';
const YESTERDAY = '2026-07-16';
// Mirrors AUTOSAVE_MAX_WAIT_MS in the component.
const AUTOSAVE_MAX_WAIT_MS = 10000;

// Mirrors the server: setJournalContent stores `content` verbatim and echoes
// the persisted entry back.
const entryFor = (date, content) => ({
  date,
  content,
  segments: content ? [{ text: content, at: `${date}T12:00:00Z`, source: 'edit' }] : [],
  segmentCount: content ? 1 : 0,
  updatedAt: `${date}T12:00:00Z`,
  obsidianPath: null,
});

let store;

/*
 * Mount, settle, and only then hand the test a running fake clock.
 *
 * The tick-counting form this replaced — `advanceTimersByTimeAsync(0)` inside
 * one `act` flush — settles a FIXED number of microtask turns, not "the mount
 * fetches finished". A mount chain needing one more turn on a loaded machine is
 * measured mid-flight (#7592, the #7448 wrong-barrier shape), and every test in
 * this file inherited that from the shared helper.
 *
 * `awaitPageLoaded` is two-sided on purpose: the spinner must be on screen when
 * the wait starts, so a renamed label fails loudly instead of degrading to a
 * no-op that lets the whole file run against the loading state. 'Loading' is
 * the `text` this tab hands its `BrailleSpinner`, which is also the spinner's
 * accessible name; it is replaced by the editor once `getDailyLog` resolves.
 *
 * Fake timers are armed AFTER that, not in `beforeEach`, because the barrier
 * cannot run under them: @testing-library/dom@10's `jestFakeTimersAreEnabled`
 * only recognizes JEST's, so with vitest's installed it takes its REAL-timer
 * path and then waits on a `setTimeout`/`setInterval` the frozen fake clock
 * owns — `waitFor` never polls again and the test burns its whole timeout.
 * Only `Date` is faked up front, because the open day derives from the system
 * clock; every autosave debounce is armed by a keystroke, which is always
 * after this point, so no timer under test is left on the real clock.
 */
const renderTab = async (initialEntries = ['/']) => {
  // Router context is required: the open day derives from the ?date= param.
  const result = render(<MemoryRouter initialEntries={initialEntries}><DailyLogTab /></MemoryRouter>);
  await awaitPageLoaded('Loading');
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${TODAY}T12:00:00`));
  return result;
};

// The placeholder differs per day and the textarea unmounts behind the loading
// spinner, so select the element itself — there is exactly one.
const editor = () => document.querySelector('textarea');

beforeEach(() => {
  vi.clearAllMocks();
  // Date only until the mount has settled — see renderTab.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00`));
  store = { [TODAY]: entryFor(TODAY, 'existing'), [YESTERDAY]: entryFor(YESTERDAY, 'old day') };

  api.getDailyLog.mockImplementation(async (d) => {
    const date = d === 'today' ? TODAY : d;
    return { date, entry: store[date] || null };
  });
  api.updateDailyLog.mockImplementation(async (date, content) => ({
    date,
    entry: { ...entryFor(date, content), updatedAt: `${date}T12:30:00Z` },
  }));
  api.listDailyLogs.mockResolvedValue({ records: [] });
  api.getDailyLogSettings.mockResolvedValue({});
  api.getActivityDigestSettings.mockResolvedValue({});
  api.getProviders.mockResolvedValue({ providers: [] });
});

afterEach(() => {
  vi.useRealTimers();
  // The visibility hook is singleton-backed, and the visibilityState spy is a
  // real getter override — both leak into later tests if not undone.
  __resetVisibilityEventForTests();
  vi.restoreAllMocks();
});

it('keeps mobile history out of the accessibility tree until opened', async () => {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query !== '(min-width: 48rem)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  await renderTab();
  const showHistory = screen.getByRole('button', { name: 'Show history' });
  const drawer = screen.getByTitle('Daily log settings').closest('[inert]');
  expect(drawer).toHaveAttribute('aria-hidden', 'true');
  expect(screen.queryByRole('button', { name: 'Daily log settings' })).toBeNull();

  fireEvent.click(showHistory);
  expect(drawer).not.toHaveAttribute('inert');
  expect(screen.getByRole('button', { name: 'Daily log settings' })).toBeVisible();
  const closeHistory = screen.getByTitle('Close history');
  expect(closeHistory).toHaveFocus();

  fireEvent.click(closeHistory);
  expect(drawer).toHaveAttribute('inert');
  expect(showHistory).toHaveFocus();
});

it('traps focus in the mobile history dialog, inerts the editor and closes on Escape', async () => {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query !== '(min-width: 48rem)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  await renderTab();
  const showHistory = screen.getByRole('button', { name: 'Show history' });
  fireEvent.click(showHistory);

  const dialog = screen.getByRole('dialog', { name: 'Daily log history' });
  expect(dialog).toHaveAttribute('aria-modal', 'true');
  expect(editor().closest('[inert]')).not.toBeNull();
  const settings = screen.getByRole('button', { name: 'Daily log settings' });
  expect(settings).toHaveAttribute('aria-expanded', 'false');
  expect(settings).toHaveAttribute('type', 'button');

  const closeHistory = screen.getByTitle('Close history');
  expect(closeHistory).toHaveFocus();
  fireEvent.keyDown(closeHistory, { key: 'Tab' });
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(closeHistory);
  fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey: true });
  expect(dialog.contains(document.activeElement)).toBe(true);

  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Daily log history' })).toBeNull();
  expect(editor().closest('[inert]')).toBeNull();
  expect(showHistory).toHaveFocus();
});

const backgroundTab = async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
};

// Unsaved typed edits, then a dictated segment lands server-side. Delivered
// in its own act() so React commits state before any timer advances — as the
// real socket event does. The segment is merged into the textarea (no park).
const typeThenReceiveVoiceSegment = async (typed, spoken = 'spoken words') => {
  fireEvent.change(editor(), { target: { value: typed } });
  await act(async () => {
    voice.handlers['voice:dailyLog:appended']({
      date: TODAY,
      text: spoken,
      segment: { text: spoken, at: `${TODAY}T12:01:00Z`, source: 'voice' },
      segmentCount: 2,
      updatedAt: `${TODAY}T12:01:00Z`,
    });
  });
};

describe('DailyLogTab deep linking', () => {
  it('opens the day named by a ?date= param instead of today', async () => {
    await renderTab([`/?date=${YESTERDAY}`]);
    expect(api.getDailyLog).toHaveBeenCalledWith(YESTERDAY, { silent: true });
    expect(editor().value).toBe('old day');
  });

  it('opens a typed day when its date is complete', async () => {
    await renderTab();
    const field = screen.getByLabelText('Log date');
    fireEvent.change(field, { target: { value: '0002-07-16' } });
    expect(field).toHaveValue('0002-07-16');
    expect(api.getDailyLog).not.toHaveBeenCalledWith('0002-07-16', expect.anything());
    expect(editor().value).toBe('existing');
    await act(async () => { fireEvent.change(field, { target: { value: YESTERDAY } }); });
    expect(editor().value).toBe('old day');
  });

  it('ignores a malformed ?date= param and falls back to today', async () => {
    await renderTab(['/?date=not-a-date']);
    expect(editor().value).toBe('existing');
  });
});

describe('DailyLogTab vault picker', () => {
  it('shows a retryable error instead of an empty vault list when the vault read fails', async () => {
    getNotesVaults.mockRejectedValueOnce(new Error('vault service down'));
    getNotesVaults.mockResolvedValueOnce([{ id: 'vault-1', name: 'Example Vault' }]);
    api.getDailyLogSettings.mockResolvedValue({ obsidianVaultId: 'vault-1' });
    await renderTab();

    // Fake timers are armed (see renderTab), so flush microtasks explicitly.
    const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('button', { name: 'Daily log settings' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load Obsidian vaults');
    expect(screen.queryByLabelText('Obsidian vault (mirror logs)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getByLabelText('Obsidian vault (mirror logs)')).toHaveValue('vault-1');
  });
});

describe('DailyLogTab autosave', () => {
  it('saves after the user stops typing', async () => {
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'a new thought' } });

    // Still within the debounce window — nothing sent yet.
    await act(async () => { await vi.advanceTimersByTimeAsync(1400); });
    expect(api.updateDailyLog).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);
    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'a new thought', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });
  });

  it('coalesces a burst of keystrokes into one save', async () => {
    await renderTab();
    for (const value of ['a', 'ab', 'abc', 'abcd']) {
      fireEvent.change(editor(), { target: { value } });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    }
    expect(api.updateDailyLog).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);
    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'abcd', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });
  });

  it('still saves during an uninterrupted typing run (max-wait ceiling)', async () => {
    await renderTab();
    // Keep typing forever at a cadence below the debounce — a pure debounce
    // would never fire.
    for (let i = 0; i < 20; i += 1) {
      fireEvent.change(editor(), { target: { value: `word ${i}` } });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    }
    expect(api.updateDailyLog).toHaveBeenCalled();
  });

  it('saves immediately on blur without waiting for the debounce', async () => {
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'typed then left' } });
    fireEvent.blur(editor());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);
    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'typed then left', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });
  });

  it('saves when the tab is backgrounded', async () => {
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'backgrounded' } });
    await backgroundTab();

    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'backgrounded', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });
  });

  it('flushes on unmount so an edit inside the debounce window is not lost', async () => {
    const { unmount } = await renderTab();
    fireEvent.change(editor(), { target: { value: 'typed then navigated away' } });

    // Well inside the debounce window — the timer's own cleanup would drop it.
    await act(async () => { unmount(); await vi.advanceTimersByTimeAsync(0); });

    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'typed then navigated away', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });
  });

  it('does not save when nothing changed', async () => {
    await renderTab();
    fireEvent.blur(editor());
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.updateDailyLog).not.toHaveBeenCalled();
  });

  it('autosaves silently — no success toast per tick', async () => {
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'quiet' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    expect(api.updateDailyLog).toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('toasts once per failure run rather than on every retry', async () => {
    api.updateDailyLog.mockRejectedValue(new Error('offline'));
    await renderTab();

    for (const value of ['x', 'xy', 'xyz']) {
      fireEvent.change(editor(), { target: { value } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    }

    expect(api.updateDailyLog.mock.calls.length).toBeGreaterThan(1);
    expect(mockToast.error).toHaveBeenCalledTimes(1);
  });

  it('keeps debouncing after a failure instead of PUTting per keystroke', async () => {
    api.updateDailyLog.mockRejectedValue(new Error('offline'));
    await renderTab();

    // Cross the max-wait ceiling with a failing server: if the ceiling anchor
    // only reset on success, `waited` would stay past it forever and every
    // later keystroke would fire an immediate PUT at the dead server.
    fireEvent.change(editor(), { target: { value: 'first' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTOSAVE_MAX_WAIT_MS + 2000); });
    api.updateDailyLog.mockClear();

    // Now type a burst — a healthy debounce coalesces it into nothing yet.
    for (const value of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      fireEvent.change(editor(), { target: { value } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    }
    expect(api.updateDailyLog).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);
  });

  it('does not re-attempt a failed body until the content changes', async () => {
    api.updateDailyLog.mockRejectedValue(new Error('offline'));
    await renderTab();

    fireEvent.change(editor(), { target: { value: 'stuck' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);

    // Same body, server still down: the failure must not loop a silent PUT
    // per debounce tick (`saving` flipping false re-runs the effect).
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(1);

    // A keystroke changes the body and re-arms the autosave.
    fireEvent.change(editor(), { target: { value: 'stuck plus more' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(2);

    // Once a save succeeds, the gate clears and normal autosave resumes.
    api.updateDailyLog.mockImplementation(async (date, content) => ({ date, entry: entryFor(date, content) }));
    fireEvent.change(editor(), { target: { value: 'recovered' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(3);
    fireEvent.change(editor(), { target: { value: 'recovered again' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledTimes(4);
  });

  it('keeps keystrokes typed while a save is in flight', async () => {
    let release;
    api.updateDailyLog.mockImplementation((date, content) => new Promise((resolve) => {
      release = () => resolve({
        date,
        entry: { ...entryFor(date, content), updatedAt: `${date}T12:30:00Z` },
      });
    }));
    await renderTab();

    fireEvent.change(editor(), { target: { value: 'first' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledWith(TODAY, 'first', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:00:00Z`,
    });

    // Type while the PUT is still open, then let it resolve.
    fireEvent.change(editor(), { target: { value: 'first second' } });
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });

    // The server echoed 'first'; the textarea must not revert to it.
    expect(editor().value).toBe('first second');

    // ...and the newer text still reaches the server on the next tick.
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenLastCalledWith(TODAY, 'first second', {
      silent: true,
      ifMatchUpdatedAt: `${TODAY}T12:30:00Z`,
    });
  });

  it('never writes one day\'s text into another after a date change', async () => {
    // Hold the YESTERDAY load open so `date` has flipped while `content` still
    // holds TODAY's text — the window the loadedDate guard protects.
    let releaseLoad;
    api.getDailyLog.mockImplementation((d) => {
      if (d === YESTERDAY) return new Promise((resolve) => { releaseLoad = () => resolve({ date: d, entry: store[d] }); });
      const date = d === 'today' ? TODAY : d;
      return Promise.resolve({ date, entry: store[date] || null });
    });
    await renderTab();

    fireEvent.change(editor(), { target: { value: "today's private text" } });
    fireEvent.click(screen.getByTitle('Previous day'));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

    // Autosave must stand down entirely while the target day is unresolved.
    expect(api.updateDailyLog).not.toHaveBeenCalled();

    await act(async () => { releaseLoad(); await vi.advanceTimersByTimeAsync(2000); });
    expect(api.updateDailyLog).not.toHaveBeenCalled();
    expect(editor().value).toBe('old day');
  });

  it('merges a dictated segment into dirty text and keeps autosaving', async () => {
    await renderTab();
    await typeThenReceiveVoiceSegment('my unsaved edit', 'spoken words');

    // Textarea keeps typed text AND the new segment — no park, no toast gate.
    expect(editor().value).toBe('my unsaved edit\n\nspoken words');
    expect(screen.queryByText(/Autosave paused/i)).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(api.updateDailyLog).toHaveBeenCalledWith(
      TODAY,
      'my unsaved edit\n\nspoken words',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:00:00Z` },
    );
  });

  it('blur flush after a mid-edit voice segment still saves the merge', async () => {
    await renderTab();
    await typeThenReceiveVoiceSegment('my unsaved edit', 'spoken words');

    fireEvent.blur(editor());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.updateDailyLog).toHaveBeenCalledWith(
      TODAY,
      'my unsaved edit\n\nspoken words',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:00:00Z` },
    );
  });

  it('background flush after a mid-edit voice segment still saves the merge', async () => {
    await renderTab();
    await typeThenReceiveVoiceSegment('my unsaved edit', 'spoken words');

    await backgroundTab();
    expect(api.updateDailyLog).toHaveBeenCalledWith(
      TODAY,
      'my unsaved edit\n\nspoken words',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:00:00Z` },
    );
  });

  it('retries a STALE_JOURNAL 409 by folding in the concurrent voice segment', async () => {
    const staleEntry = {
      date: TODAY,
      content: 'existing\n\nspoken mid-flight',
      segments: [
        { text: 'existing', at: `${TODAY}T12:00:00Z`, source: 'edit' },
        { text: 'spoken mid-flight', at: `${TODAY}T12:02:00Z`, source: 'voice' },
      ],
      segmentCount: 2,
      updatedAt: `${TODAY}T12:02:00Z`,
      obsidianPath: null,
    };
    let calls = 0;
    api.updateDailyLog.mockImplementation(async (date, content, _opts) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('Daily log was modified since you last loaded it');
        err.code = 'STALE_JOURNAL';
        err.status = 409;
        err.context = { entry: staleEntry };
        throw err;
      }
      return {
        date,
        entry: { ...entryFor(date, content), updatedAt: `${date}T12:03:00Z` },
      };
    });
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'typed while speaking' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    // First attempt used the pre-append clock; retry merges the voice text
    // and re-PUTs against the server's new updatedAt.
    expect(api.updateDailyLog).toHaveBeenCalledTimes(2);
    expect(api.updateDailyLog.mock.calls[0]).toEqual([
      TODAY,
      'typed while speaking',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:00:00Z` },
    ]);
    expect(api.updateDailyLog.mock.calls[1]).toEqual([
      TODAY,
      'typed while speaking\n\nspoken mid-flight',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:02:00Z` },
    ]);
    // Textarea reflects the merged recovery (no further typing in this test).
    expect(editor().value).toBe('typed while speaking\n\nspoken mid-flight');
  });

  it('retries multiple STALE_JOURNAL 409s until a PUT lands', async () => {
    const stale1 = {
      date: TODAY,
      content: 'existing\n\nspoken-a',
      segments: [
        { text: 'existing', at: `${TODAY}T12:00:00Z`, source: 'edit' },
        { text: 'spoken-a', at: `${TODAY}T12:02:00Z`, source: 'voice' },
      ],
      segmentCount: 2,
      updatedAt: `${TODAY}T12:02:00Z`,
      obsidianPath: null,
    };
    const stale2 = {
      date: TODAY,
      content: 'existing\n\nspoken-a\n\nspoken-b',
      segments: [
        ...stale1.segments,
        { text: 'spoken-b', at: `${TODAY}T12:03:00Z`, source: 'voice' },
      ],
      segmentCount: 3,
      updatedAt: `${TODAY}T12:03:00Z`,
      obsidianPath: null,
    };
    let calls = 0;
    api.updateDailyLog.mockImplementation(async (date, content, _opts) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('Daily log was modified since you last loaded it');
        err.code = 'STALE_JOURNAL';
        err.status = 409;
        err.context = { entry: stale1 };
        throw err;
      }
      if (calls === 2) {
        const err = new Error('Daily log was modified since you last loaded it');
        err.code = 'STALE_JOURNAL';
        err.status = 409;
        err.context = { entry: stale2 };
        throw err;
      }
      return {
        date,
        entry: { ...entryFor(date, content), updatedAt: `${date}T12:04:00Z` },
      };
    });
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'typed while speaking' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    expect(api.updateDailyLog).toHaveBeenCalledTimes(3);
    expect(api.updateDailyLog.mock.calls[0]).toEqual([
      TODAY,
      'typed while speaking',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:00:00Z` },
    ]);
    expect(api.updateDailyLog.mock.calls[1]).toEqual([
      TODAY,
      'typed while speaking\n\nspoken-a',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:02:00Z` },
    ]);
    expect(api.updateDailyLog.mock.calls[2]).toEqual([
      TODAY,
      'typed while speaking\n\nspoken-a\n\nspoken-b',
      { silent: true, ifMatchUpdatedAt: `${TODAY}T12:03:00Z` },
    ]);
    expect(editor().value).toBe('typed while speaking\n\nspoken-a\n\nspoken-b');
    expect(screen.queryByText(/Couldn’t save daily log/i)).not.toBeInTheDocument();
  });

  // The server's side of the precondition: a save made against another clock than the stored one is refused.
  const serveDay = (stored) => {
    api.updateDailyLog.mockImplementation(async (date, content, { ifMatchUpdatedAt } = {}) => {
      if (ifMatchUpdatedAt && ifMatchUpdatedAt !== stored.updatedAt) {
        throw Object.assign(new Error('Changed'), { code: 'STALE_JOURNAL', context: { entry: stored } });
      }
      stored = { ...entryFor(date, content), updatedAt: `${date}T13:00:00Z` };
      return { date, entry: stored };
    });
    return () => stored.content;
  };

  it('keeps text from another machine and a new digest when the open day is saved', async () => {
    await renderTab();
    const digest = '<!-- portos:activity-digest:start -->\nTwo meetings\n<!-- portos:activity-digest:end -->';
    const saved = serveDay({ ...entryFor(TODAY, `existing\n\nTyped elsewhere\n\n${digest}`), updatedAt: `${TODAY}T12:30:00Z` });
    fireEvent.change(editor(), { target: { value: 'existing\n\nTyped here' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    expect(saved()).toBe(`existing\n\nTyped here\n\nTyped elsewhere\n\n${digest}`);
    expect(editor().value).toBe(saved());
  });

  it('keeps a day that another machine started after this one opened it empty', async () => {
    api.getDailyLog.mockResolvedValue({ date: TODAY, entry: null });
    await renderTab();
    const saved = serveDay({ ...entryFor(TODAY, 'Typed elsewhere'), updatedAt: `${TODAY}T12:30:00Z` });
    fireEvent.change(editor(), { target: { value: 'Typed here' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    expect(saved()).toBe('Typed here\n\nTyped elsewhere');
    expect(editor().value).toBe(saved());
  });

  it('does not take a dictated segment for the whole day', async () => {
    await renderTab();
    const saved = serveDay({ ...entryFor(TODAY, 'existing\n\nTyped elsewhere\n\nspoken words'), updatedAt: `${TODAY}T12:01:00Z` });
    await typeThenReceiveVoiceSegment('existing\n\nTyped here', 'spoken words');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    for (const text of ['existing', 'Typed here', 'Typed elsewhere', 'spoken words']) {
      expect(saved().split(text)).toHaveLength(2);
    }
  });

  it('shows save status in the toolbar', async () => {
    await renderTab();
    expect(screen.getByText(/· Saved/)).toBeInTheDocument();

    fireEvent.change(editor(), { target: { value: 'dirty now' } });
    expect(screen.getByText(/· Unsaved…/)).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(screen.getByText(/· Saved/)).toBeInTheDocument();
  });
});

// A slow Draft or Quick Append response must not land on whatever day the
// user has switched to by the time it resolves (#8422).
describe('DailyLogTab draft/append date guard', () => {
  it('does not apply a Draft response to a day the user switched away from', async () => {
    let releaseDraft;
    api.draftActivityDigest.mockImplementation(() => new Promise((resolve) => {
      releaseDraft = () => resolve({
        entry: entryFor(TODAY, 'drafted content'),
        drafted: true,
        usedLlm: false,
      });
    }));
    await renderTab();

    fireEvent.click(screen.getByLabelText('Draft activity digest'));
    // Switch to yesterday while the draft is still in flight.
    fireEvent.click(screen.getByTitle('Previous day'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(editor().value).toBe('old day');

    // The draft resolves after the switch — it must not overwrite yesterday's
    // textarea/entry, only reflect the write to today in the history summary
    // and tell the user where the result actually landed.
    await act(async () => { releaseDraft(); await vi.advanceTimersByTimeAsync(0); });
    expect(editor().value).toBe('old day');
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringMatching(/^Draft saved to /));
  });

  it('applies a Draft response normally when the user stays on the same day', async () => {
    api.draftActivityDigest.mockResolvedValue({
      entry: entryFor(TODAY, 'drafted content'),
      drafted: true,
      usedLlm: true,
    });
    await renderTab();

    fireEvent.click(screen.getByLabelText('Draft activity digest'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(editor().value).toBe('drafted content');
    expect(mockToast.success).toHaveBeenCalledWith('Drafted with AI narrative');
  });

  // The server refuses a provider that cannot run tool-free and sends it no Google event; the
  // draft must say why no narrative appeared instead of reporting a plain success.
  it.each([
    ['provider-not-tool-free', /cannot run tool-free/],
    ['google-only', /only Google Calendar and Gmail events/],
  ])('says why a Draft has no AI narrative: %s', async (narrativeSkipped, reason) => {
    api.draftActivityDigest.mockResolvedValue({
      entry: entryFor(TODAY, 'drafted content'),
      drafted: true,
      usedLlm: false,
      narrativeSkipped,
    });
    await renderTab();

    fireEvent.click(screen.getByLabelText('Draft activity digest'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(mockToast).toHaveBeenCalledWith(expect.stringMatching(/^Drafted from your timeline without an AI narrative/), expect.anything());
    expect(mockToast.mock.lastCall[0]).toMatch(reason);
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('does not apply a Quick Append response to a day the user switched away from', async () => {
    let releaseAppend;
    api.appendDailyLog.mockImplementation(() => new Promise((resolve) => {
      releaseAppend = () => resolve({ entry: entryFor(TODAY, 'existing\n\nappended text') });
    }));
    await renderTab();

    fireEvent.change(screen.getByLabelText('Quick append a paragraph to the daily log'), {
      target: { value: 'appended text' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Append' }));
    fireEvent.click(screen.getByTitle('Previous day'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(editor().value).toBe('old day');

    await act(async () => { releaseAppend(); await vi.advanceTimersByTimeAsync(0); });
    expect(editor().value).toBe('old day');
    expect(mockToast).toHaveBeenCalledWith(expect.stringMatching(/^Appended to /), expect.anything());
  });
});

describe('DailyLogTab delete/append/sync guards', () => {
  const confirmDelete = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More log actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete entry' }));
  };

  it('does not wipe the newly selected day when a delete resolves after a day switch', async () => {
    let releaseDelete;
    api.deleteDailyLog.mockImplementation(() => new Promise((resolve) => { releaseDelete = () => resolve({ success: true }); }));
    await renderTab();

    confirmDelete();
    fireEvent.click(within(screen.getByText(/Delete the entry for/).parentElement).getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByTitle('Previous day'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(editor().value).toBe('old day');

    await act(async () => { releaseDelete(); await vi.advanceTimersByTimeAsync(0); });
    expect(api.deleteDailyLog).toHaveBeenCalledWith(TODAY, expect.anything());
    expect(editor().value).toBe('old day');
  });

  it('refuses Quick Append while there are unsaved edits', async () => {
    await renderTab();
    fireEvent.change(editor(), { target: { value: 'unsaved typing' } });
    fireEvent.change(screen.getByLabelText('Quick append a paragraph to the daily log'), { target: { value: 'extra' } });
    fireEvent.click(screen.getByRole('button', { name: 'Append' }));
    expect(api.appendDailyLog).not.toHaveBeenCalled();
    expect(editor().value).toBe('unsaved typing');
  });

  it('sends one append for a double-clicked Append button', async () => {
    api.appendDailyLog.mockImplementation(() => new Promise(() => {}));
    await renderTab();
    fireEvent.change(screen.getByLabelText('Quick append a paragraph to the daily log'), { target: { value: 'extra' } });
    const append = screen.getByRole('button', { name: 'Append' });
    fireEvent.click(append);
    fireEvent.click(append);
    expect(api.appendDailyLog).toHaveBeenCalledTimes(1);
  });
});

// The toolbar used to be one flat `flex-wrap` row of 11 controls, which spilled
// into 4+ stacked rows on a 375px viewport and pushed the textarea below the
// fold (#3526). jsdom has no layout engine, so these assert the structure that
// produces the two-row mobile toolbar rather than measured pixel heights.
describe('DailyLogTab mobile toolbar', () => {
  const toolbar = () => screen.getByLabelText('Save').closest('div.border-b');
  const openOverflow = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More log actions' }));
    return screen.getByRole('menu', { name: 'More log actions' });
  };

  it('stacks into exactly two clusters under sm — date nav, then label + actions', async () => {
    await renderTab();
    const header = toolbar();

    // `flex-col` under sm keeps the clusters as two rows no matter how many
    // controls each holds; from sm up it collapses back to one wrapping row.
    expect(header.className).toContain('flex-col');
    expect(header.className).toContain('sm:flex-row');
    expect(header.children).toHaveLength(2);
  });

  it('demotes Draft / Read back / Delete out of the mobile row but keeps them on sm+', async () => {
    await renderTab();

    for (const label of ['Draft activity digest', 'Read back', 'Delete entry']) {
      expect(screen.getByLabelText(label).className).toContain('hidden sm:flex');
    }
    // Primary controls stay on the mobile row.
    for (const label of ['Save', 'Start dictation', 'Previous day', 'Next day']) {
      expect(screen.getByLabelText(label).className).not.toContain('hidden');
    }
    // ...and the overflow trigger is the mobile-only counterpart.
    expect(screen.getByRole('button', { name: 'More log actions' }).parentElement.className)
      .toContain('sm:hidden');
  });

  it('keeps every demoted action reachable from the overflow menu', async () => {
    await renderTab();
    const menu = openOverflow();

    for (const name of ['Draft activity digest', 'Read back', 'Delete entry']) {
      expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
    }
  });

  it('runs Read back from the overflow menu and closes it', async () => {
    await renderTab();
    const menu = openOverflow();

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Read back' }));
    expect(voice.sendText).toHaveBeenCalledWith(expect.stringContaining('existing'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('runs Draft from the overflow menu', async () => {
    api.draftActivityDigest.mockResolvedValue({ entry: entryFor(TODAY, 'drafted'), drafted: true });
    await renderTab();
    const menu = openOverflow();

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Draft activity digest' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.draftActivityDigest).toHaveBeenCalledWith(TODAY);
  });

  it('opens the inline delete confirm from the overflow menu', async () => {
    await renderTab();
    const menu = openOverflow();

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete entry' }));
    expect(screen.getByText(new RegExp(`Delete the entry for ${TODAY}`))).toBeInTheDocument();
  });

  it('closes the overflow menu on Escape', async () => {
    await renderTab();
    openOverflow();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  describe('failed sidebar reads', () => {
    it('shows Retry instead of "No entries yet" when listDailyLogs rejects, then recovers', async () => {
      api.listDailyLogs.mockRejectedValueOnce(new Error('boom'));
      await renderTab();
      expect(screen.queryByText(/No entries yet/)).toBeNull();
      api.listDailyLogs.mockResolvedValue({ records: [entryFor(YESTERDAY, 'old day')] });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(YESTERDAY)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it.each(['getProviders', 'getActivityDigestSettings'])('shows Retry and no "No AI provider" copy when %s rejects', async (name) => {
      api[name].mockRejectedValue(new Error('boom'));
      await renderTab();
      await act(async () => { fireEvent.click(screen.getByLabelText('Daily log settings')); await vi.advanceTimersByTimeAsync(0); });
      expect(screen.queryByText(/No AI provider selected/)).toBeNull();
      expect(screen.getByText(/Could not load the digest settings/)).toBeTruthy();
    });
  });
});

describe('DailyLogTab activity digest settings', () => {
  it('saves bounded catch-up days on blur and displays the last auto-draft date', async () => {
    api.getActivityDigestSettings.mockResolvedValue({ catchUpDays: 3, lastRunDate: '2026-07-15' });
    api.updateActivityDigestSettings.mockResolvedValue({ catchUpDays: 30, lastRunDate: '2026-07-15' });
    await renderTab();
    await act(async () => { fireEvent.click(screen.getByLabelText('Daily log settings')); await vi.advanceTimersByTimeAsync(0); });
    const field = screen.getByLabelText('Catch-up days (0–30)');
    expect(field).toHaveValue(3);
    expect(screen.getByText('Last auto-draft: 2026-07-15')).toBeInTheDocument();
    await act(async () => {
      fireEvent.change(field, { target: { value: '99' } });
      fireEvent.blur(field);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.updateActivityDigestSettings).toHaveBeenCalledWith({ catchUpDays: 30 });
  });
});
