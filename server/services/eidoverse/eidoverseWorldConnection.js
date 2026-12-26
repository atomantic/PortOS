/** Eidoverse world transport, resident presence, verb pacing, and retired-owner cleanup. */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { WebSocket } from 'ws';
import { createMutex } from '../../lib/asyncMutex.js';
import { createEidoverseSceneView, updateEidoverseSceneView } from '../../lib/eidoverse/eidoverseSceneInspection.js';
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
import { ServerError } from '../../lib/errorHandler.js';
import { EIDOVERSE_PORT, getEidoverseStatus } from './eidoverse.js';
import { adoptV4Snapshot, ingestV4Log, V4_HELLO, v4Component, v4StateError } from './eidoverseWorldV4Replica.js';
import { viewV4Entity } from './eidoverseWorldV4Projection.js';
import {
  assertConfigRevision,
  clone,
  ensureEidoverseWorldConfig as ensureConfigWithPresence,
  ensureEidoverseWorldConfigWithRevision as ensureConfigWithRevisionAndPresence,
  loadState,
  mutateState,
  readEidoverseWorldConfig as readConfigWithPresence,
  RETIRED_OWNER_MAX_ATTEMPTS,
  roleFromSnapshot,
  safeText,
  validRole,
} from './eidoverseWorldState.js';

// Eidoverse admits 12 authored verbs per four seconds. Stay just below that
// public protocol limit so large first-run reconciliations remain reliable.
export const PROJECTION_VERB_INTERVAL_MS = 350;
// Lock hierarchy: { projectionLock, guestLock } -> connectionLock -> { stateLock, pacing.lock }.
export const projectionLock = createMutex();
export const connectionLock = createMutex();
let cosPresence = null;

export const getCosPresence = () => cosPresence;
export const readEidoverseWorldConfig = (self) => readConfigWithPresence(self, getCosPresence);

export async function ensureEidoverseWorldConfig() {
  return ensureConfigWithPresence(getCosPresence);
}

export async function ensureEidoverseWorldConfigWithRevision() {
  return ensureConfigWithRevisionAndPresence(getCosPresence);
}

