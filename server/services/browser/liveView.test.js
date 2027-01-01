import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cdp = vi.hoisted(() => ({ pages: vi.fn(), open: vi.fn() }));
const access = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('./cdpClient.js', () => ({ listCdpPages: cdp.pages, openCdpSession: cdp.open }));
vi.mock('../authGate.js', () => ({ socketHasCurrentHostControl: access.check }));
import { registerBrowserLiveHandlers } from './liveView.js';

const TAB = { id: 'TAB1', type: 'page', url: 'https://example.com/', title: 'Example', webSocketDebuggerUrl: 'ws://127.0.0.1:1/TAB1' };
const ids = Array.from({ length: 5 }, (_, index) => `00000000-0000-4000-8000-00000000000${index}`);
const SECRET_FRAME = 'U0VDUkVULUZSQU1F';

function makeSession() {
  const listeners = new Map();
  const closers = [];
  const session = {
    sent: [],
    info: { url: TAB.url, title: TAB.title },
    send: vi.fn(async (method, params) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: session.info };
      session.sent.push(method === 'Page.screencastFrameAck' ? `ack:${params.sessionId}` : method);
      return {};
    }),
    on: (method, fn) => listeners.set(method, fn),
    onClose: (fn) => closers.push(fn),
    close: vi.fn(),
    event: (method, params) => listeners.get(method)(params),
    drop: () => closers.forEach((fn) => fn()),
    count: (name) => session.sent.filter((entry) => entry === name).length,
  };
  return session;
}

function makeSocket(id) {
  const inbound = new EventEmitter();
  const socket = {
    id, out: [],
    on: (event, fn) => inbound.on(event, fn),
    emit: (event, payload) => socket.out.push([event, structuredClone(payload)]),
    receive: (event, payload) => inbound.emit(event, payload),
    of: (event) => socket.out.filter(([name]) => name === event).map(([, payload]) => payload),
  };
  registerBrowserLiveHandlers(socket);
  sockets.push(socket);
  return socket;
}

