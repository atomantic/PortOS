import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cdp = vi.hoisted(() => ({ pages: vi.fn(), open: vi.fn() }));
const access = vi.hoisted(() => ({ check: vi.fn() }));
const navigation = vi.hoisted(() => ({ open: vi.fn() }));
const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ default: { lookup }, lookup }));
vi.mock('./cdpClient.js', () => ({ listCdpPages: cdp.pages, openCdpSession: cdp.open }));
vi.mock('./pinnedNavigation.js', () => ({ navigateOpenTabPinned: navigation.open }));
vi.mock('../authGate.js', () => ({ socketHasCurrentHostControl: access.check }));
import { LIVE_TAB, makeLiveSession, makeLiveSocket } from '../../test/browserLiveFakes.js';
import { registerBrowserLiveHandlers } from './liveView.js';

const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const point = { x: 30, y: 40 };
const none = { modifiers: 0 };
const down = { type: 'down', ...point, button: 'left', clicks: 1, ...none };
const up = { ...down, type: 'up' };
const move = (x) => ({ type: 'move', x, y: 40, ...none });
const keydown = (key, extra) => ({ type: 'keydown', key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), location: 0, modifiers: 0, ...extra });
const keyup = (key, extra) => ({ ...keydown(key, extra), type: 'keyup' });

let viewers = [];
let viewCount = 0;
/** A viewer of TAB1 with its own session. */
async function watch() {
  const session = makeLiveSession();
  cdp.open.mockResolvedValueOnce(session);
  viewCount += 1;
  const viewId = `00000000-0000-4000-8000-${String(viewCount).padStart(12, '0')}`;
  const socket = makeLiveSocket(`socket-${viewCount}`);
  registerBrowserLiveHandlers(socket);
  let seq = 0;
  const viewer = {
    socket, session, viewId,
    send: (event, payload) => socket.receive(`browser-live:${event}`, { viewId, ...payload }),
    control: () => socket.of('browser-live:control').at(-1),
    take: async (takeover = false) => { viewer.send('take-control', { takeover }); await settle(); viewer.controlId = viewer.control().controlId; },
    emitInput: (events, controlId = viewer.controlId) => { seq += 1; viewer.send('input', { controlId, seq, events }); },
    input: async (events, controlId) => {
      const before = socket.of('browser-live:input-done').length;
      viewer.emitInput(events, controlId);
      await vi.waitFor(() => expect(socket.of('browser-live:input-done').length).toBeGreaterThan(before));
    },
    types: () => session.input.map(({ type, text }) => type ?? `text:${text}`),
  };
  viewers.push(viewer);
  viewer.send('open', { targetId: LIVE_TAB.id });
  await settle();
  return viewer;
}
const controlled = async () => { const viewer = await watch(); await viewer.take(); return viewer; };
/** Makes the next command of this kind wait for `resolve` or `reject`. */
function hold(session, method) {
  const gate = Promise.withResolvers();
  const { send } = session;
  session.send = vi.fn(async (name, params) => {
    const result = await send(name, params);
    if (name === method) await gate.promise;
    return result;
  });
  return gate;
}

beforeEach(() => {
  cdp.pages.mockResolvedValue([LIVE_TAB]);
  access.check.mockResolvedValue(true);
  lookup.mockResolvedValue({ address: '93.184.216.34', family: 4 });
  navigation.open.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  for (const { socket } of viewers) socket.receive('disconnect');
  viewers = [];
  await settle();
  vi.restoreAllMocks();
});

