/**
 * Live view of one PortOS Browser tab.
 *
 * Attaches to the tab over CDP, which stays on loopback, and relays its
 * screencast as JPEG frames to the one socket that asked. Frames are never
 * logged, stored or passed on. `liveInput.js` owns what a viewer sends back.
 *
 * Back pressure: one frame is with the viewer and at most one newer frame
 * waits. Chrome gets its acknowledgement only after the viewer took the frame,
 * so a slow viewer slows the screencast instead of filling a queue.
 */
import { isCdpTab } from '../../lib/cdpOriginMatch.js';
import {
  ackSchema, closeSchema, inputSchema, navigateTabSchema, openSchema, pauseSchema, releaseControlSchema, takeControlSchema,
} from '../../lib/socketContracts/browserLiveSchemas.js';
import { validateSocketData } from '../../lib/socketValidation.js';
import { socketHasCurrentHostControl } from '../authGate.js';
import { listCdpPages, openCdpSession } from './cdpClient.js';
import { createLiveInput } from './liveInput.js';

// Each view costs Chrome a JPEG encode per frame. A new view past the cap ends the oldest.
const MAX_VIEWS = 3;
// A `data:` tab has its whole document in the address.
const MAX_LABEL_LENGTH = 2000;
// Chrome announces no title change, so the tab's title and address are read while a view is open.
const TAB_READ_MS = 1000;
const SCREENCAST = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 };

const FAILURES = {
  TAB_NOT_FOUND: 'This tab is no longer open in PortOS Browser.',
  BROWSER_UNAVAILABLE: 'PortOS Browser is not running or did not answer.',
  LIVE_VIEW_FAILED: 'PortOS could not show this tab.',
};

// One view per socket, oldest first.
const views = new Map();
const liveInput = createLiveInput({
  isAllowed: viewerAllowed,
  watching: (targetId) => [...views.values()].filter((view) => view.attached && view.targetId === targetId),
});

const failure = (code) => Object.assign(new Error(FAILURES[code]), { code });
const label = (value) => String(value ?? '').slice(0, MAX_LABEL_LENGTH);

function endView(view, reason) {
  if (view.closed) return;
  view.closed = true;
  view.pending = null;
  clearInterval(view.tabTimer);
  views.delete(view.socket.id);
  // Chrome stops the screencast with its session. A view still attaching has
  // none yet; openView closes the one it gets. A view in control still has to
  // let go of what it holds in the tab.
  const letGo = liveInput.close(view);
  if (letGo) void letGo.then(() => view.session.close());
  else view.session?.close();
  if (reason) view.socket.emit('browser-live:closed', { viewId: view.id, reason });
}

export function closeLiveViewForSocket(socketId, reason) {
  const view = views.get(socketId);
  if (view) endView(view, reason);
}

// A session can expire while a view sits open without any inbound event, so
// authority is checked again on every tab read and before anything goes out.
async function viewerAllowed(view) {
  const allowed = await socketHasCurrentHostControl(view.socket).catch(() => false);
  if (!allowed) endView(view, 'forbidden');
  return !view.closed;
}

async function emitToViewer(view, event, payload) {
  if (await viewerAllowed(view)) view.socket.emit(event, { viewId: view.id, ...payload });
}

function updateTab(view, changes) {
  if (Object.entries(changes).every(([key, value]) => view.tab[key] === value)) return;
  Object.assign(view.tab, changes);
  if (view.attached) void emitToViewer(view, 'browser-live:state', view.tab);
}

async function readTab(view) {
  if (!await viewerAllowed(view)) return;
  const { targetInfo } = await view.session.send('Target.getTargetInfo');
  updateTab(view, { url: label(targetInfo.url), title: label(targetInfo.title) });
}

function sendPendingFrame(view) {
  if (view.inFlight || !view.pending) return;
  const { data, page, acks } = view.pending;
  view.pending = null;
  view.seq += 1;
  view.inFlight = { seq: view.seq, acks };
  void emitToViewer(view, 'browser-live:frame', { seq: view.seq, mime: 'image/jpeg', data, page });
}

function receiveFrame(view, { data, metadata, sessionId }) {
  if (view.closed || view.paused) return;
  // Chrome drops changes once enough frames are unacknowledged, so what follows may be missing.
  if (view.inFlight) view.behind = true;
  view.pending = {
    data,
    page: { width: metadata.deviceWidth, height: metadata.deviceHeight, top: metadata.offsetTop },
    acks: [...(view.pending?.acks ?? []), sessionId],
  };
  sendPendingFrame(view);
}

// Starting a screencast always delivers the current picture.
function startScreencast(view) {
  view.behind = false;
  return view.session.send('Page.startScreencast', SCREENCAST);
}

const ownView = (socket, viewId) => {
  const view = views.get(socket.id);
  return view?.id === viewId ? view : null;
};

