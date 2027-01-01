import { useEffect } from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react';

import { toast, Toaster, COLLAPSE_AFTER_MS } from './Toast.jsx';
import { MemoryRouter } from '../../lib/router/index.js';

afterEach(() => {
  act(() => toast.dismiss());
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Toast on an insecure origin', () => {
  // Regression: `add()` minted ids with a bare `crypto.randomUUID()`, which is
  // undefined outside a secure context. PortOS is routinely reached over plain
  // HTTP via Tailscale, so EVERY toast threw `crypto.randomUUID is not a
  // function` there — including the error toasts the API client raises to
  // report a failure, which surfaced it as an unhandled rejection.
  it('renders without crypto.randomUUID (plain HTTP via Tailscale)', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    });
    expect(globalThis.crypto.randomUUID).toBeUndefined();

    render(<Toaster />);
    expect(() => act(() => { toast.error('Request failed'); })).not.toThrow();
    expect(screen.getByRole('alert')).toHaveTextContent('Request failed');
  });
});

describe('Toaster accessibility', () => {
  it('exposes the toast stack as a labelled notification region', () => {
    render(<Toaster />);
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region).toBeInTheDocument();
  });

  it('announces a default toast politely (role="status") without a redundant aria-live', () => {
    render(<Toaster />);
    act(() => { toast('Saved'); });
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Saved');
    // role="status" already implies aria-live="polite"; pairing both
    // double-announces in iOS VoiceOver, so aria-live must be absent.
    expect(status).not.toHaveAttribute('aria-live');
  });

  it('bounds toast viewport height and allows scrolling so it never overloads mobile screens', () => {
    render(<Toaster />);
    act(() => { toast('A notification with potential long content'); });
    const status = screen.getByRole('status');
    expect(status.className).toContain('max-h-[min(75vh,520px)]');
    expect(status.className).toContain('overflow-y-auto');
  });

  it('announces an error toast assertively (role="alert") without a redundant aria-live', () => {
    render(<Toaster />);
    act(() => { toast.error('Boom'); });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Boom');
    // role="alert" already implies aria-live="assertive".
    expect(alert).not.toHaveAttribute('aria-live');
  });

  it('hides the decorative status glyph from assistive tech', () => {
    render(<Toaster />);
    act(() => { toast.success('Done'); });
    const status = screen.getByRole('status');
    const glyph = status.querySelector('[aria-hidden="true"]');
    expect(glyph).toHaveTextContent('✓');
  });

  // Regression: `toast.info` was missing while ~30 callers used it, so the
  // music-video dependency repair threw `a.info is not a function` mid-flow.
  it('announces an info toast politely', () => {
    render(<Toaster />);
    act(() => { toast.info('Rendering the revised draft'); });
    expect(screen.getByRole('status')).toHaveTextContent('Rendering the revised draft');
  });
});

describe('error toast copying', () => {
  it('copies the full error without dismissing it or opening another notification', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<Toaster />);
    const message = 'Spotify sync failed.\nPlease reconnect and retry.';
    act(() => { toast.error(message); });
    const alert = screen.getByRole('alert');
    fireEvent.click(screen.getByText(/Spotify sync failed/));
    expect(alert).toBeVisible();

    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Copy error' })));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(message);
    expect(within(alert).getByRole('status')).toHaveTextContent('Copied');
    expect(screen.getAllByRole('alert')).toEqual([alert]);
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss error notification' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the text available to select when the clipboard is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    render(<Toaster />);
    act(() => { toast.error('Could not reconnect Spotify'); });
    const alert = screen.getByRole('alert');
    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Copy error' })));
    expect(within(alert).getByRole('status')).toHaveTextContent('Select the error text to copy it manually.');
    expect(screen.getAllByRole('alert')).toEqual([alert]);
  });

  it('copies only the supplied message from a render-prop error and preserves its other actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const retry = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<Toaster />);
    act(() => {
      toast.error(() => <button type="button" onClick={retry}>Try again</button>, { copyText: 'Request refused' });
      toast.success('Saved');
    });
    const alert = screen.getByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Copy error' })));
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Request refused');
    expect(screen.getAllByRole('button', { name: 'Copy error' })).toHaveLength(1);
  });
});