describe('sending input', () => {
  it('passes events on in order, and refuses them until this viewer took control', async () => {
    const viewer = await watch();
    expect(viewer.control()).toMatchObject({ holder: 'none', controlId: null, ended: null });
    viewer.emitInput([down, up], viewer.viewId);
    await settle();
    expect(viewer.session.input).toEqual([]);

    await viewer.take();
    expect(viewer.control()).toMatchObject({ holder: 'you', controlId: expect.any(String) });
    await viewer.input([move(30), down, up, keydown('a'), keyup('a'), { type: 'text', text: 'é漢' }]);
    expect(viewer.session.input).toEqual([
      { type: 'mouseMoved', x: 30, y: 40, modifiers: 0, buttons: 0, button: 'none' },
      { type: 'mousePressed', x: 30, y: 40, modifiers: 0, buttons: 1, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 30, y: 40, modifiers: 0, buttons: 0, button: 'left', clickCount: 1 },
      expect.objectContaining({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a', autoRepeat: false }),
      expect.objectContaining({ type: 'keyUp', key: 'a', code: 'KeyA' }),
      { text: 'é漢' },
    ]);
    expect(viewer.socket.of('browser-live:input-done')).toEqual([expect.objectContaining({ controlId: viewer.controlId, answered: true })]);
  });

  it('keeps the order while each event waits for its authority check', async () => {
    const viewer = await controlled();
    const waits = [20, 1, 15, 0, 5];
    access.check.mockImplementation(async () => { await new Promise((resolve) => { setTimeout(resolve, waits.shift() ?? 0); }); return true; });
    await viewer.input([down, move(50), up, keydown('a'), keyup('a')]);
    expect(viewer.types()).toEqual(['mousePressed', 'mouseMoved', 'mouseReleased', 'keyDown', 'keyUp']);
  });

  it('turns picture points into page points when the tab is zoomed', async () => {
    const viewer = await controlled();
    viewer.session.viewport = { scale: 2, zoom: 1.5 };
    await viewer.input([{ ...down, x: 300, y: 150 }, { ...up, x: 300, y: 150 }, { type: 'wheel', x: 300, y: 150, dx: 0, dy: 90, ...none }]);
    expect(viewer.session.input[0]).toMatchObject({ x: 100, y: 50 });
    expect(viewer.session.input.at(-1)).toMatchObject({ type: 'mouseWheel', x: 100, y: 50, deltaX: 0, deltaY: 30 });
  });

  it('sends shortcuts without text and repeats as repeats', async () => {
    const viewer = await controlled();
    await viewer.input([
      keydown('a', { modifiers: 4 }), keydown('z', { modifiers: 10 }), keydown('Enter', { code: 'Enter', keyCode: 13 }),
      keydown('Escape', { code: 'Escape', keyCode: 27 }), keydown('b'), keydown('b'),
    ]);
    const [selectAll, redo, enter, escapeKey, first, repeat] = viewer.session.input;
    expect(selectAll).toMatchObject({ type: 'rawKeyDown', commands: ['selectAll'] });
    expect(redo).toMatchObject({ type: 'rawKeyDown', commands: ['redo'] });
    expect(enter).toMatchObject({ type: 'keyDown', text: '\r' });
    expect(escapeKey).toMatchObject({ type: 'rawKeyDown', key: 'Escape' });
    expect([first.autoRepeat, repeat.autoRepeat]).toEqual([false, true]);
  });

  it('ignores a release of something that is not held', async () => {
    const viewer = await controlled();
    await viewer.input([up, keyup('a')]);
    expect(viewer.session.input).toEqual([]);
  });

  it('drops presses, but no release, while the page does not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const viewer = await controlled();
    const gate = hold(viewer.session, 'Input.dispatchMouseEvent');
    viewer.emitInput([down, keydown('a'), { type: 'text', text: 'x' }, up]);
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(viewer.types()).toEqual(['mousePressed', 'mouseReleased']);
    gate.resolve();
    vi.useRealTimers();
    await vi.waitFor(() => expect(viewer.socket.of('browser-live:input-done')).toEqual([expect.objectContaining({ answered: false })]));
  });
});

describe('authority', () => {
  it('ends the view and lets go once the session expired, also between two events', async () => {
    const viewer = await controlled();
    await viewer.input([down]);
    // The first check passes, then the session is gone.
    access.check.mockResolvedValueOnce(true).mockResolvedValue(false);
    viewer.emitInput([move(50), { ...up, ...point }, { type: 'text', text: 'late' }]);
    await vi.waitFor(() => expect(viewer.session.close).toHaveBeenCalledTimes(1));
    expect(viewer.session.input.slice(1)).toEqual([
      expect.objectContaining({ type: 'mouseMoved' }),
      expect.objectContaining({ type: 'mouseReleased', x: -1, y: -1 }),
    ]);
    expect(viewer.socket.of('browser-live:closed')).toEqual([{ viewId: viewer.viewId, reason: 'forbidden' }]);
  });

  it('refuses a take, a navigation and input from a socket without host control', async () => {
    const viewer = await watch();
    access.check.mockResolvedValue(false);
    viewer.send('take-control', { takeover: false });
    await settle();
    expect(viewer.socket.out.at(-1)).toEqual(['browser-live:closed', { viewId: viewer.viewId, reason: 'forbidden' }]);

    access.check.mockResolvedValue(true);
    const holder = await controlled();
    access.check.mockResolvedValue(false);
    holder.send('navigate', { controlId: holder.controlId, action: 'reload' });
    await settle();
    expect(holder.session.count('Page.reload')).toBe(0);
    expect(holder.socket.of('browser-live:closed')).toEqual([{ viewId: holder.viewId, reason: 'forbidden' }]);
  });

  it("refuses another viewer's grant", async () => {
    const holder = await controlled();
    const other = await watch();
    other.emitInput([down], holder.controlId);
    other.send('navigate', { controlId: holder.controlId, action: 'reload' });
    other.send('release-control', { controlId: holder.controlId });
    await settle();
    expect([other.session.input, other.session.count('Page.reload')]).toEqual([[], 0]);
    expect(holder.control()).toMatchObject({ holder: 'you' });
    expect(other.control()).toMatchObject({ holder: 'other', controlId: null });
  });
});

describe('one holder per tab', () => {
  it('hands over only on request, tells the first viewer and refuses what it still sends', async () => {
    const first = await controlled();
    const second = await watch();
    expect(second.control()).toMatchObject({ holder: 'other' });
    await second.take();
    expect(second.control()).toMatchObject({ holder: 'other', controlId: null });

    await first.input([down, keydown('Shift', { code: 'ShiftLeft', keyCode: 16 })]);
    const letGo = hold(first.session, 'Input.dispatchMouseEvent');
    second.send('take-control', { takeover: true });
    await settle();
    // The new holder starts only after the tab has the releases of the old one.
    expect(second.control().holder).not.toBe('you');
    letGo.resolve();
    await vi.waitFor(() => expect(second.control().holder).toBe('you'));
    expect(first.control()).toMatchObject({ holder: 'other', controlId: null, ended: 'taken-over' });
    expect(first.types().slice(2)).toEqual(['mouseReleased', 'keyUp']);

    first.emitInput([down, { type: 'text', text: 'late' }]);
    await settle();
    expect(first.session.input).toHaveLength(4);
    expect(first.session.close).not.toHaveBeenCalled();
  });

  it('does not press for a viewer that lost control while its batch ran', async () => {
    const first = await controlled();
    const second = await watch();
    const gate = hold(first.session, 'Page.getLayoutMetrics');
    first.emitInput([down, up]);
    await settle();
    await second.take(true);
    gate.resolve();
    await settle();
    expect(first.session.input).toEqual([]);
  });

  it('frees the tab when control is given back, and tells every viewer', async () => {
    const first = await controlled();
    const second = await watch();
    first.send('release-control', { controlId: first.controlId });
    await settle();
    expect(first.control()).toMatchObject({ holder: 'none', ended: 'released' });
    expect(second.control()).toMatchObject({ holder: 'none', ended: null });
    await second.take();
    expect(second.control()).toMatchObject({ holder: 'you' });
  });

  it('correlates takeSeq only to the requesting viewer outcome and never to unrelated holder broadcasts', async () => {
    const viewerA = await watch();
    const viewerB = await watch();
    const beforeA = viewerA.socket.of('browser-live:control').length;

    // Defer A's authority check for its non-forcing take while B takes and releases the tab.
    const gateA = Promise.withResolvers();
    let deferred = false;
    access.check.mockImplementation(async (socket) => {
      if (!deferred && socket === viewerA.socket) {
        deferred = true;
        return gateA.promise;
      }
      return true;
    });

    viewerA.send('take-control', { takeover: false, takeSeq: 1 });
    await settle();

    viewerB.send('take-control', { takeover: false, takeSeq: 1 });
    await settle();
    const controlB = viewerB.control().controlId;
    expect(viewerB.control()).toMatchObject({ holder: 'you', controlId: controlB, takeSeq: 1 });

    viewerB.send('release-control', { controlId: controlB });
    await settle();

    gateA.resolve(true);
    await vi.waitFor(() => expect(viewerA.socket.of('browser-live:control').slice(beforeA)).toHaveLength(3));

    const eventsA = viewerA.socket.of('browser-live:control').slice(beforeA);
    expect(eventsA).toEqual([
      { viewId: viewerA.viewId, holder: 'other', controlId: null, ended: null },
      { viewId: viewerA.viewId, holder: 'none', controlId: null, ended: null },
      { viewId: viewerA.viewId, holder: 'you', controlId: expect.any(String), ended: null, takeSeq: 1 },
    ]);
    expect('takeSeq' in eventsA[0]).toBe(false);
    expect('takeSeq' in eventsA[1]).toBe(false);

    // A non-forcing take while another viewer holds control gets a correlated denial with its own takeSeq.
    const beforeB = viewerB.socket.of('browser-live:control').length;
    viewerB.send('take-control', { takeover: false, takeSeq: 2 });
    await settle();
    expect(viewerB.socket.of('browser-live:control').slice(beforeB)).toEqual([
      { viewId: viewerB.viewId, holder: 'other', controlId: null, ended: 'released', takeSeq: 2 },
    ]);
  });
});

describe('letting go', () => {
  const HELD = [down, { ...down, button: 'right' }, keydown('Shift', { code: 'ShiftLeft', keyCode: 16 }), keydown('a')];
  const RELEASES = [
    expect.objectContaining({ type: 'mouseReleased', button: 'left', buttons: 2, x: -1, y: -1 }),
    expect.objectContaining({ type: 'mouseReleased', button: 'right', buttons: 0, x: -1, y: -1 }),
    expect.objectContaining({ type: 'keyUp', code: 'KeyA' }),
    expect.objectContaining({ type: 'keyUp', code: 'ShiftLeft' }),
  ];

  it.each([
    ['the connection is lost', (viewer) => viewer.socket.receive('disconnect')],
    ['the view is closed', (viewer) => viewer.send('close')],
    ['the tab closes', (viewer) => viewer.session.event('Inspector.detached', { reason: 'target_closed' })],
    ['control is given back', (viewer) => viewer.send('release-control', { controlId: viewer.controlId })],
    ['the viewer asks for it', (viewer) => viewer.emitInput([{ type: 'release' }])],
    ['the viewer is hidden', (viewer) => viewer.send('pause', { paused: true })],
    ['an event is malformed', (viewer) => viewer.send('input', { controlId: viewer.controlId, seq: 9, events: [{ type: 'up' }] })],
    ['the tab navigates', (viewer) => viewer.send('navigate', { controlId: viewer.controlId, action: 'reload' })],
    ['a navigation fails', (viewer) => {
      navigation.open.mockRejectedValue(new Error('refusing'));
      viewer.send('navigate', { controlId: viewer.controlId, action: 'address', url: 'https://example.com/' });
    }],
  ])('releases each held button and key once when %s', async (_label, lose) => {
    const viewer = await controlled();
    await viewer.input(HELD);
    lose(viewer);
    await settle();
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    viewer.socket.receive('disconnect');
    await settle();
    expect(viewer.session.input.slice(HELD.length)).toEqual(RELEASES);
    expect(viewer.session.close).toHaveBeenCalledTimes(1);
  });

  it('closes the session only after Chrome has the releases, or after a bounded wait', async () => {
    const viewer = await controlled();
    await viewer.input([down]);
    const gate = hold(viewer.session, 'Input.dispatchMouseEvent');
    viewer.socket.receive('disconnect');
    await settle();
    expect(viewer.types()).toEqual(['mousePressed', 'mouseReleased']);
    expect(viewer.session.close).not.toHaveBeenCalled();
    gate.resolve();
    await settle();
    expect(viewer.session.close).toHaveBeenCalledTimes(1);
  });

  it('ends control of a viewer that does not wait for its last batch', async () => {
    const viewer = await controlled();
    viewer.emitInput([down]);
    viewer.emitInput([move(60)]);
    await vi.waitFor(() => expect(viewer.control()).toMatchObject({ holder: 'none', ended: 'failed' }));
    await settle();
    expect(viewer.types().filter((type) => type === 'mousePressed')).toHaveLength(viewer.types().filter((type) => type === 'mouseReleased').length);
  });
});

describe('navigation', () => {
  const navigate = async (viewer, payload) => {
    const before = viewer.socket.of('browser-live:navigated').length;
    viewer.send('navigate', { controlId: viewer.controlId, ...payload });
    await vi.waitFor(() => expect(viewer.socket.of('browser-live:navigated').length).toBeGreaterThan(before));
    return viewer.socket.of('browser-live:navigated').at(-1).code;
  };

  it('steps through the history of the tab and reloads it, without enabling the Page domain', async () => {
    const viewer = await controlled();
    viewer.session.history = { currentIndex: 1, entries: [{ id: 11 }, { id: 12 }] };
    expect(await navigate(viewer, { action: 'forward' })).toBe('NO_HISTORY');
    expect(await navigate(viewer, { action: 'back' })).toBeNull();
    expect(viewer.session.send).toHaveBeenCalledWith('Page.navigateToHistoryEntry', { entryId: 11 });
    expect(await navigate(viewer, { action: 'reload' })).toBeNull();
    expect(viewer.session.count('Page.reload')).toBe(1);
    expect(viewer.session.count('Page.enable')).toBe(0);
  });

  it('opens an address in the same tab behind the checks of a new tab', async () => {
    const viewer = await controlled();
    expect(await navigate(viewer, { action: 'address', url: 'https://example.com/a' })).toBeNull();
    const [targetId, url, { verifyRemoteIp }] = navigation.open.mock.calls[0];
    expect([targetId, url, verifyRemoteIp('93.184.216.34'), verifyRemoteIp('127.0.0.1')]).toEqual([LIVE_TAB.id, 'https://example.com/a', true, false]);

    navigation.open.mockClear();
    for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'http://127.0.0.1/', 'not a url', undefined]) {
      expect(await navigate(viewer, { action: 'address', url })).toBe('UNSAFE_URL');
    }
    lookup.mockResolvedValue({ address: '169.254.169.254', family: 4 });
    expect(await navigate(viewer, { action: 'address', url: 'https://rebind.example/' })).toBe('UNSAFE_URL');
    expect(navigation.open).not.toHaveBeenCalled();

    lookup.mockResolvedValue({ address: '93.184.216.34', family: 4 });
    navigation.open.mockRejectedValue(new Error('refusing to ingest'));
    expect(await navigate(viewer, { action: 'address', url: 'https://example.com/b' })).toBe('NAVIGATION_FAILED');
    expect(viewer.control()).toMatchObject({ holder: 'you' });
  });

  it('drops input while an address opens, so a click meant for the old page does not reach the new one', async () => {
    const viewer = await controlled();
    const gate = Promise.withResolvers();
    navigation.open.mockReturnValue(gate.promise);
    viewer.send('navigate', { controlId: viewer.controlId, action: 'address', url: 'https://example.com/' });
    await settle();
    await viewer.input([down, up]);
    expect(viewer.session.input).toEqual([]);
    gate.resolve();
    await vi.waitFor(() => expect(viewer.socket.of('browser-live:navigated')).toHaveLength(1));
    await viewer.input([down, up]);
    expect(viewer.types()).toEqual(['mousePressed', 'mouseReleased']);
  });
});