async function openView(socket, data) {
  const input = validateSocketData(openSchema, data, socket, 'browser-live:open');
  if (!input) return;
  closeLiveViewForSocket(socket.id, 'replaced');
  if (views.size >= MAX_VIEWS) endView(views.values().next().value, 'replaced');
  const view = {
    id: input.viewId, targetId: input.targetId, socket, session: null, closed: false, attached: false, paused: false,
    tab: { url: '', title: '', visible: true },
    tabTimer: null, seq: 0, inFlight: null, pending: null, behind: false,
  };
  views.set(socket.id, view);

  const pages = await listCdpPages({ strict: true }).catch(() => { throw failure('BROWSER_UNAVAILABLE'); });
  if (view.closed) return;
  const page = pages.find((entry) => entry.id === input.targetId && isCdpTab(entry));
  if (!page) throw failure('TAB_NOT_FOUND');
  updateTab(view, { url: label(page.url), title: label(page.title) });

  const session = await openCdpSession(page.webSocketDebuggerUrl);
  if (view.closed) {
    session.close();
    return;
  }
  view.session = session;
  session.onClose(() => endView(view, 'browser-closed'));
  session.on('Inspector.detached', ({ reason }) => { if (reason === 'target_closed') endView(view, 'tab-closed'); });
  session.on('Page.screencastFrame', (params) => receiveFrame(view, params));
  session.on('Page.screencastVisibilityChanged', ({ visible }) => updateTab(view, { visible: visible === true }));
  // The Page domain stays disabled: enabling it hands the tab's JavaScript
  // dialogs to this session, which would leave them unanswered.
  // Chrome sends no frames for a hidden tab.
  await session.send('Page.bringToFront');
  await emitToViewer(view, 'browser-live:state', view.tab);
  if (view.closed) return;
  // From here on pauseView controls the screencast, so nothing may be awaited before the start below.
  view.attached = true;
  // A failed read means the session is ending, which ends the view, or Chrome was busy.
  view.tabTimer = setInterval(() => { readTab(view).catch(() => {}); }, TAB_READ_MS);
  void liveInput.tell(view);
  if (!view.paused) await startScreencast(view);
}

async function acknowledgeFrame(socket, data) {
  const input = validateSocketData(ackSchema, data, socket, 'browser-live:ack');
  const view = input && ownView(socket, input.viewId);
  if (!view || view.inFlight?.seq !== input.seq) return;
  for (const sessionId of view.inFlight.acks) view.session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  view.inFlight = null;
  if (view.pending) {
    sendPendingFrame(view);
  } else if (view.behind && !view.paused) {
    // Caught up: the last change may be one Chrome dropped, so ask for the current picture.
    view.session.send('Page.stopScreencast').catch(() => {});
    await startScreencast(view);
  }
}

async function pauseView(socket, data) {
  const input = validateSocketData(pauseSchema, data, socket, 'browser-live:pause');
  const view = input && ownView(socket, input.viewId);
  if (!view || view.paused === input.paused) return;
  view.paused = input.paused;
  view.pending = null;
  // A hidden page gets no release of a key or button from its user.
  if (input.paused) liveInput.letGo(view);
  // openView starts the screencast itself once attached, unless paused.
  if (!view.attached) return;
  if (input.paused) await view.session.send('Page.stopScreencast');
  else await startScreencast(view);
}

async function closeView(socket, data) {
  const input = validateSocketData(closeSchema, data, socket, 'browser-live:close');
  const view = input && ownView(socket, input.viewId);
  if (view) endView(view, 'closed');
}

/**
 * Handles an event of the viewer in control. Not with `validateSocketData`: its answer repeats parts of what was sent
 * and ends the view. A malformed event may have been a release, so it ends control, which lets go of everything.
 */
const controlling = (schema, act) => async (socket, data) => {
  const view = views.get(socket.id);
  const input = schema.safeParse(data);
  if (!view) return;
  if (!input.success) liveInput.fail(view);
  else if (view.id === input.data.viewId) await act(view, input.data);
};

function guard(socket, event, handler) {
  socket.on(event, (data) => {
    handler(socket, data).catch((error) => {
      const view = ownView(socket, data?.viewId);
      // The viewer left or was replaced while this ran; the rejection is its closed session.
      if (!view) return;
      endView(view);
      const code = FAILURES[error?.code] ? error.code : 'LIVE_VIEW_FAILED';
      if (code === 'LIVE_VIEW_FAILED') console.error(`❌ Live browser view failed: ${error?.message}`);
      socket.emit('browser-live:error', { viewId: view.id, code, message: FAILURES[code] });
    });
  });
}

export function registerBrowserLiveHandlers(socket) {
  guard(socket, 'browser-live:open', openView);
  guard(socket, 'browser-live:ack', acknowledgeFrame);
  guard(socket, 'browser-live:pause', pauseView);
  guard(socket, 'browser-live:close', closeView);
  guard(socket, 'browser-live:take-control', controlling(takeControlSchema, liveInput.take));
  guard(socket, 'browser-live:release-control', controlling(releaseControlSchema, (view, { controlId }) => liveInput.release(view, controlId)));
  guard(socket, 'browser-live:input', controlling(inputSchema, liveInput.input));
  guard(socket, 'browser-live:navigate', controlling(navigateTabSchema, liveInput.navigate));
  socket.on('disconnect', () => closeLiveViewForSocket(socket.id));
}