let sockets = [];
let session;
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const nextTabRead = async () => { vi.advanceTimersByTime(1000); await settle(); };
const open = async (socket, viewId = ids[0], targetId = TAB.id) => {
  socket.receive('browser-live:open', { viewId, targetId });
  await settle();
};
const frame = async (target, data, sessionId = 1) => { target.event('Page.screencastFrame', { data, sessionId }); await settle(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  session = makeSession();
  cdp.pages.mockResolvedValue([TAB, { ...TAB, id: 'WORKER1', type: 'service_worker' }]);
  cdp.open.mockImplementation(async () => session);
  access.check.mockResolvedValue(true);
});
afterEach(() => {
  for (const socket of sockets) socket.receive('disconnect');
  sockets = [];
  // Every way a view ends also stops its tab reads.
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('opening', () => {
  it('activates the tab, reports it, then streams frames only to the socket that asked', async () => {
    const socket = makeSocket('one');
    const bystander = makeSocket('two');
    await open(socket);
    expect(session.sent).toEqual(['Page.bringToFront', 'Page.startScreencast']);
    expect(socket.of('browser-live:state')).toEqual([{ viewId: ids[0], url: TAB.url, title: TAB.title, visible: true }]);
    await frame(session, 'A');
    expect(socket.of('browser-live:frame')).toEqual([{ viewId: ids[0], seq: 1, mime: 'image/jpeg', data: 'A' }]);
    expect(bystander.out).toEqual([]);
  });

  it.each([
    ['a tab that is gone', 'GONE', 'TAB_NOT_FOUND'],
    ['a target that is not a tab', 'WORKER1', 'TAB_NOT_FOUND'],
    ['a malformed target id', '../json/new', 'VALIDATION_ERROR'],
  ])('refuses %s without attaching', async (_label, targetId, code) => {
    const socket = makeSocket('one');
    await open(socket, ids[0], targetId);
    expect(cdp.open).not.toHaveBeenCalled();
    expect(socket.of('browser-live:error')).toEqual([expect.objectContaining({ viewId: ids[0], code })]);
  });

  it('reports a browser that does not answer', async () => {
    cdp.pages.mockRejectedValue(new Error('Browser pages unavailable'));
    const socket = makeSocket('one');
    await open(socket);
    expect(socket.of('browser-live:error')).toEqual([expect.objectContaining({ code: 'BROWSER_UNAVAILABLE' })]);
  });

  it('closes the session once when attaching fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    session.send = vi.fn(async () => { throw new Error('CDP Page.bringToFront failed'); });
    const socket = makeSocket('one');
    await open(socket);
    expect(socket.out).toEqual([['browser-live:error', expect.objectContaining({ code: 'LIVE_VIEW_FAILED' })]]);
    socket.receive('disconnect');
    session.drop();
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['disconnects', (socket) => socket.receive('disconnect')],
    ['closes the page', (socket) => socket.receive('browser-live:close', { viewId: ids[0] })],
  ])('closes a session that arrives after the viewer %s', async (_label, leave) => {
    const attach = Promise.withResolvers();
    cdp.open.mockReturnValue(attach.promise);
    const socket = makeSocket('one');
    await open(socket);
    leave(socket);
    attach.resolve(session);
    await settle();
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(session.sent).toEqual([]);
    expect(socket.of('browser-live:state')).toEqual([]);
    expect(socket.of('browser-live:error')).toEqual([]);
  });
});

describe('back pressure', () => {
  it('keeps one frame with the viewer and only the newest waiting, and acknowledges after the viewer does', async () => {
    const socket = makeSocket('one');
    await open(socket);
    for (const [data, id] of [['A', 1], ['B', 2], ['C', 3], ['D', 4]]) await frame(session, data, id);
    expect(socket.of('browser-live:frame').map(({ data }) => data)).toEqual(['A']);
    expect(session.sent.filter((entry) => entry.startsWith('ack:'))).toEqual([]);

    socket.receive('browser-live:ack', { viewId: ids[0], seq: 1 });
    // A repeated acknowledgement must not release a second frame.
    socket.receive('browser-live:ack', { viewId: ids[0], seq: 1 });
    await settle();
    expect(socket.of('browser-live:frame').map(({ data }) => data)).toEqual(['A', 'D']);
    expect(session.sent.filter((entry) => entry.startsWith('ack:'))).toEqual(['ack:1']);

    socket.receive('browser-live:ack', { viewId: ids[0], seq: 2 });
    await settle();
    expect(session.sent.filter((entry) => entry.startsWith('ack:'))).toEqual(['ack:1', 'ack:2', 'ack:3', 'ack:4']);
  });

  it('asks for the current picture once a slow viewer has caught up, and not for one that kept up', async () => {
    const socket = makeSocket('one');
    await open(socket);
    await frame(session, 'A');
    socket.receive('browser-live:ack', { viewId: ids[0], seq: 1 });
    await settle();
    expect(session.count('Page.startScreencast')).toBe(1);

    await frame(session, 'B');
    await frame(session, 'C');
    socket.receive('browser-live:ack', { viewId: ids[0], seq: 2 });
    socket.receive('browser-live:ack', { viewId: ids[0], seq: 3 });
    await settle();
    expect(session.sent.slice(-2)).toEqual(['Page.stopScreencast', 'Page.startScreencast']);
    expect(session.count('Page.startScreencast')).toBe(2);
  });

  it('ignores another socket\'s acknowledgement, pause and close', async () => {
    const socket = makeSocket('one');
    const other = makeSocket('two');
    await open(socket);
    await frame(session, 'A');
    await frame(session, 'B');
    other.receive('browser-live:ack', { viewId: ids[0], seq: 1 });
    other.receive('browser-live:pause', { viewId: ids[0], paused: true });
    other.receive('browser-live:close', { viewId: ids[0] });
    await settle();
    expect(socket.of('browser-live:frame')).toHaveLength(1);
    expect(session.count('Page.stopScreencast')).toBe(0);
    expect(session.close).not.toHaveBeenCalled();
  });
});

describe('while open', () => {
  it('follows the address, title and visibility of the tab', async () => {
    const socket = makeSocket('one');
    await open(socket);
    await nextTabRead();
    expect(socket.of('browser-live:state')).toHaveLength(1);
    session.info = { url: `data:text/html,${'x'.repeat(5000)}`, title: 'Next' };
    await nextTabRead();
    expect(socket.of('browser-live:state').at(-1)).toMatchObject({ title: 'Next', visible: true });
    expect(socket.of('browser-live:state').at(-1).url).toHaveLength(2000);
    session.event('Page.screencastVisibilityChanged', { visible: false });
    await settle();
    expect(socket.of('browser-live:state').at(-1)).toMatchObject({ visible: false });
  });

  it('sends nothing while paused and resumes without activating the tab again', async () => {
    const socket = makeSocket('one');
    await open(socket);
    socket.receive('browser-live:pause', { viewId: ids[0], paused: true });
    await frame(session, 'A');
    expect(session.sent.at(-1)).toBe('Page.stopScreencast');
    expect(socket.of('browser-live:frame')).toEqual([]);
    socket.receive('browser-live:pause', { viewId: ids[0], paused: false });
    await frame(session, 'B');
    expect(session.sent.at(-1)).toBe('Page.startScreencast');
    expect(session.count('Page.bringToFront')).toBe(1);
    expect(socket.of('browser-live:frame')).toHaveLength(1);
  });

  it('starts frames once when the viewer pauses and resumes while the view attaches', async () => {
    const check = Promise.withResolvers();
    access.check.mockReturnValueOnce(check.promise);
    const socket = makeSocket('one');
    await open(socket);
    for (const paused of [true, false]) socket.receive('browser-live:pause', { viewId: ids[0], paused });
    check.resolve(true);
    await settle();
    expect(session.count('Page.startScreencast')).toBe(1);
  });

  it('does not start frames when the viewer paused during the attach', async () => {
    const attach = Promise.withResolvers();
    cdp.open.mockReturnValue(attach.promise);
    const socket = makeSocket('one');
    await open(socket);
    socket.receive('browser-live:pause', { viewId: ids[0], paused: true });
    attach.resolve(session);
    await settle();
    expect(session.count('Page.startScreencast')).toBe(0);
    socket.receive('browser-live:pause', { viewId: ids[0], paused: false });
    await settle();
    expect(session.count('Page.startScreencast')).toBe(1);
  });
});

describe('ending', () => {
  it.each([
    ['the viewer closes it', 'closed', (socket) => socket.receive('browser-live:close', { viewId: ids[0] })],
    ['the viewer disconnects', null, (socket) => socket.receive('disconnect')],
    ['the tab closes', 'tab-closed', () => session.event('Inspector.detached', { reason: 'target_closed' })],
    ['the browser stops', 'browser-closed', () => session.drop()],
  ])('ends exactly once when %s', async (_label, reason, end) => {
    const socket = makeSocket('one');
    await open(socket);
    end(socket);
    // Every later end signal finds the view already gone.
    session.drop();
    socket.receive('browser-live:close', { viewId: ids[0] });
    socket.receive('disconnect');
    await frame(session, 'LATE');
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.of('browser-live:closed')).toEqual(reason ? [{ viewId: ids[0], reason }] : []);
    expect(socket.of('browser-live:frame')).toEqual([]);
  });

  it('replaces this socket\'s view, and the oldest view once the cap is reached', async () => {
    const opened = [];
    cdp.open.mockImplementation(async () => { opened.push(makeSession()); return opened.at(-1); });
    const first = makeSocket('one');
    await open(first, ids[0]);
    await open(first, ids[1]);
    expect(first.of('browser-live:closed')).toEqual([{ viewId: ids[0], reason: 'replaced' }]);
    await open(makeSocket('two'), ids[2]);
    await open(makeSocket('three'), ids[3]);
    expect(opened.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 0, 0]);
    await open(makeSocket('four'), ids[4]);
    expect(first.of('browser-live:closed').at(-1)).toEqual({ viewId: ids[1], reason: 'replaced' });
    expect(opened.map(({ close }) => close.mock.calls.length)).toEqual([1, 1, 0, 0, 0]);
  });

  it.each([
    ['a frame', () => session.event('Page.screencastFrame', { data: SECRET_FRAME, sessionId: 1 })],
    ['a new address', () => { session.info = { url: 'https://example.com/private', title: 'Private' }; return nextTabRead(); }],
    ['anything for an idle tab', () => nextTabRead()],
  ])('ends instead of sending %s once the socket has lost host control', async (_label, change) => {
    const socket = makeSocket('one');
    await open(socket);
    const before = socket.out.length;
    access.check.mockResolvedValue(false);
    await change();
    await settle();
    expect(socket.out.slice(before)).toEqual([['browser-live:closed', { viewId: ids[0], reason: 'forbidden' }]]);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('never logs frame data, also when a command fails', async () => {
    const logs = ['log', 'warn', 'error'].map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const socket = makeSocket('one');
    await open(socket);
    await frame(session, SECRET_FRAME);
    session.send = vi.fn(async (method) => { throw new Error(`CDP ${method} failed`); });
    socket.receive('browser-live:pause', { viewId: ids[0], paused: true });
    await settle();
    const error = socket.of('browser-live:error')[0];
    expect(error).toMatchObject({ viewId: ids[0], code: 'LIVE_VIEW_FAILED' });
    expect(JSON.stringify([error, ...logs.map((log) => log.mock.calls)])).not.toContain(SECRET_FRAME);
  });
});