it('logs that control started and ended, and never what was typed, pointed at or opened, also when it fails', async () => {
  const SECRET = 'hunter2-secret';
  const logs = ['log', 'warn', 'error'].map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
  const viewer = await controlled();
  const secrets = [
    { type: 'text', text: SECRET }, keydown('q', { code: 'KeyQ' }), { ...down, x: 4242, y: 2424 },
  ];
  await viewer.input(secrets);
  // Chrome's own error can repeat the input.
  const { send } = viewer.session;
  viewer.session.send = vi.fn(async (method, params) => {
    await send(method, params);
    if (method.startsWith('Input.')) throw Object.assign(new Error(`bad ${method} ${JSON.stringify(params)}`), { cdpError: params });
    return {};
  });
  viewer.emitInput(secrets);
  await vi.waitFor(() => expect(viewer.control()).toMatchObject({ holder: 'none', ended: 'failed' }));

  await viewer.take();
  viewer.send('input', { controlId: viewer.controlId, seq: 50, events: [{ type: SECRET, [SECRET]: SECRET, x: 4242 }] });
  await settle();
  expect(viewer.control()).toMatchObject({ holder: 'none', ended: 'failed' });

  await viewer.take();
  navigation.open.mockRejectedValue(new Error(`refused https://example.com/?token=${SECRET}`));
  viewer.send('navigate', { controlId: viewer.controlId, action: 'address', url: `https://example.com/?token=${SECRET}` });
  await vi.waitFor(() => expect(viewer.socket.of('browser-live:navigated')).toHaveLength(1));
  viewer.send('take-control', { takeover: SECRET });
  await settle();

  const lines = logs.flatMap((log) => log.mock.calls.flat());
  expect(lines).toEqual(expect.arrayContaining([
    expect.stringContaining('control started'), expect.stringContaining('control ended'), expect.stringContaining('input failed'),
  ]));
  expect(JSON.stringify([lines, viewer.socket.out])).not.toMatch(/hunter2|4242|2424|KeyQ/);
});