it('links the PortOS Browser tab that needs the user', () => {
  render(<MemoryRouter><Toaster /></MemoryRouter>);
  act(() => { toast.error('Sign in to Example', { livePath: '/browser/live/TAB1' }); });
  const alert = within(screen.getByRole('alert'));
  expect(alert.getByText('Sign in to Example')).toBeInTheDocument();
  expect(alert.getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
});

describe('loading spinner', () => {
  // Regression: the loading icon was the `⟳` glyph with `animate-spin` on it.
  // The rotation origin is the center of the span's line box, but the glyph's
  // ink sits off that point, so it wobbled instead of turning in place — very
  // visible on "PortOS is restarting...", which spins for the whole restart.
  // The spinning element must be an SVG whose arc is centered in its viewBox.
  it('spins an SVG, never a text glyph', () => {
    render(<Toaster />);
    act(() => { toast.loading('PortOS is restarting...'); });

    const status = screen.getByRole('status');
    const spinner = status.querySelector('.animate-spin');
    expect(spinner?.tagName.toLowerCase()).toBe('svg');
    // A glyph carried along by the rotation would reintroduce the wobble.
    expect(spinner).toHaveTextContent('');
  });

  it('lets a caller-supplied icon override the spinner', () => {
    render(<Toaster />);
    act(() => { toast.loading('Uploading', { icon: '⬆' }); });

    const status = screen.getByRole('status');
    expect(status.querySelector('[aria-hidden="true"]')).toHaveTextContent('⬆');
    expect(status.querySelector('.animate-spin')).toBeNull();
  });
});

/** Why a never-dismissing toast has to fold away: see COLLAPSE_AFTER_MS. */
describe('long-lived toasts stop blocking the page', () => {
  const advance = (ms) => act(() => { vi.advanceTimersByTime(ms); });

  // Every test here measures a timeout, so fake timers are mandatory — a test
  // that forgot them would silently no-op every `advance()`.
  beforeEach(() => {
    vi.useFakeTimers();
    render(<Toaster />);
  });

  it('collapses a persistent toast to a pill that no longer covers the page', () => {
    act(() => { toast('Install out of sync', { duration: Infinity, icon: '⚠️' }); });

    // Still a full-size toast for the first COLLAPSE_AFTER_MS.
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.queryByRole('button', { name: /show notification/i })).toBeNull();

    advance(COLLAPSE_AFTER_MS);

    // The body is hidden (out of hit-testing and out of the a11y tree) and only
    // a corner pill remains.
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show notification: Install out of sync' })).toBeVisible();
  });

  it('leaves transient toasts alone — they never live long enough to block anything', () => {
    act(() => { toast('Saved'); });

    // The default 4s toast is dismissed well before the collapse threshold, so
    // it must never sprout a pill on its way out.
    advance(COLLAPSE_AFTER_MS * 2);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', { name: /show notification/i })).toBeNull();
  });

  it('re-expands when the pill is clicked, and re-collapses on its own', () => {
    // Distinct text per test: identical content within DEDUP_WINDOW_MS is
    // dropped, and the fingerprint map outlives an individual test.
    act(() => { toast('New build available', { duration: Infinity }); });
    advance(COLLAPSE_AFTER_MS);

    // `detail: 1` marks this a pointer/touch activation. Say it explicitly:
    // jsdom defaults `detail` to 0, which the component reads as a KEYBOARD
    // activation and answers by taking focus — so a bare `fireEvent.click`
    // here would silently test the wrong gesture and fail.
    fireEvent.click(screen.getByRole('button', { name: /show notification/i }), { detail: 1 });
    expect(screen.getByRole('status')).toBeVisible();

    // No pinning on expand — a tap on a touch device (no mouseleave ever
    // arrives) must still fold the toast back away.
    advance(COLLAPSE_AFTER_MS);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps the toast open while focus is inside it', () => {
    act(() => {
      toast(() => <button type="button">Reconcile</button>, { duration: Infinity, label: 'Install out of sync' });
    });

    fireEvent.focus(screen.getByRole('button', { name: 'Reconcile' }));
    advance(COLLAPSE_AFTER_MS * 2);
    // Collapsing here would `display: none` the focused button and dump focus
    // on <body> mid-interaction.
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeVisible();

    fireEvent.blur(screen.getByRole('button', { name: 'Reconcile' }));
    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Install out of sync' })).toBeVisible();
  });

  it('unfolds a collapsed toast when it is updated in place', () => {
    act(() => { toast.loading('Restarting PortOS...', { id: 'restart', duration: Infinity }); });
    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: /show notification/i })).toBeVisible();

    // Same id, new content: the swap has something to say, so it must not land
    // inside a pill nobody thinks to open.
    act(() => { toast.success('PortOS restarted', { id: 'restart' }); });
    expect(screen.getByRole('status')).toHaveTextContent('PortOS restarted');
    expect(screen.queryByRole('button', { name: /show notification/i })).toBeNull();
  });

  it('moves focus into the toast when the pill is expanded from the keyboard', () => {
    act(() => {
      toast(() => <button type="button">Reconcile</button>, {
        duration: Infinity,
        label: 'Install out of sync',
      });
    });
    advance(COLLAPSE_AFTER_MS);

    // Activating the pill unmounts it. Without a handover focus lands on
    // <body> and the toast's own buttons leave the tab sequence entirely.
    // `detail: 0` is what makes this a KEYBOARD activation — the browser
    // synthesizes Enter/Space clicks with no click count.
    const pill = screen.getByRole('button', { name: /show notification/i });
    pill.focus();
    fireEvent.click(pill, { detail: 0 });

    const body = screen.getByRole('status');
    expect(document.activeElement).toBe(body);
    expect(document.activeElement).not.toBe(document.body);
    // ...and the toast stays put while it holds focus.
    advance(COLLAPSE_AFTER_MS * 2);
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeVisible();
  });

  it('does not steal focus when the pill is expanded by pointer', () => {
    act(() => { toast('Build is stale', { duration: Infinity }); });
    advance(COLLAPSE_AFTER_MS);

    // Model what a real browser does, or this test proves nothing: Chrome
    // FOCUSES a <button> on mouse-down, so `document.activeElement` is the pill
    // for an ordinary click too — a guard written against it reads "keyboard"
    // here and steals focus. jsdom's bare `fireEvent.click` neither focuses the
    // button nor sets `detail`, which is how an activeElement-based guard
    // passed this test while parking the toast open forever in Chrome (measured
    // via CDP against the live page). So focus the pill AND send `detail: 1`.
    const pill = screen.getByRole('button', { name: /show notification/i });
    pill.focus();
    fireEvent.click(pill, { detail: 1 });

    // Focus must NOT have been handed to the body: `onFocus` there takes the
    // focus hold, and nothing would ever release it.
    expect(document.activeElement).not.toBe(screen.getByRole('status'));

    // The invariant that actually matters — no expand path may leave the toast
    // parked. Whatever the activation, it folds itself away again.
    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Build is stale' })).toBeVisible();
  });

  it('keeps focus held even after the pointer sweeps over the toast and leaves', () => {
    // Hover and focus are independent holds. A single shared flag lets the
    // pointer leaving release a hold that focus still owns, and the collapse
    // then `display: none`s the very button the keyboard user is sitting on.
    act(() => {
      toast(() => <button type="button">Reconcile now</button>, {
        duration: Infinity,
        label: 'Install out of sync',
      });
    });

    const button = screen.getByRole('button', { name: 'Reconcile now' });
    const body = screen.getByRole('status');

    fireEvent.focus(button);       // keyboard user tabs in
    fireEvent.pointerMove(body);    // pointer drifts across the toast
    fireEvent.pointerLeave(body);    // and off again — focus is still inside

    advance(COLLAPSE_AFTER_MS * 2);
    expect(screen.getByRole('button', { name: 'Reconcile now' })).toBeVisible();

    // Once focus actually leaves, nothing is holding it open any more.
    fireEvent.blur(button);
    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Install out of sync' })).toBeVisible();
  });

  it('keeps hover held even after focus leaves the toast', () => {
    // The mirror image: focus departing must not release the pointer's hold.
    act(() => { toast('Update available', { duration: Infinity }); });

    const body = screen.getByRole('status');
    fireEvent.pointerMove(body);
    fireEvent.focus(body);
    fireEvent.blur(body);

    advance(COLLAPSE_AFTER_MS * 2);
    expect(screen.getByRole('status')).toBeVisible();

    fireEvent.pointerLeave(body);
    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Update available' })).toBeVisible();
  });

  it('folds on the content\'s own schedule when it passes collapseAfter', () => {
    // The agent-completion card sets duration: Infinity only because it runs a
    // 15s dismiss of its own. Folding at the 8s default would hide its controls
    // for the last 7s of a life the caller did bound.
    const OWN_BOUND = COLLAPSE_AFTER_MS * 2;
    act(() => {
      toast(() => <button type="button">Rate</button>, {
        duration: Infinity,
        label: 'Agent finished',
        collapseAfter: OWN_BOUND,
      });
    });

    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Rate' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /show notification/i })).toBeNull();

    // Still folds — a longer delay is not an opt-out. The card clears its own
    // dismiss timer once expanded, and an unbounded card is the click sink.
    advance(OWN_BOUND - COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Agent finished' })).toBeVisible();
  });

  it('ignores a collapseAfter that would switch the fold off entirely', () => {
    // `Infinity` here would read as "never fold" and hand back the very
    // click-eating overlay this exists to remove, so it must not be honoured.
    act(() => { toast('Stuck forever', { duration: Infinity, collapseAfter: Infinity }); });

    advance(COLLAPSE_AFTER_MS);
    expect(screen.getByRole('button', { name: 'Show notification: Stuck forever' })).toBeVisible();
  });

  it('reveals the Alt+Shift+N hint to screen readers on an actionable (render-prop) toast', () => {
    act(() => {
      toast(() => <button type="button">Reconcile</button>, { duration: Infinity, label: 'Install out of sync' });
    });
    expect(screen.getByRole('status')).toHaveTextContent('Press Alt+Shift+N to reach its actions.');
  });

  it('does not add the hint to a plain string toast', () => {
    act(() => { toast('Export complete'); });
    expect(screen.getByRole('status')).not.toHaveTextContent('Alt+Shift+N');
  });

  it('hides rather than unmounts, so a self-dismissing toast keeps its timers', () => {
    const unmounted = vi.fn();
    function SelfManaging() {
      useEffect(() => unmounted, []);
      return <span>Agent finished</span>;
    }
    act(() => { toast(() => <SelfManaging />, { duration: Infinity, label: 'Agent finished' }); });

    advance(COLLAPSE_AFTER_MS);

    // Unmounting the body would destroy the render-prop's own auto-dismiss
    // timer and strand the pill on screen forever.
    expect(unmounted).not.toHaveBeenCalled();
    expect(screen.getByText('Agent finished')).toBeInTheDocument();
  });
});

