import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { installVoiceHotkeySpy } from '../test/voiceHotkeySpy.js';
import { BrowserPagesSection } from '../components/browser/BrowserContentSections';
import OpenTabLink from '../components/browser/OpenTabLink';
import socket from '../services/socket';
import { navigateBrowser, getBrowserHelpRequests } from '../services/apiSystem.js';
import { resolveReviewQueueItem } from '../services/apiReview.js';
import BrowserLivePage from './BrowserLive';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

vi.mock('../services/apiSystem.js', async (importOriginal) => ({
  ...await importOriginal(), navigateBrowser: vi.fn(), getBrowserHelpRequests: vi.fn(),
}));
vi.mock('../services/apiReview.js', async (importOriginal) => ({ ...await importOriginal(), resolveReviewQueueItem: vi.fn() }));

const sent = (event) => socket.emit.mock.calls
  .filter(([name]) => name === `browser-live:${event}`).map(([, payload]) => payload);
const receive = (event, payload) => act(() => { socket.emit(`browser-live:${event}`, { viewId: sent('open').at(-1)?.viewId, ...payload }); });
const connection = (connected) => {
  socket.connected = connected;
  act(() => { socket.emit(connected ? 'connect' : 'disconnect'); });
};
let visibility;
const setVisibility = (state) => {
  visibility = state;
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
};

const renderPage = (entry = '/browser/live/TAB1') => render(
  <MemoryRouter initialEntries={[entry]}>
    <Routes>
      <Route path="/browser/live/:targetId" element={<BrowserLivePage />} />
      <Route path="/browser" element={<BrowserPagesSection status={{ pages: [{ id: 'TAB1', title: 'Example', url: 'https://example.com/', type: 'page' }] }} isConnected showPages setShowPages={() => {}} />} />
      <Route path="/x" element={<div><span>Origin X page</span><OpenTabLink path="/browser/live/TAB1?site=https%3A%2F%2Fx.com%2Flogin&control=1" /></div>} />
    </Routes>
  </MemoryRouter>,
);
const goLive = () => {
  receive('state', { url: 'https://example.com/', title: 'Example', visible: true });
  receive('frame', { seq: 1, mime: 'image/jpeg', data: 'AAAA', page: { width: 1000, height: 500, top: 0 } });
};