function abortError(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException(String(signal?.reason || 'The Eidoverse operation was canceled.'), 'AbortError');
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

export function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function abortableDelay(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveWorldWsUrl() {
  const configured = typeof process.env.EIDOVERSE_WS_URL === 'string' ? process.env.EIDOVERSE_WS_URL.trim() : '';
  return configured || `ws://127.0.0.1:${EIDOVERSE_PORT}/ws`;
}

function asConnectionError(error, fallback = 'Eidoverse Worlds is unavailable.') {
  if (error instanceof ServerError) return error;
  return new ServerError(`${fallback} ${error?.message || ''}`.trim(), {
    status: 503,
    code: 'EIDOVERSE_WORLD_UNAVAILABLE',
  });
}

function protocolMismatch(version) {
  const required = Number.isSafeInteger(version) && version > 0 ? `world-log protocol v${version}` : 'a world protocol or feature this PortOS version does not support';
  return new ServerError(
    `Eidoverse is running and requires ${required}. This PortOS version cannot connect to the world for projection or agent presence. Update PortOS when support is available; restarting Eidoverse or reloading the world will not help.`,
    { status: 409, code: 'EIDOVERSE_WORLD_PROTOCOL_MISMATCH' },
  );
}

export function getWorldV4AgentToken(world) {
  return readEidoverseResidentCredential('agent', process.env, undefined, world);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

function v4Join(url, world) {
  const agentToken = getWorldV4AgentToken(world);
  if (!agentToken) {
    throw new ServerError('PortOS is missing the server-side Eidoverse agent credential for its resident. Your browser sign-in is separate.', {
      status: 409, code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED',
    });
  }
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'wss:' && !LOOPBACK_HOSTS.has(endpoint.hostname)) {
    throw new ServerError('Eidoverse agent credentials require a loopback or secure WebSocket.', {
      status: 409, code: 'EIDOVERSE_WORLD_ENROLLMENT_TRANSPORT',
    });
  }
  const token = readEidoverseResidentCredential('join');
  return { agentToken, ...(token ? { token } : {}), hello: V4_HELLO, replica: true };
}

/** Join as a typed-name account (the managed runtime's TRUST_NAMES): the
 * same identity the PortOS Eidoverse page gives the human's browser. It
 * carries no secret; a runtime without TRUST_NAMES admits it as a guest,
 * which the snapshot's `yourRights.guest` reports. */
function v4NameJoin(name) {
  const token = readEidoverseResidentCredential('join');
  return { id: name, account: name, ...(token ? { token } : {}), hello: V4_HELLO, replica: true };
}

/** Actor ids of embodied people present, from the snapshot and later
 * arrive/leave broadcasts (leave names only the in-world id). */
export function trackPresence(present, message) {
  if (message?.type === 'snapshot') {
    present.clear();
    for (const person of Array.isArray(message.present) ? message.present : []) {
      if (typeof person?.actorId === 'string' && typeof person.id === 'string') present.set(person.id, person.actorId);
    }
  } else if (message?.type === 'arrive' && typeof message.actorId === 'string' && typeof message.id === 'string') {
    present.set(message.id, message.actorId);
  } else if (message?.type === 'leave' && typeof message.id === 'string') {
    present.delete(message.id);
  }
}

export function createWorldConnection({ world, id, avatar, agent = true, guest = false, onClosed = null, v4 = false, spectate = false, asName = false }) {
  const url = resolveWorldWsUrl();
  const v4Fields = !v4 ? null : asName ? v4NameJoin(id) : v4Join(url, world);
  const socket = new WebSocket(url);
  const present = new Map();
  let closed = false;
  let failure = null;
  let openSettled = false;
  let snapshotSettled = false;
  let snapshotValue = null;
  let sceneView = createEidoverseSceneView(null);
  const occupiedIdentities = new Set();
  let closeTimer = null;
  let openTimer = null;
  let snapshotTimer = null;
  let closeResolver = null;
  const queueMessage = createFileWriteQueue();
  let replica = null;
  let requestId = 0;
  const pendingVerbs = [];
  const chat = [];
  let chatCursor = -1;

  const cleanupPending = (pending) => {
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.onAbort);
  };

  let resolveOpen;
  let rejectOpen;
  const openPromise = new Promise((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });

  let resolveSnapshot;
  let rejectSnapshot;
  const snapshotPromise = new Promise((resolve, reject) => {
    resolveSnapshot = resolve;
    rejectSnapshot = reject;
  });
  // Opening can fail before a caller reaches the snapshot await, or after
  // cancellation detaches it. Own both rejections for the connection lifetime;
  // callers still await the original promises and receive the same errors.
  openPromise.catch(() => {});
  snapshotPromise.catch(() => {});

  const settleOpen = (error = null) => {
    if (openSettled) return;
    openSettled = true;
    if (error) rejectOpen(error);
    else resolveOpen();
  };

  const settleSnapshot = (value, error = null) => {
    if (snapshotSettled) return;
    snapshotSettled = true;
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
    if (error) rejectSnapshot(error);
    else {
      snapshotValue = value;
      resolveSnapshot(value);
    }
  };

  const rejectPending = (error) => {
    while (pendingVerbs.length) {
      const pending = pendingVerbs.shift();
      cleanupPending(pending);
      pending.reject(error);
    }
  };

  const fail = (error, fallback) => {
    const normalized = asConnectionError(error, fallback);
    failure ||= normalized;
    sceneView.availability = 'unavailable';
    settleOpen(failure);
    settleSnapshot(null, failure);
    rejectPending(failure);
    return failure;
  };

  const isOpen = () => !failure && !closed && socket.readyState === WebSocket.OPEN;
  const assertOpen = () => {
    if (!isOpen()) throw failure || asConnectionError(new Error('socket is not open'));
  };

  const finishClose = () => {
    clearTimeout(closeTimer);
    closeTimer = null;
    if (closeResolver) {
      const resolve = closeResolver;
      closeResolver = null;
      resolve();
    }
  };

  function rememberSay(seq, actor, text) {
    if (!Number.isSafeInteger(seq) || typeof actor !== 'string' || typeof text !== 'string') return;
    chatCursor = Math.max(chatCursor, seq);
    chat.push({ seq, actor: actor.slice(0, 64), text: text.slice(0, 2000) });
    if (chat.length > 100) chat.shift();
  }

  function handleReply(message) {
    const index = pendingVerbs.findIndex((pending) => pending.requestId === message.id);
    if (index === -1) return;
    const pending = pendingVerbs[index];
    if (message.verb !== pending.verb) throw v4StateError();
    pendingVerbs.splice(index, 1);
    cleanupPending(pending);
    const { reply } = message;
    if (message.ok === true && reply?.ok === true && reply.txn === 'committed'
      && (pending.verb === 'inspect' || (Number.isSafeInteger(reply.seq) && reply.seq > pending.startSeq))) {
      pending.resolve(reply);
      return;
    }
    const code = /^[a-z0-9-]{1,50}$/.test(reply?.refused?.code) ? reply.refused.code : 'unknown';
    const ambiguous = reply?.txn === 'ambiguous' || message.ok === true;
    pending.reject(new ServerError(`Eidoverse ${pending.verb} ${ambiguous ? 'has an uncertain outcome' : `was refused (${code})`}.`, {
      status: ambiguous ? 503 : 409,
      code: ambiguous ? 'EIDOVERSE_WORLD_WRITE_AMBIGUOUS' : 'EIDOVERSE_WORLD_VERB_REJECTED',
    }));
    if (ambiguous) socket.terminate();
  }

  const handleMessage = (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      if (v4) throw v4StateError();
      sceneView.availability = 'incomplete';
      return;
    }

    if (message?.type === 'refused' && ['update-required', 'unsupported-feature'].includes(message.code)) {
      const version = message.need?.dialect === V4_HELLO.dialect ? message.need.v : undefined;
      const needsEnrollment = !v4 && message.code === 'update-required' && version === V4_HELLO.v;
      fail(needsEnrollment ? new ServerError('Eidoverse Worlds requires the v4 enrolled connection.', {
        status: 409, code: 'EIDOVERSE_WORLD_V4_REQUIRED',
      }) : protocolMismatch(version));
      socket.terminate();
      return;
    }
    if (v4) {
      trackPresence(present, message);
      if (message?.type === 'snapshot') {
        replica = adoptV4Snapshot(message, world, replica);
        const snapshot = { actor: replica.actor, you: message.you, yourRights: message.yourRights };
        snapshotValue = snapshot;
        settleSnapshot(snapshot);
      } else if (message?.type === 'log') ingestV4Log(replica, message, rememberSay);
      else if (message?.type === 'reply') handleReply(message);
      else if (message?.type === 'your-rights' && snapshotValue) snapshotValue.yourRights = message.rights;
      else if (['error', 'refused'].includes(message?.type)) {
        fail(new ServerError('Eidoverse refused the v4 session.', {
          status: 409, code: 'EIDOVERSE_WORLD_V4_SESSION_REFUSED',
        }));
        socket.terminate();
      }
      return;
    }

    if (message?.type === 'snapshot') {
      sceneView = createEidoverseSceneView(message);
      for (const key of [...Object.keys(message.state?.roles || {}), ...Object.keys(message.state?.entities || {})]) occupiedIdentities.add(key);
      settleSnapshot(message);
      return;
    }
    if (message?.type === 'world-reset') sceneView.availability = 'incomplete';
    if (message?.type === 'log') updateEidoverseSceneView(sceneView, message.entry);
    if (message?.type === 'error') {
      const error = new ServerError(String(message.error || 'Eidoverse rejected the request.'), {
        status: 409,
        code: 'EIDOVERSE_WORLD_VERB_REJECTED',
      });
      if (snapshotValue) rejectPending(error);
      else fail(error);
      return;
    }
    if (message?.type === 'log' && message.entry) {
      // Grants and arrivals after the initial snapshot also reserve their names.
      if (typeof message.entry.actor === 'string') occupiedIdentities.add(message.entry.actor);
      if (typeof message.entry.args?.id === 'string') occupiedIdentities.add(message.entry.args.id);
    }
    if (message?.type === 'log' && message.entry?.verb === 'say') {
      const entry = message.entry;
      rememberSay(entry.seq, String(entry.actor), entry.args?.text);
    }
    if (message?.type !== 'log' || !message.entry || !pendingVerbs.length) return;
    const pending = pendingVerbs[0];
    if (message.entry.actor !== id || message.entry.verb !== pending.verb) return;
    pendingVerbs.shift();
    cleanupPending(pending);
    pending.resolve(message.entry);
  };

  const subscribe = socket.on.bind(socket);

  subscribe('open', () => {
    clearTimeout(openTimer);
    settleOpen();
    snapshotTimer = setTimeout(() => {
      fail(new Error('snapshot timeout'), 'Eidoverse Worlds did not send a snapshot in time.');
      socket.terminate();
    }, 10000);
    const join = v4 ? { type: 'join', world, avatar, ...v4Fields, ...(spectate ? { spectate: true } : {}) } : {
      type: 'join',
      world,
      id,
      agent,
      avatar,
      ...(guest ? { guest: true } : {}),
    };
    socket.send(JSON.stringify(join), (error) => {
      if (error) fail(error, 'Eidoverse Worlds rejected the join connection.');
    });
  });

  subscribe('message', (raw) => {
    void queueMessage(() => {
      try {
        handleMessage(raw);
      } catch (error) {
        if (v4) {
          fail(error);
          socket.terminate();
          return;
        }
        console.error(`❌ Eidoverse world message handling failed: ${error.message}`);
      }
    });
  });

  subscribe('error', (error) => {
    fail(error, 'Eidoverse Worlds could not be reached.');
  });

  subscribe('close', (code, reason) => {
    closed = true;
    clearTimeout(openTimer);
    if (!failure && code === 4005 && ['update-required', 'unsupported-feature', "this client doesn't fold the log"].includes(String(reason))) {
      fail(protocolMismatch());
    } else if (!failure) {
      const closeReason = safeText(String(reason ?? ''));
      // ws uses 1005 when the peer sends a close frame without a status code.
      const closeCode = Number.isInteger(code) && code !== 1005 ? `Code ${code}` : '';
      const details = [closeCode, closeReason].filter(Boolean).join(': ');
      fail(details ? new Error(details) : null, 'Eidoverse World connection closed.');
    }
    finishClose();
    onClosed?.();
  });

  openTimer = setTimeout(() => {
    fail(new Error('connection timeout'), 'Eidoverse Worlds did not accept the connection in time.');
    socket.terminate();
  }, 8000);

  const waitForSnapshot = async ({ signal } = {}) => {
    await waitWithSignal(openPromise, signal);
    return waitWithSignal(snapshotPromise, signal);
  };

  const send = async (verb, args, { signal } = {}) => {
    if (v4) await waitForSnapshot({ signal });
    else await waitWithSignal(openPromise, signal);
    throwIfAborted(signal);
    assertOpen();
    return new Promise((resolve, reject) => {
      const pending = {
        verb,
        requestId: v4 ? ++requestId : null,
        startSeq: v4 ? replica.seq : null,
        resolve,
        reject,
        signal,
        onAbort: null,
        timer: setTimeout(() => {
          const index = pendingVerbs.indexOf(pending);
          if (index >= 0) pendingVerbs.splice(index, 1);
          cleanupPending(pending);
          reject(new ServerError(`Eidoverse did not acknowledge the ${verb} operation.`, {
            status: 504,
            code: 'EIDOVERSE_WORLD_ACK_TIMEOUT',
          }));
          socket.terminate();
        }, 10000),
      };
      if (signal) {
        pending.onAbort = () => {
          const index = pendingVerbs.indexOf(pending);
          if (index >= 0) pendingVerbs.splice(index, 1);
          cleanupPending(pending);
          reject(abortError(signal));
          socket.terminate();
        };
        signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      pendingVerbs.push(pending);
      if (signal?.aborted) {
        pending.onAbort();
        return;
      }
      const message = v4 ? { type: 'request', id: pending.requestId, verb, args } : { type: 'verb', verb, args };
      socket.send(JSON.stringify(message), (error) => {
        if (!error) return;
        const index = pendingVerbs.indexOf(pending);
        if (index >= 0) pendingVerbs.splice(index, 1);
        cleanupPending(pending);
        reject(asConnectionError(error, 'Eidoverse Worlds could not receive the operation.'));
        socket.terminate();
      });
    });
  };

  const sendVerb = async (verb, args, options) => {
    if (v4 && verb !== 'say') {
      throw new ServerError('This PortOS world operation has no v4 mapping.', {
        status: 409, code: 'EIDOVERSE_WORLD_V4_VERB_UNSUPPORTED',
      });
    }
    if (!v4) return send(verb, args, options);
    await waitForSnapshot(options);
    if (!v4Component(replica, '@world', `roles:${replica.actor}`)?.role) throw v4GrantRequired();
    const reply = await send(verb, args, options);
    if (!chat.some((message) => message.seq === reply.seq && message.actor === replica.actor && message.text === args.text)) {
      socket.terminate();
      throw v4StateError();
    }
    return reply;
  };

  const sendPose = (pose) => {
    if (closed || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ type: 'pose', pose }));
    return true;
  };

  const close = () => {
    if (closed || socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      closeResolver = resolve;
      closeTimer = setTimeout(() => {
        socket.terminate();
        finishClose();
      }, 1500);
      socket.close();
    });
  };

  return Object.freeze({
    id,
    world,
    v4,
    request: v4 ? send : undefined,
    getReplica: v4 ? () => {
      if (!replica || closed || failure || socket.readyState !== WebSocket.OPEN) throw v4StateError();
      return replica;
    } : undefined,
    waitForSnapshot,
    sendVerb,
    sendPose,
    close,
    isOpen,
    assertOpen,
    getSnapshot: () => snapshotValue,
    getSceneView: async () => {
      await queueMessage.idle();
      if (v4 && replica && !closed && !failure) {
        const entities = Object.fromEntries([...replica.entities]
          .filter(([entityId]) => entityId !== '@world')
          .map(([entityId, entity]) => [entityId, viewV4Entity(entity.components)]));
        return createEidoverseSceneView({ state: { entities }, throughSeq: replica.seq, entries: [] });
      }
      return structuredClone({ ...sceneView,
        availability: closed || failure || socket.readyState !== WebSocket.OPEN ? 'unavailable' : sceneView.availability });
    },
    hasIdentity: (name) => occupiedIdentities.has(name),
    hasPresentActor: (actorId) => [...present.values()].includes(actorId),
    readChat: (after = -1) => {
      const unread = chat.filter((entry) => entry.seq > after);
      const messages = [];
      for (const entry of unread.slice(0, 20)) {
        // Preserve a usable cursor inside the Mind's 4KB tool-result budget.
        // Even heavily escaped text gets one bounded, explicitly clipped row.
        const row = JSON.stringify(entry).length > 3000
          ? { ...entry, text: entry.text.slice(0, 400), textTruncated: true } : entry;
        if (JSON.stringify([...messages, row]).length > 3000) break;
        messages.push(row);
      }
      return { messages, cursor: messages.at(-1)?.seq ?? Math.max(after, chatCursor),
        hasMore: messages.length < unread.length, truncated: chat.length === 100 && after < chat[0].seq };
    },
    chatSummary: () => ({ cursor: chatCursor, retained: chat.length }),
  });
}