/**
 * #8117: a finite toast's dismiss timer used to be armed once, outside React,
 * at creation — hover and focus could not touch it, so a keyboard user
 * reaching for an Undo button lost it mid-reach, and a mouse user hovering
 * over Undo could lose it while still reading. It now lives inside
 * `ToastItem` and pauses/resumes around the same `held` (hover-or-focus-
 * within) state that already gates the pill collapse above.
 */
describe('finite toasts pause their dismiss timer while held', () => {
  const advance = (ms) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    render(<Toaster />);
  });

  it('dismisses on schedule when the toast appears under a stationary pointer', () => {
    act(() => { toast.error('Failed to create an organization'); });

    const alert = screen.getByRole('alert');
    fireEvent.pointerEnter(alert);
    fireEvent.mouseEnter(alert);
    advance(3999);
    expect(screen.getByRole('alert')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('folds after a full duration of hover and resumes the countdown on expansion', () => {
    act(() => { toast('Dismissed: a warning · Undo'); });

    advance(1000);
    fireEvent.pointerMove(screen.getByRole('status'));
    advance(3999);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();

    const pill = screen.getByRole('button', { name: 'Show notification: Dismissed: a warning · Undo' });
    advance(8000);
    fireEvent.click(pill, { detail: 1 });
    advance(2999);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('dismisses on a body click and preserves clicks on controls', () => {
    const undo = vi.fn();
    act(() => {
      toast(() => (
        <>
          <span>Warning dismissed</span>
          <button type="button" onClick={undo}><span>Undo</span></button>
          <a href="#warning">View warning</a>
        </>
      ), { label: 'Warning dismissed' });
    });

    fireEvent.click(screen.getByText('Undo'));
    expect(undo).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('link', { name: 'View warning' }));
    expect(screen.getByRole('status')).toBeVisible();

    fireEvent.click(screen.getByText('Warning dismissed'));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('lets a keyboard user dismiss the focusable toast body', () => {
    act(() => { toast.error('Could not save sharing settings'); });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('tabindex', '0');
    act(() => alert.focus());
    fireEvent.keyDown(alert, { key: ' ' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stays present past its duration while focus is inside it, then dismisses after release', () => {
    act(() => {
      toast(() => <button type="button">Undo</button>, { duration: 8000, label: 'Comment fix applied' });
    });

    const button = screen.getByRole('button', { name: 'Undo' });
    fireEvent.focus(button);

    advance(20000);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();

    fireEvent.blur(button);
    advance(8000);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('dismisses only after the REMAINING time, not the full duration, once released partway through', () => {
    act(() => { toast('Saved with a note', { duration: 8000 }); });

    const status = screen.getByRole('status');
    advance(5000); // 3s left on the clock
    fireEvent.pointerMove(status);
    advance(6000); // held past the original deadline, but short of the fold
    fireEvent.pointerLeave(status);

    advance(2999);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('restarts the countdown on a same-id re-add whose content, type, and duration are all unchanged', () => {
    // Regression: `add()` used to arm a brand-new timer on EVERY call for an
    // id, even one whose content/type/duration are byte-identical to what's
    // already showing (a caller "refreshing" the same toast). Comparing
    // content/type/duration by value can't see that call happened at all —
    // nothing looks different — so the fix has to key off something that
    // changes on every add(), not just on a visible difference.
    act(() => { toast('Still syncing...', { id: 'sync-status', duration: 8000 }); });
    advance(6000); // 2s left

    act(() => { toast('Still syncing...', { id: 'sync-status', duration: 8000 }); });

    // If the countdown hadn't restarted, this would already be dismissed at
    // the old deadline (6000 + 2000 = 8000, i.e. right about now).
    advance(6001);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1999);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('restarts the countdown when a same-id swap changes only the duration, not the content', () => {
    // Regression: an Infinity→finite swap that keeps identical content/type
    // must still reset the countdown. `remainingRef` was previously left at
    // its stale Infinity value, and `setTimeout(fn, Infinity)` clamps to 0 in
    // JS — the toast would have dismissed on the very next tick instead of
    // honouring the new duration.
    act(() => { toast('Reconnecting to the agent...', { id: 'agent-status', duration: Infinity }); });
    advance(50000); // never dismisses on its own while Infinity

    act(() => { toast('Reconnecting to the agent...', { id: 'agent-status', duration: 5000 }); });

    advance(4999);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('restarts the countdown from the new duration on a same-id content swap (loading → success)', () => {
    act(() => { toast.loading('Applying fix...', { id: 'apply-fix' }); });
    advance(50000); // loading is Infinity — never dismisses on its own

    act(() => { toast.success('Fix applied · Undo', { id: 'apply-fix', duration: 6000 }); });

    // The new 6s duration, not any leftover from the (nonexistent) loading timer.
    advance(5999);
    expect(screen.getByRole('status')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('Alt+Shift+N focuses the newest toast, and Escape returns focus', () => {
  const advance = (ms) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  const pressJumpShortcut = () => {
    fireEvent.keyDown(document, { altKey: true, shiftKey: true, code: 'KeyN' });
  };

  it("focuses the newest toast's first button in one keystroke", () => {
    render(<Toaster />);
    act(() => {
      toast(() => <button type="button">Undo</button>, { duration: Infinity, label: 'Dismissed a warning' });
    });

    pressJumpShortcut();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo' }));
  });

  it('follows a same-id update to an older toast, not just the last one added', () => {
    // Regression: `add()` replaces a same-id entry IN PLACE at its original
    // array index (so the stack doesn't visually jump), so "the last item in
    // the array" stops being "the most recently touched toast" once an
    // earlier one gets updated after a later one was added.
    render(<Toaster />);
    act(() => {
      toast(() => <button type="button">First Undo</button>, { id: 'first', duration: Infinity, label: 'First' });
    });
    act(() => {
      toast(() => <span>Second, unrelated</span>, { id: 'second', duration: Infinity, label: 'Second' });
    });
    // Update the FIRST (older, lower array index) toast — it's now the most
    // recently touched, even though it isn't last in the array.
    act(() => {
      toast(() => <button type="button">Updated Undo</button>, { id: 'first', duration: Infinity, label: 'First' });
    });

    pressJumpShortcut();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Updated Undo' }));
  });

  it('holds the toast open once the jump lands focus inside it, even past its duration', () => {
    render(<Toaster />);
    act(() => {
      toast(() => <button type="button">Undo</button>, { duration: 8000, label: 'Dismissed a warning' });
    });

    pressJumpShortcut();
    advance(20000);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
  });

  it('falls back to the toast body when it has no focusable control', () => {
    render(<Toaster />);
    act(() => { toast('Backup finished'); });

    pressJumpShortcut();
    expect(document.activeElement).toBe(screen.getByRole('status'));
  });

  it('ignores the shortcut while typing in an editable field', () => {
    render(
      <>
        <input aria-label="search" />
        <Toaster />
      </>
    );
    act(() => { toast(() => <button type="button">Undo</button>, { duration: Infinity, label: 'x' }); });

    const input = screen.getByRole('textbox', { name: 'search' });
    input.focus();
    fireEvent.keyDown(input, { altKey: true, shiftKey: true, code: 'KeyN' });

    expect(document.activeElement).toBe(input);
  });

  it('restores focus to the previously focused element on Escape', () => {
    render(
      <>
        <button type="button">Page button</button>
        <Toaster />
      </>
    );
    act(() => {
      toast(() => <button type="button">Undo</button>, { duration: Infinity, label: 'x' });
    });

    const pageButton = screen.getByRole('button', { name: 'Page button' });
    pageButton.focus();
    expect(document.activeElement).toBe(pageButton);

    pressJumpShortcut();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo' }));

    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(document.activeElement).toBe(pageButton);
  });
});

describe('active toast deduplication and repeat count badge', () => {
  const advance = (ms) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    render(<Toaster />);
  });

  it('merges five identical error toasts spaced 2 seconds apart into one toast with a ×5 badge and resets its timer', () => {
    act(() => { toast.error('Transient API timeout'); });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByTestId('toast-repeat-count')).toBeNull();

    for (let i = 2; i <= 5; i += 1) {
      advance(2000);
      act(() => { toast.error('Transient API timeout'); });
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.getByTestId('toast-repeat-count')).toHaveTextContent(`×${i}`);
    }

    // Timer was reset by the 5th call (at t=8s) for another 4000ms.
    advance(3999);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    advance(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('preserves clean error text when copying a deduplicated error toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    act(() => { toast.error('Rate limit exceeded'); });
    advance(2000);
    act(() => { toast.error('Rate limit exceeded'); });

    const alert = screen.getByRole('alert');
    expect(within(alert).getByTestId('toast-repeat-count')).toHaveTextContent('×2');
    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Copy error' })));
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Rate limit exceeded');
  });
});

describe('responsive stack cap and overflow pills', () => {
  const stubMobileMedia = (matches) => {
    const media = Object.assign(new EventTarget(), { matches });
    vi.stubGlobal('matchMedia', vi.fn(() => media));
    return media;
  };

  it('expands only the newest toast on mobile and collapses older toasts into corner pills', () => {
    stubMobileMedia(true);
    render(<Toaster />);

    act(() => {
      toast.error('First mobile failure');
      toast.error('Second mobile failure');
      toast.error('Third mobile failure');
    });

    // Only the newest toast is expanded as an alert; the older two fold into pills.
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('Third mobile failure');
    expect(alerts[0].className).toContain('max-h-[min(10vh,80px)]');
    expect(alerts[0].className).toContain('px-3 py-2');

    expect(screen.getByRole('button', { name: 'Show notification: First mobile failure' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Show notification: Second mobile failure' })).toBeVisible();

    // Clicking an overflow pill expands it and folds the previously expanded toast.
    fireEvent.click(screen.getByRole('button', { name: 'Show notification: First mobile failure' }), { detail: 1 });
    const expandedAfterClick = screen.getAllByRole('alert');
    expect(expandedAfterClick).toHaveLength(1);
    expect(expandedAfterClick[0]).toHaveTextContent('First mobile failure');
    expect(screen.getByRole('button', { name: 'Show notification: Third mobile failure' })).toBeVisible();
  });

  it('caps expanded toasts at 2 on desktop and collapses older overflow toasts into pills', () => {
    stubMobileMedia(false);
    render(<Toaster />);

    act(() => {
      toast.error('First desktop failure');
      toast.error('Second desktop failure');
      toast.error('Third desktop failure');
    });

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts.map(a => a.textContent)).toEqual([
      expect.stringContaining('Second desktop failure'),
      expect.stringContaining('Third desktop failure'),
    ]);
    expect(screen.getByRole('button', { name: 'Show notification: First desktop failure' })).toBeVisible();
  });
});