beforeEach(() => {
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  socket.connected = true;
  // Only the help request tests need an answer.
  getBrowserHelpRequests.mockReturnValue(new Promise(() => {}));
  vi.spyOn(socket, 'emit');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens from the tab list, shows the tab and takes each frame, then closes on leaving', async () => {
  renderPage('/browser');
  await userEvent.click(screen.getByRole('link', { name: 'View Example live' }));
  expect(sent('open')).toEqual([{ viewId: expect.any(String), targetId: 'TAB1' }]);
  expect(screen.getByText('Connecting')).toBeInTheDocument();
  expect(screen.getByText(/brought the tab to the front/)).toBeInTheDocument();

  goLive();
  expect(screen.getByText('Live')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Example' })).toBeInTheDocument();
  expect(screen.getByText('https://example.com/')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Live picture of Example' })).toHaveAttribute('src', 'data:image/jpeg;base64,AAAA');
  const { viewId } = sent('open')[0];
  expect(sent('ack')).toEqual([{ viewId, seq: 1 }]);

  await userEvent.click(screen.getByRole('link', { name: 'Browser' }));
  expect(sent('close')).toEqual([{ viewId }]);
  expect(socket.eventNames()).toEqual([]);
});

it('ignores events of an earlier view', () => {
  renderPage();
  receive('frame', { viewId: '00000000-0000-4000-8000-000000000009', seq: 1, mime: 'image/jpeg', data: 'OLD' });
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(sent('ack')).toEqual([]);
});

describe('pausing', () => {
  it('stops frames while this page is hidden and resumes the same view', () => {
    renderPage();
    goLive();
    setVisibility('hidden');
    expect(screen.getByText('Paused')).toBeInTheDocument();
    setVisibility('visible');
    expect(sent('pause').map(({ paused }) => paused)).toEqual([true, false]);
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(sent('open')).toHaveLength(1);
  });

  it('waits to open, which activates the tab, until this page is visible', () => {
    visibility = 'hidden';
    renderPage();
    expect(sent('open')).toEqual([]);
    setVisibility('visible');
    expect(sent('open')).toHaveLength(1);
  });

  it('offers to bring a covered tab back to the front', async () => {
    renderPage();
    goLive();
    receive('state', { url: 'https://example.com/', title: 'Example', visible: false });
    expect(screen.getByText('Paused')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show this tab' }));
    expect(sent('close')).toHaveLength(1);
    expect(sent('open')).toHaveLength(2);
  });
});

describe('ending', () => {
  it.each([
    ['closed', { reason: 'tab-closed' }, /not open in PortOS Browser/, false],
    ['error', { code: 'TAB_NOT_FOUND' }, /not open in PortOS Browser/, false],
    ['error', { code: 'VALIDATION_ERROR' }, /not open in PortOS Browser/, false],
    ['closed', { reason: 'browser-closed' }, /stopped or did not answer/, true],
    ['error', { code: 'HOST_CONTROL_FORBIDDEN' }, /needs an operator session/, true],
    ['error', { code: 'UNKNOWN' }, /could not show this tab/, true],
  ])('explains %s %j and links back to the list', (event, payload, text, canRetry) => {
    renderPage();
    receive(event, payload);
    const alert = within(screen.getByRole('alert'));
    expect(screen.getByText('Closed')).toBeInTheDocument();
    expect(alert.getByText(text)).toBeInTheDocument();
    expect(alert.getByRole('link', { name: 'Back to open pages' })).toHaveAttribute('href', '/browser');
    expect(Boolean(alert.queryByRole('button', { name: 'Try again' }))).toBe(canRetry);
  });

  it('reconnects a dropped view by itself, but reopens a replaced one only on request', async () => {
    renderPage();
    goLive();
    connection(false);
    expect(screen.getByText('Connecting')).toBeInTheDocument();
    connection(true);
    expect(sent('open')).toHaveLength(2);

    receive('closed', { reason: 'replaced' });
    connection(false);
    connection(true);
    setVisibility('hidden');
    setVisibility('visible');
    expect(sent('open')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(sent('open')).toHaveLength(3);
  });
});

describe('opening the site again', () => {
  const site = 'https://login.example.com/start';
  const query = new URLSearchParams({ site });

  it('opens a closed tab\'s site in a new tab, and keeps the request it was for', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Enter the code', status: 'waiting' }]);
    navigateBrowser.mockResolvedValue({ id: 'TAB2' });
    renderPage(`/browser/live/TAB1?${query}`);
    receive('closed', { reason: 'tab-closed' });
    expect(await screen.findByText('Enter the code')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open login.example.com again' }));
    expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(site);
    await waitFor(() => expect(sent('open').at(-1).targetId).toBe('TAB2'));
    expect(await screen.findByText('Enter the code')).toBeInTheDocument();
  });

  it.each([
    ['the browser stopped', `?${query}`, 'browser-closed'],
    ['the link names no site', '', 'tab-closed'],
    ['the link names something other than a site', '?site=javascript:alert(1)', 'tab-closed'],
  ])('offers no reopen when %s', (_case, search, reason) => {
    renderPage(`/browser/live/TAB1${search}`);
    receive('closed', { reason });
    expect(screen.queryByRole('button', { name: /^Open .* again$/ })).not.toBeInTheDocument();
  });
});

describe('a request for help', () => {
  const reason = '<b>Sign in</b> at https://example.com/login';
  const request = { targetId: 'TAB1', reason, requestedAt: '2027-01-01T00:00:00.000Z', status: 'waiting' };

  it('shows the reason as plain text until the user is done', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ ...request, targetId: 'TAB9', reason: 'Another tab' }, request]);
    resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    renderPage();
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /example\.com/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Another tab')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' });
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it('follows a changed reason, and keeps it when Done is not saved', async () => {
    getBrowserHelpRequests.mockResolvedValue([request]);
    resolveReviewQueueItem.mockRejectedValue(new Error('Store unavailable'));
    renderPage();
    await screen.findByText(reason);
    getBrowserHelpRequests.mockResolvedValue([{ ...request, reason: 'Enter the code' }]);
    act(() => { socket.emit('notifications:added', {}); });
    expect(await screen.findByText('Enter the code')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('Enter the code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled();
  });
});

describe('controlling', () => {
  const shortcut = installVoiceHotkeySpy({ keyup: true });
  const CONTROL_ID = '00000000-0000-4000-8000-0000000000aa';
  const grant = (takeSeq = sent('take-control').at(-1)?.takeSeq) => receive('control', {
    holder: 'you', controlId: CONTROL_ID, ended: null, ...(takeSeq != null ? { takeSeq } : {}),
  });
  const lose = (holder, ended, takeSeq) => receive('control', {
    holder, controlId: null, ended, ...(takeSeq != null ? { takeSeq } : {}),
  });
  const events = () => sent('input').flatMap((batch) => batch.events);
  /** Runs `act`, lets the server take every batch, and returns what was sent. */
  const input = (send) => {
    socket.emit.mockClear();
    act(send);
    for (let done = 0; done < sent('input').length; done += 1) {
      const { controlId, seq } = sent('input')[done];
      act(() => { socket.emit('browser-live:input-done', { viewId, controlId, seq, answered: true }); });
    }
    return events();
  };
  let viewId;
  let field;
  let surface;
  const control = async () => {
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;
    // The picture is shown at half its size.
    vi.spyOn(screen.getByRole('img'), 'getBoundingClientRect').mockReturnValue({ left: 100, top: 50, width: 500, height: 250 });
    await userEvent.click(screen.getByRole('button', { name: 'Control this tab' }));
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);
    grant();
    field = screen.getByLabelText('Type into the tab');
    surface = field.parentElement;
  };
  const pointer = (type, props) => fireEvent(surface, Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, ...props }), { pointerId: 1, pointerType: 'mouse', ...props }));

  it('sends nothing before the user takes control and after it ended', async () => {
    renderPage();
    goLive();
    surface = screen.getByRole('img').parentElement;
    pointer('pointerdown', { button: 0, buttons: 1, clientX: 200, clientY: 100 });
    fireEvent.keyDown(document.body, { key: 'a', code: 'KeyA' });
    expect(sent('input')).toEqual([]);
    expect(shortcut()).toHaveBeenCalled();
    cleanup();

    socket.emit.mockClear();
    await control();
    await userEvent.click(screen.getByRole('button', { name: 'Stop controlling' }));
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    lose('none', 'released');
    fireEvent.keyDown(document.body, { key: 'a', code: 'KeyA' });
    expect(sent('input')).toEqual([]);
    expect(screen.getByRole('button', { name: 'Control this tab' })).toBeInTheDocument();
  });

  it('passes the mouse on with the points of the page, and a release outside the window', async () => {
    await control();
    const at = { clientX: 350, clientY: 100 };
    const press = { x: 500, y: 100, button: 'left', clicks: 1, modifiers: 0 };
    expect(input(() => {
      pointer('pointerdown', { button: 0, buttons: 1, ...at });
      pointer('pointerup', { button: 0, buttons: 0, ...at });
      pointer('pointerdown', { button: 0, buttons: 1, ...at });
    })).toEqual([{ type: 'down', ...press }, { type: 'up', ...press }, { type: 'down', ...press, clicks: 2 }]);
    // No pointerup came, so the next move shows it.
    expect(input(() => pointer('pointermove', { button: -1, buttons: 0, clientX: 90, clientY: 100 })))
      .toEqual([{ type: 'up', ...press, x: 0, clicks: 2 }]);
    // Beside the picture, and a button that went down there.
    expect(input(() => {
      pointer('pointerdown', { button: 0, buttons: 1, clientX: 90, clientY: 100 });
      pointer('pointermove', { button: -1, buttons: 1, ...at });
    })).toEqual([{ type: 'move', x: 500, y: 100, modifiers: 0 }]);
  });

  it('taps and scrolls with a finger, and leaves two fingers to the browser', async () => {
    await control();
    const finger = { pointerType: 'touch', button: 0, clientX: 350, clientY: 100 };
    expect(input(() => { pointer('pointerdown', finger); pointer('pointerup', finger); }).map(({ type }) => type)).toEqual(['move', 'down', 'up']);
    expect(input(() => {
      pointer('pointerdown', finger);
      pointer('pointermove', { ...finger, clientY: 97 });
      pointer('pointermove', { ...finger, clientY: 80 });
      pointer('pointerup', { ...finger, clientY: 80 });
    })).toEqual([{ type: 'wheel', x: 500, y: 100, dx: 0, dy: 40, modifiers: 0 }]);
    expect(input(() => {
      pointer('pointerdown', finger);
      pointer('pointerdown', { ...finger, pointerId: 2 });
      pointer('pointerup', finger);
    })).toEqual([]);
  });

  it('claims keys for the tab, Escape included, and lets go of them when the window loses focus', async () => {
    await control();
    expect(field).toHaveFocus();
    shortcut().mockClear();
    const keys = input(() => {
      for (const [key, code, extra] of [['a', 'KeyA'], ['Escape', 'Escape'], [' ', 'Space'], ['k', 'KeyK', { metaKey: true }]]) {
        fireEvent.keyDown(field, { key, code, ...extra });
        fireEvent.keyUp(field, { key, code, ...extra });
      }
    });
    expect(keys.map(({ type, key }) => `${type} ${key}`)).toEqual([
      'keydown a', 'keyup a', 'keydown Escape', 'keyup Escape', 'keydown  ', 'keyup  ', 'keydown k', 'keyup k',
    ]);
    expect(keys.at(-2).modifiers).toBe(4);
    expect(shortcut()).not.toHaveBeenCalled();

    expect(input(() => { fireEvent.keyDown(field, { key: 'Shift', code: 'ShiftLeft' }); fireEvent.blur(window); }).map(({ type }) => type))
      .toEqual(['keydown', 'release']);
    // Shift+Tab is the way back to PortOS.
    expect(input(() => fireEvent.keyDown(field, { key: 'Tab', code: 'Tab', shiftKey: true }))).toEqual([]);
    expect(input(() => fireEvent.keyDown(field, { key: 'Tab', code: 'Tab' }))).toHaveLength(1);
  });

  it('ignores the Enter that is still down from taking control', async () => {
    await control();
    expect(input(() => fireEvent.keyDown(field, { key: 'Enter', code: 'Enter', repeat: true }))).toEqual([]);
  });

  it('sends composed and committed text once', async () => {
    await control();
    const type = (text, init) => { field.value += text; fireEvent(field, new InputEvent('input', { bubbles: true, ...init })); };
    expect(input(() => {
      fireEvent.keyDown(field, { key: 'Dead', code: 'KeyE' });
      fireEvent.compositionStart(field);
      type('´', { isComposing: true });
      fireEvent.keyDown(field, { key: 'e', code: 'KeyE', keyCode: 229, isComposing: true });
      field.value = field.value.replace('´', 'é');
      fireEvent(field, new InputEvent('input', { bubbles: true, isComposing: true }));
      fireEvent.compositionEnd(field, { data: 'é' });
      // Some browsers report the finished text again.
      fireEvent(field, new InputEvent('input', { bubbles: true }));
      type('漢字');
    })).toEqual([{ type: 'text', text: 'é' }, { type: 'text', text: '漢字' }]);
    // A phone keyboard deletes in the field instead of pressing Backspace.
    expect(input(() => { field.value = ''; fireEvent(field, new InputEvent('input', { bubbles: true })); }).map(({ type: kind, key }) => `${kind} ${key}`))
      .toEqual(['keydown Backspace', 'keyup Backspace']);
  });

  it('sends pasted text only from its own box, which the paste shortcut opens', async () => {
    await control();
    expect(input(() => fireEvent.keyDown(field, { key: 'v', code: 'KeyV', ctrlKey: true }))).toEqual([]);
    const box = screen.getByLabelText('Text to send to the tab');
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: 'line one\nline two' } });
    expect(input(() => fireEvent.click(screen.getByRole('button', { name: 'Send text' })))).toEqual([{ type: 'text', text: 'line one\nline two' }]);
    expect(box).not.toBeInTheDocument();
    expect(field).toHaveFocus();
  });

  it('goes back, forward and to an address, and explains a refusal', async () => {
    await control();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Opening the page')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeDisabled();
    receive('navigated', { viewId, controlId: CONTROL_ID, code: 'NO_HISTORY' });
    expect(screen.getByText(/no page in that direction/)).toBeInTheDocument();
    const address = screen.getByLabelText('Address');
    expect(address).toHaveValue('https://example.com/');
    await userEvent.clear(address);
    expect(address).toHaveValue('');
    await userEvent.type(address, 'example.org/a{Enter}');
    expect(sent('navigate')).toEqual([
      { viewId, controlId: CONTROL_ID, action: 'back' }, { viewId, controlId: CONTROL_ID, action: 'address', url: 'https://example.org/a' },
    ]);
    receive('navigated', { viewId, controlId: CONTROL_ID, code: 'UNSAFE_URL' });
    expect(screen.getByRole('alert')).toHaveTextContent(/cannot open this address/);
  });

  it('shows who controls the tab, and asks before taking over', async () => {
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;
    lose('other', null);
    expect(screen.getByText('Another viewer controls this tab.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Take over control' }));
    expect(sent('take-control')).toEqual([{ viewId, takeover: true, takeSeq: 1 }]);
    grant();
    lose('other', 'taken-over');
    expect(screen.getByText('Another viewer took control of this tab.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
  });

  it('does not take control back after a lost connection, and says that it ended', async () => {
    await control();
    connection(false);
    connection(true);
    expect(sent('take-control')).toHaveLength(1);
    receive('control', { holder: 'none', controlId: null, ended: null });
    expect(screen.getByText('The connection was lost, so control ended.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
  });

  it('says when the page does not react', async () => {
    await control();
    input(() => fireEvent.keyDown(field, { key: 'a', code: 'KeyA' }));
    receive('input-done', { viewId, controlId: CONTROL_ID, seq: 1, answered: false });
    expect(screen.getByText(/does not react/)).toBeInTheDocument();
  });

  it('auto-requests non-forcing control once on live readiness when control=1 is set and tab is free', async () => {
    renderPage('/browser/live/TAB1?control=1');
    viewId = sent('open')[0].viewId;
    expect(sent('take-control')).toEqual([]);
    goLive();
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);
    grant();

    // Releasing control does not trigger another auto-acquire.
    await userEvent.click(screen.getByRole('button', { name: 'Stop controlling' }));
    lose('none', 'released');
    expect(sent('take-control')).toHaveLength(1);
  });

  it('does not auto-acquire control when another viewer holds the tab or after a reconnect', () => {
    renderPage('/browser/live/TAB1?control=1');
    receive('control', { holder: 'other', controlId: null, ended: null });
    goLive();
    expect(sent('take-control')).toEqual([]);
    cleanup();

    socket.emit.mockClear();
    renderPage('/browser/live/TAB1?control=1');
    connection(false);
    connection(true);
    goLive();
    expect(sent('take-control')).toEqual([]);
  });

  it('caps the watch-only preview height and activates control or focuses Take over control on click without sending input', async () => {
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;
    const img = screen.getByRole('img', { name: 'Live picture of Example' });
    expect(img).toHaveClass('max-h-[75dvh]', 'object-contain');

    await userEvent.click(screen.getByRole('button', { name: 'Start controlling this tab' }));
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);
    expect(sent('input')).toEqual([]);

    lose('other', null);
    socket.emit.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'Focus take over control' }));
    expect(screen.getByRole('button', { name: 'Take over control' })).toHaveFocus();
    expect(sent('take-control')).toEqual([]);
    expect(sent('input')).toEqual([]);
  });

  it('styles Done below Control this tab while watch-only, promotes it while controlling, and coordinates release ack before reporting done', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Finish sign-in', status: 'waiting' }]);
    resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;

    const doneWatchOnly = await screen.findByRole('button', { name: 'Done' });
    expect(doneWatchOnly).toHaveClass('port-btn-secondary');
    expect(screen.getByRole('button', { name: 'Control this tab' })).toHaveClass('port-btn-primary');

    grant();
    const doneControlling = screen.getByRole('button', { name: 'Done' });
    expect(doneControlling).toHaveClass('port-btn-primary');

    await userEvent.click(doneControlling);
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    lose('none', 'released');
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    await waitFor(() => expect(screen.queryByText('Finish sign-in')).not.toBeInTheDocument());
  });

  it('settles a pending auto-control grant and awaits release ack before calling complete', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage('/browser/live/TAB1?control=1');
    goLive();
    viewId = sent('open')[0].viewId;
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);

    // Click Done while the control=1 grant is still pending: complete must NOT be called yet.
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Auto-control grant arrives: immediately released without entering controlling mode, still waiting for ack.
    grant(1);
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Release ack arrives: now complete is sent to the server.
    lose('none', 'released');
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    expect(screen.getByText('Sign in')).toBeInTheDocument();

    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
  });

  it('waits past unrelated holder broadcasts after Done until the matching takeSeq outcome and release ack arrive', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage('/browser/live/TAB1?control=1');
    goLive();
    viewId = sent('open')[0].viewId;
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);

    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Replay server broadcasts from another viewer taking and releasing while our takeSeq=1 check was pending.
    lose('other', null);
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();
    lose('none', null);
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Our deferred takeSeq=1 now grants: immediately release and still wait for release ack before completing.
    grant(1);
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Release ack arrives: now complete is sent and finishes in watch-only mode.
    lose('none', 'released');
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
  });

  it('settles a pending auto-control request only on a matching takeSeq denial before calling complete', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    renderPage('/browser/live/TAB1?control=1');
    goLive();
    viewId = sent('open')[0].viewId;
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);

    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Uncorrelated holder broadcast does not settle the pending request.
    lose('other', null);
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Correlated denial for takeSeq=1 settles the pending request and calls complete without release.
    lose('other', null, 1);
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(sent('release-control')).toEqual([]);
  });

  it('consumes pre-live auto-control intent synchronously at Done click even while HTTP completion is deferred', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage('/browser/live/TAB1?control=1');

    // Click Done before the first frame arrives; HTTP completion stays in flight.
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));

    // First frame arrives while Done HTTP is still pending: auto-control must NOT fire.
    goLive();
    expect(sent('take-control')).toEqual([]);

    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
  });

  it('settles a pending manual Control this tab request and awaits release ack before calling complete', async () => {
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;

    // User manually requests control in watch-only mode, then clicks Done before the server grants.
    await userEvent.click(screen.getByRole('button', { name: 'Control this tab' }));
    expect(sent('take-control')).toEqual([{ viewId, takeover: false, takeSeq: 1 }]);

    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Manual grant arrives: immediately released without leaving user controlling, still waiting for ack.
    grant();
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Release ack arrives: now complete is sent and finishes with user watch-only.
    lose('none', 'released');
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(screen.queryByLabelText('Type into the tab')).not.toBeInTheDocument();
  });

  it('never releases a newer explicit grant acquired while Done is in flight', async () => {
    const CONTROL_B = '00000000-0000-4000-8000-0000000000bb';
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage();
    goLive();
    viewId = sent('open')[0].viewId;
    grant();

    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    lose('none', 'released');
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledTimes(1));

    // User explicitly acquires grant B while the Done HTTP request is still pending.
    await userEvent.click(screen.getByRole('button', { name: 'Control this tab' }));
    receive('control', { holder: 'you', controlId: CONTROL_B, ended: null });
    expect(screen.getByLabelText('Type into the tab')).toBeInTheDocument();

    // Old Done completes: grant B must NOT be released.
    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
    expect(screen.getByLabelText('Type into the tab')).toBeInTheDocument();
  });

  it('preserves a newer explicit take requested while Done is settling an earlier pending take', async () => {
    const CONTROL_B = '00000000-0000-4000-8000-0000000000bb';
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage('/browser/live/TAB1?control=1');
    goLive();
    viewId = sent('open')[0].viewId;

    // Click Done while control=1 grant is still pending.
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // User explicitly clicks Control this tab before the old pending take settles, reauthorizing control.
    await userEvent.click(screen.getByRole('button', { name: 'Control this tab' }));
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    receive('control', { holder: 'you', controlId: CONTROL_B, ended: null });
    expect(screen.getByLabelText('Type into the tab')).toBeInTheDocument();

    socket.emit.mockClear();
    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(sent('release-control')).toEqual([]);
    expect(screen.getByLabelText('Type into the tab')).toBeInTheDocument();
  });

  it('does not release control on a newer view if the tab reconnects or target changes while Done is in flight', async () => {
    const CONTROL_B = '00000000-0000-4000-8000-0000000000bb';
    getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
    let resolveDone;
    resolveReviewQueueItem.mockImplementation(() => new Promise((resolve) => { resolveDone = resolve; }));
    renderPage('/browser/live/TAB1?control=1');
    goLive();
    viewId = sent('open')[0].viewId;

    // Click Done while control=1 grant on view 1 is pending.
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    // Connection drops (ending view 1) and reconnects into a new view, where user explicitly takes control.
    connection(false);
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('browser-tab:TAB1', { operation: 'complete' }));
    connection(true);
    goLive();
    const viewId2 = sent('open').at(-1).viewId;
    expect(viewId2).not.toBe(viewId);
    await userEvent.click(screen.getByRole('button', { name: 'Control this tab' }));
    receive('control', { viewId: viewId2, holder: 'you', controlId: CONTROL_B, ended: null });

    socket.emit.mockClear();
    await act(async () => { resolveDone({ resolved: true }); });
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeInTheDocument());
    expect(sent('release-control')).toEqual([]);
    expect(screen.getByLabelText('Type into the tab')).toBeInTheDocument();
  });

  it('does not mark done when release acknowledgement or pending take settlement times out', async () => {
    vi.useFakeTimers();
    try {
      getBrowserHelpRequests.mockResolvedValue([{ targetId: 'TAB1', reason: 'Sign in', status: 'waiting' }]);
      resolveReviewQueueItem.mockResolvedValue({ resolved: true });
      renderPage();
      goLive();
      viewId = sent('open')[0].viewId;
      grant();

      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);
      expect(resolveReviewQueueItem).not.toHaveBeenCalled();

      await act(async () => { vi.advanceTimersByTime(3100); });
      expect(resolveReviewQueueItem).not.toHaveBeenCalled();
      expect(screen.getByText('Sign in')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled();
      cleanup();

      // Pending auto-control grant arrives during Done, then release ack times out: never calls complete and restores Stop controlling.
      socket.emit.mockClear();
      resolveReviewQueueItem.mockClear();
      renderPage('/browser/live/TAB1?control=1');
      goLive();
      viewId = sent('open')[0].viewId;

      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(resolveReviewQueueItem).not.toHaveBeenCalled();
      grant();
      expect(sent('release-control')).toEqual([{ viewId, controlId: CONTROL_ID }]);

      await act(async () => { vi.advanceTimersByTime(3100); });
      expect(resolveReviewQueueItem).not.toHaveBeenCalled();
      expect(screen.getByText('Sign in')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Stop controlling' })).toBeInTheDocument();
      cleanup();

      // Pending auto-control never receives any server response: times out without calling complete.
      socket.emit.mockClear();
      resolveReviewQueueItem.mockClear();
      renderPage('/browser/live/TAB1?control=1');
      goLive();
      viewId = sent('open')[0].viewId;

      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      await act(async () => { vi.advanceTimersByTime(3100); });
      expect(resolveReviewQueueItem).not.toHaveBeenCalled();
      expect(screen.getByText('Sign in')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('return navigation', () => {
  it('returns to the originating page from OpenTabLink and preserves return state and auto-control across ReopenSite', async () => {
    navigateBrowser.mockResolvedValue({ id: 'TAB2' });
    renderPage('/x');
    await userEvent.click(screen.getByRole('link', { name: 'Open the tab' }));
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/x');

    // Tab closes and user reopens the site: return link and auto-control survive.
    receive('closed', { reason: 'tab-closed' });
    await userEvent.click(screen.getByRole('button', { name: 'Open x.com again' }));
    await waitFor(() => expect(sent('open').at(-1).targetId).toBe('TAB2'));
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/x');

    goLive();
    expect(sent('take-control')).toEqual([{ viewId: sent('open').at(-1).viewId, takeover: false, takeSeq: 1 }]);

    await userEvent.click(screen.getByRole('link', { name: 'Back' }));
    expect(screen.getByText('Origin X page')).toBeInTheDocument();
  });

  it('canonicalizes valid same-origin returnTo paths with query and hash', () => {
    renderPage({ pathname: '/browser/live/TAB1', state: { returnTo: '/x/../messages?tab=inbox#top' } });
    const link = screen.getByRole('link', { name: 'Back' });
    expect(link).toHaveAttribute('href', '/messages?tab=inbox#top');
    expect(new URL(link.getAttribute('href'), window.location.origin).origin).toBe(window.location.origin);
  });

  it.each([
    ['https://evil.example/phish'],
    ['//evil.example/phish'],
    ['///evil.example/phish'],
    ['/\\evil.example/phish'],
    ['/\t/evil.example/phish'],
    ['/\n/evil.example/phish'],
    ['/\r/evil.example/phish'],
    ['/\u0000/evil.example/phish'],
    ['/x\t?next=1'],
    ['/browser/live'],
    ['/browser/live/OTHER'],
    ['/x/../browser/live/OTHER'],
    ['/browser/./live/OTHER'],
    ['/Browser/Live/OTHER'],
  ])('ignores unsafe or normalized-loop returnTo state %j and falls back to same-origin /browser', (returnTo) => {
    renderPage({ pathname: '/browser/live/TAB1', state: { returnTo } });
    const link = screen.getByRole('link', { name: 'Browser' });
    expect(link).toHaveAttribute('href', '/browser');
    expect(new URL(link.getAttribute('href'), window.location.origin).origin).toBe(window.location.origin);
  });
});