export function presenceSummary(presence = cosPresence) {
  const snapshot = presence?.connection?.getSnapshot() || presence?.snapshot;
  return {
    connected: Boolean(presence?.connection?.isOpen()),
    id: (presence?.connection?.v4 && snapshot?.you) || presence?.connection?.id || null,
    world: presence?.connection?.world || null,
    role: snapshot?.yourRights?.role || null,
    gen: snapshot?.yourRights?.gen === true,
    joinedAt: presence?.joinedAt || null,
  };
}

function v4GrantRequired() {
  return new ServerError('Grant the enrolled PortOS resident access in Eidoverse before connecting it.', {
    status: 409, code: 'EIDOVERSE_WORLD_GRANT_REQUIRED',
  });
}

/**
 * Make the configured human an Owner beside the resident. Their identity is
 * the typed-name account the PortOS Eidoverse page gives their browser; a
 * spectator join as that name reads its actor id without taking over an open
 * world tab. A guest answer (a runtime without TRUST_NAMES) is never granted.
 */
export async function grantHumanOwner(connection, config, {
  signal, connect = createWorldConnection,
  component = (actor) => v4Component(connection.getReplica(), '@world', `roles:${actor}`),
} = {}) {
  const name = config.human?.name;
  if (!name || name === config.cos?.id) return 'skipped';
  const probe = connect({ world: config.world, id: name, avatar: config.human.avatar, v4: true, asName: true, spectate: true });
  // The replica refuses a guest's view, which is the answer without TRUST_NAMES.
  const snapshot = await probe.waitForSnapshot({ signal }).catch((error) => {
    if (error?.code === 'EIDOVERSE_WORLD_REPLICA_INCOMPLETE' && !signal?.aborted) return null;
    throw error;
  }).finally(() => probe.close());
  const actor = snapshot?.actor;
  if (!snapshot?.yourRights || snapshot.yourRights.guest === true || typeof actor !== 'string'
    || actor === connection.getReplica().actor) return 'skipped';
  const current = component(actor);
  if (current?.role === 'owner') return 'already';
  // Owner grants never expire; keep any note or exceptions, drop `until`.
  const { until: _until, ...kept } = current ?? {};
  await connection.request('set', { id: '@world', component: `roles:${actor}`, value: { ...kept, role: 'owner' } }, { signal });
  console.log('👑 Eidoverse resident granted the PortOS human Owner');
  return 'granted';
}

