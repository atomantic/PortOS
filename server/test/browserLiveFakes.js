/**
 * Stand-ins for the live browser view: one tab's CDP session and a viewer's socket, both recording what reaches them.
 */
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

export const LIVE_TAB = { id: 'TAB1', type: 'page', url: 'https://example.com/', title: 'Example', webSocketDebuggerUrl: 'ws://127.0.0.1:1/TAB1' };

/** `sent` names the commands that arrived, `input` holds the input commands with their parameters. */
export function makeLiveSession() {
  const listeners = new Map();
  const closers = [];
  const session = {
    sent: [],
    input: [],
    info: { url: LIVE_TAB.url, title: LIVE_TAB.title },
    viewport: { scale: 1, zoom: 1 },
    history: { currentIndex: 0, entries: [{ id: 1 }] },
    send: vi.fn(async (method, params) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: session.info };
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: session.viewport };
      if (method === 'Page.getNavigationHistory') return session.history;
      session.sent.push(method === 'Page.screencastFrameAck' ? `ack:${params.sessionId}` : method);
      if (method.startsWith('Input.')) session.input.push(JSON.parse(JSON.stringify(params)));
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

export function makeLiveSocket(id) {
  const inbound = new EventEmitter();
  const socket = {
    id, out: [],
    on: (event, fn) => inbound.on(event, fn),
    emit: (event, payload) => socket.out.push([event, structuredClone(payload)]),
    receive: (event, payload) => inbound.emit(event, payload),
    of: (event) => socket.out.filter(([name]) => name === event).map(([, payload]) => payload),
  };
  return socket;
}