function activateCosPresence(connection, snapshot, pacing, signal) {
  throwIfAborted(signal);
  connection.assertOpen();
  cosPresence = { connection, snapshot, pacing, joinedAt: new Date().toISOString() };
  return cosPresence;
}

async function openV4Presence(config, { signal, pacing }) {
  const options = { world: config.world, id: config.cos.id, avatar: config.cos.avatar, v4: true };
  const spectator = createWorldConnection({ ...options, spectate: true });
  const readGrant = (connection, snapshot) => {
    connection.assertOpen();
    const role = v4Component(connection.getReplica(), '@world', `roles:${snapshot.actor}`)?.role;
    if (!role || snapshot.yourRights.role !== role) throw v4GrantRequired();
    return role;
  };
  const inspected = await spectator.waitForSnapshot({ signal }).then((snapshot) => {
    readGrant(spectator, snapshot);
    return { actor: snapshot.actor, world: spectator.getReplica().world };
  }).finally(() => spectator.close());
  const connection = createWorldConnection({
    ...options,
    onClosed: () => { if (cosPresence?.connection === connection) cosPresence = null; },
  });
  try {
    const snapshot = await connection.waitForSnapshot({ signal });
    const role = readGrant(connection, snapshot);
    if (snapshot.actor !== inspected.actor || connection.getReplica().world !== inspected.world) throw v4StateError();
    let humanRole = null;
    if (role === 'owner') {
      // A failed human grant must not cost the resident its presence; the next presence open retries.
      humanRole = await grantHumanOwner(connection, config, { signal }).then(
        (outcome) => (outcome === 'skipped' ? null : 'owner'),
        (error) => {
          if (signal?.aborted) throw error;
          console.log(`⏭️ Eidoverse human Owner grant skipped: ${error.message}`);
          return null;
        },
      );
    }
    await rememberObservedRoles({ humanRole, cosRole: role === 'member' ? 'visitor' : role });
    return activateCosPresence(connection, snapshot, pacing, signal);
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export async function assertInstalled() {
  const setup = await getEidoverseStatus();
  if (setup.installed) return setup;
  throw new ServerError('Install and start Eidoverse Worlds before using the PortOS world projection.', {
    status: 409,
    code: 'EIDOVERSE_NOT_INSTALLED',
  });
}

export async function closeCosPresenceUnlocked() {
  const current = cosPresence;
  cosPresence = null;
  if (current?.connection) await current.connection.close();
}

export async function closeCosPresenceInternal() {
  return connectionLock(() => closeCosPresenceUnlocked());
}
async function rememberObservedRoles({ humanRole, cosRole }) {
  return mutateState((state) => {
    if (humanRole !== undefined) state.human.role = validRole(humanRole);
    if (cosRole !== undefined) state.cos.role = validRole(cosRole);
    return state;
  });
}

async function forgetRetiredOwners(targets) {
  if (!targets.length) return;
  const revoked = new Set(targets.map((entry) => `${entry.world}\0${entry.id}`));
  await mutateState((current) => {
    current.ownership.retired = current.ownership.retired.filter((entry) => (
      !revoked.has(`${entry.world}\0${entry.id}`)
    ));
    return current;
  });
}

async function recordRetiredOwnerCleanupFailures(failures) {
  if (!failures.length) {
    const state = await loadState();
    if (!state.reconciliation.retiredOwnerCleanup && !state.migrationReport?.retiredOwnerCleanup) return;
    await mutateState((current) => {
      delete current.reconciliation.retiredOwnerCleanup;
      if (current.migrationReport) delete current.migrationReport.retiredOwnerCleanup;
      return current;
    });
    return;
  }
  const failuresByOwner = new Map(failures.map(({ target, error }) => [
    `${target.world}\0${target.id}`,
    { target, error },
  ]));
  const report = await mutateState((state) => {
    let retryingCount = 0;
    let droppedCount = 0;
    state.ownership.retired = state.ownership.retired.flatMap((entry) => {
      const failure = failuresByOwner.get(`${entry.world}\0${entry.id}`);
      if (!failure) return [entry];
      const attempts = (entry.attempts || failure.target.attempts || 0) + 1;
      if (attempts >= RETIRED_OWNER_MAX_ATTEMPTS) {
        droppedCount += 1;
        return [];
      }
      retryingCount += 1;
      return [{ ...entry, attempts }];
    });
    const nextReport = {
      status: 'partial',
      failedCount: failuresByOwner.size,
      retryingCount,
      droppedCount,
      maxAttempts: RETIRED_OWNER_MAX_ATTEMPTS,
      codes: [...new Set([...failuresByOwner.values()].map(({ error }) => (
        safeText(error?.code, 'EIDOVERSE_OWNER_HANDOFF_FAILED', 80)
      )))].slice(0, 8),
      at: new Date().toISOString(),
    };
    state.reconciliation.retiredOwnerCleanup = nextReport;
    if (state.migrationReport) state.migrationReport.retiredOwnerCleanup = clone(nextReport);
    return nextReport;
  });
  console.warn(`⚠️ Eidoverse skipped ${report.failedCount} retired-owner cleanup operation(s); projection will continue`);
}

async function demoteRetiredOwners(connection, targets, {
  signal,
  pacing = createVerbPacing(),
  verbIntervalMs = PROJECTION_VERB_INTERVAL_MS,
} = {}) {
  const ordered = [...targets].sort((left, right) => (
    Number(left.id === connection.id) - Number(right.id === connection.id)
  ));
  const failures = [];
  const succeeded = [];
  for (const target of ordered) {
    await sendPacedVerb(connection, 'grant', { id: target.id, role: 'visitor' }, {
      signal,
      pacing,
      verbIntervalMs,
    }).then(
      () => succeeded.push(target),
      (error) => {
        if (signal?.aborted) throw error;
        failures.push({ target, error });
      },
    );
  }
  await forgetRetiredOwners(succeeded);
  return failures;
}

async function revokeRetiredOwners(connection, config, {
  signal,
  pacing = createVerbPacing(),
  verbIntervalMs = PROJECTION_VERB_INTERVAL_MS,
} = {}) {
  const state = await loadState();
  const targets = state.ownership.retired.filter((entry) => (
    entry.world !== config.world
    || (entry.id !== config.human.id && entry.id !== config.cos.id)
  ));
  if (!targets.length) {
    await recordRetiredOwnerCleanupFailures([]);
    return [];
  }
  const failures = [];

  const currentWorldTargets = targets.filter((entry) => entry.world === config.world);
  if (currentWorldTargets.length) {
    failures.push(...await demoteRetiredOwners(connection, currentWorldTargets, {
      signal,
      pacing,
      verbIntervalMs,
    }));
  }

  const priorWorldGroups = new Map();
  for (const target of targets.filter((entry) => entry.world !== config.world)) {
    const actorId = target.actorId || config.cos.id;
    const actorAvatar = target.actorAvatar || config.cos.avatar;
    const key = `${target.world}\0${actorId}\0${actorAvatar}`;
    const group = priorWorldGroups.get(key) || {
      world: target.world,
      actorId,
      actorAvatar,
      targets: [],
    };
    group.targets.push(target);
    priorWorldGroups.set(key, group);
  }

  for (const group of priorWorldGroups.values()) {
    throwIfAborted(signal);
    const priorConnection = createWorldConnection({
      world: group.world,
      id: group.actorId,
      avatar: group.actorAvatar,
      agent: true,
    });
    await priorConnection.waitForSnapshot({ signal }).then(async (snapshot) => {
      const actorRole = snapshot?.yourRights?.role || roleFromSnapshot(snapshot, group.actorId);
      if (actorRole !== 'owner') {
        const error = new ServerError('PortOS could not retire a previous Eidoverse owner identity.', {
          status: 409,
          code: 'EIDOVERSE_OWNER_HANDOFF_FAILED',
        });
        failures.push(...group.targets.map((target) => ({ target, error })));
        return;
      }
      failures.push(...await demoteRetiredOwners(priorConnection, group.targets, { signal, verbIntervalMs }));
    }, async (error) => {
      if (signal?.aborted) throw error;
      const connectionError = asConnectionError(error, 'PortOS could not inspect a previous Eidoverse world.');
      failures.push(...group.targets.map((target) => ({ target, error: connectionError })));
    }).finally(() => priorConnection.close());
  }

  await recordRetiredOwnerCleanupFailures(failures);
  return targets;
}

/**
 * Join as the configured human before the CoS connection. This makes the
 * install's known human identity the first embodied joiner when a world is
 * created, so the world grants that identity ownership rather than allowing a
 * scheduled CoS projection to claim ownership by accident. If the human is an
 * owner, persist the CoS owner role through Eidoverse's own grant verb. The
 * projection manages terrain, sky, and role handoff, which are owner-only in
 * Eidoverse; this authority is separately default-off in PortOS.
 * The connection is intentionally short-lived; the browser performs the live
 * user session with the same durable id from the URL query parameters.
 */
async function seedHumanRoleAndCosGrant(config, { signal, verbIntervalMs } = {}) {
  throwIfAborted(signal);
  const pacing = createVerbPacing();
  let connection;
  connection = createWorldConnection({
    world: config.world,
    id: config.human.id,
    avatar: config.human.avatar,
    agent: false,
  });
  return connection.waitForSnapshot({ signal }).then(async (snapshot) => {
    const humanRole = snapshot?.yourRights?.role || roleFromSnapshot(snapshot, config.human.id);
    let cosRole = roleFromSnapshot(snapshot, config.cos.id);
    if (config.human.id !== config.cos.id
      && humanRole === 'owner'
      && cosRole !== 'owner') {
      await sendPacedVerb(connection, 'grant', { id: config.cos.id, role: 'owner' }, {
        signal,
        pacing,
        verbIntervalMs,
      });
      cosRole = 'owner';
    }
    return { humanRole, cosRole };
  }).then((roles) => connection.close().then(async () => {
    // Both names may change together. Reuse a recorded prior owner to grant
    // the new identities before the normal cleanup retires that owner.
    if (roles.humanRole !== 'owner' && roles.cosRole !== 'owner') {
      const state = await loadState();
      const previous = state.ownership.retired.find((entry) => entry.world === config.world && entry.actorId);
      if (previous) {
        const priorConnection = createWorldConnection({
          world: config.world, id: previous.actorId,
          avatar: previous.actorAvatar || config.cos.avatar, agent: true,
        });
        await priorConnection.waitForSnapshot({ signal }).then(async (snapshot) => {
          if ((snapshot?.yourRights?.role || roleFromSnapshot(snapshot, previous.actorId)) !== 'owner') return;
          for (const id of new Set([config.human.id, config.cos.id])) {
            await sendPacedVerb(priorConnection, 'grant', { id, role: 'owner' }, { signal, pacing, verbIntervalMs });
          }
          roles.humanRole = 'owner';
          roles.cosRole = 'owner';
        }).finally(() => priorConnection.close());
      }
    }
    await rememberObservedRoles(roles);
    return roles;
  }), (error) => connection.close().then(() => { throw error; }));
}

export async function ensureCosPresenceInternal({ fresh = false, signal, verbIntervalMs, expectedRevision } = {}) {
  throwIfAborted(signal);
  return waitWithSignal(connectionLock(async () => {
    throwIfAborted(signal);
    assertConfigRevision(expectedRevision, 'Eidoverse world configuration changed before connecting.');
    const config = await ensureEidoverseWorldConfig();
    throwIfAborted(signal);
    if (!config.cos.enabled) {
      throw new ServerError('The PortOS CoS presence is disabled in the Eidoverse world configuration.', {
        status: 409,
        code: 'EIDOVERSE_COS_DISABLED',
      });
    }
    if (fresh || (cosPresence && (!cosPresence.connection.isOpen()
      || cosPresence.connection.id !== config.cos.id || cosPresence.connection.world !== config.world))) await closeCosPresenceUnlocked();
    if (cosPresence?.connection.isOpen()) {
      const connection = cosPresence.connection;
      if (!connection.v4) return cosPresence;
      const replica = connection.getReplica();
      if (v4Component(replica, '@world', `roles:${replica.actor}`)?.role) return cosPresence;
      await closeCosPresenceUnlocked();
      throw v4GrantRequired();
    }

    const pacing = createVerbPacing();
    // A configured enrollment selects v4 directly and never falls back to
    // the legacy name-based owner setup if the credential is refused.
    if (getWorldV4AgentToken(config.world)) {
      return openV4Presence(config, { signal, pacing });
    }
    try {
      await seedHumanRoleAndCosGrant(config, { signal, verbIntervalMs });
    } catch (error) {
      if (error?.code !== 'EIDOVERSE_WORLD_V4_REQUIRED') throw error;
      return openV4Presence(config, { signal, pacing });
    }

    let connection;
    connection = createWorldConnection({
      world: config.world,
      id: config.cos.id,
      avatar: config.cos.avatar,
      agent: true,
      onClosed: () => {
        if (cosPresence?.connection === connection) cosPresence = null;
      },
    });
    return connection.waitForSnapshot({ signal }).then(async (snapshot) => {
      const cosRole = snapshot?.yourRights?.role || roleFromSnapshot(snapshot, config.cos.id);
      let humanRole = roleFromSnapshot(snapshot, config.human.id);
      if (config.human.id !== config.cos.id && cosRole === 'owner' && humanRole !== 'owner') {
        await sendPacedVerb(connection, 'grant', { id: config.human.id, role: 'owner' }, {
          signal,
          pacing,
          verbIntervalMs,
        });
        humanRole = 'owner';
      }
      if (cosRole === 'owner') await revokeRetiredOwners(connection, config, { signal, pacing, verbIntervalMs });
      await rememberObservedRoles({ humanRole, cosRole });
      return activateCosPresence(connection, snapshot, pacing, signal);
    }).catch((error) => connection.close().then(() => { throw error; }));
  }), signal);
}

export function createVerbPacing() {
  return { lastVerbSentAt: null, lock: createMutex() };
}

export async function sendPacedVerb(connection, verb, args, {
  signal,
  pacing = createVerbPacing(),
  verbIntervalMs = PROJECTION_VERB_INTERVAL_MS,
  send = connection.sendVerb,
} = {}) {
  throwIfAborted(signal);
  const run = async () => {
    throwIfAborted(signal);
    if (pacing.lastVerbSentAt !== null) {
      const wait = verbIntervalMs - (Date.now() - pacing.lastVerbSentAt);
      if (wait > 0) await abortableDelay(wait, signal);
    }
    // The resolved log entry is the world's ack for this verb — callers that
    // need to know what actually landed (as opposed to what was sent) read it
    // off the return value; existing fire-and-forget callers keep ignoring it.
    const entry = await send(verb, args, { signal });
    pacing.lastVerbSentAt = Date.now();
    return entry;
  };
  return waitWithSignal(pacing.lock ? pacing.lock(run) : run(), signal);
}
