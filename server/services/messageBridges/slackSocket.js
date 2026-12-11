import { slackApi } from './slackApi.js';

const sockets = new Map();
const OPEN_TIMEOUT_MS = 12_000;
const RECONNECT_MS = [5_000, 15_000, 60_000, 5 * 60_000];

async function openSocket(token) {
  const { url } = await slackApi('apps.connections.open', { token, form: true });
  const address = URL.parse(url);
  if (!address || address.protocol !== 'wss:' || !/^wss(?:-[a-z0-9-]+)?\.slack\.com$/.test(address.hostname)
    || address.port || address.username || address.password || address.pathname !== '/link/') {
    throw new Error('Slack returned an invalid Socket Mode address.');
  }
  try {
    return new WebSocket(address);
  } catch {
    throw new Error('Could not open Slack Socket Mode.');
  }
}

function createSocketGroup(appId, token) {
  const listeners = new Set();
  let socket;
  let pending;
  let retry;
  let attempt = 0;
  let hasOpened = false;

  const broadcast = (method, value) => {
    for (const listener of listeners) listener[method](value);
  };

  function scheduleReconnect() {
    if (retry || !listeners.size) return;
    const delay = RECONNECT_MS[Math.min(attempt, RECONNECT_MS.length - 1)];
    attempt += 1;
    retry = setTimeout(() => {
      retry = null;
      void connect().catch(scheduleReconnect);
    }, delay);
    retry.unref?.();
  }

  async function establish() {
    const connection = await openSocket(token);
    if (!listeners.size) {
      connection.close();
      return;
    }
    socket = connection;
    connection.addEventListener('close', () => {
      if (socket !== connection) return;
      socket = null;
      broadcast('onStatus', 'Slack live updates are reconnecting.');
      scheduleReconnect();
    });
    let hello;
    const ready = new Promise((resolve, reject) => {
      const controller = new AbortController();
      const options = { once: true, signal: controller.signal };
      const settle = (callback) => (value) => {
        controller.abort();
        clearTimeout(timer);
        callback(value);
      };
      const ready = settle(resolve);
      const rejectHello = settle(reject);
      const fail = () => rejectHello(new Error('Could not open Slack Socket Mode.'));
      const timer = setTimeout(fail, OPEN_TIMEOUT_MS);
      connection.addEventListener('error', fail, options);
      connection.addEventListener('close', fail, options);
      hello = (connectedApp) => {
        if (connectedApp === appId) {
          hello = null;
          ready();
        } else {
          rejectHello(new Error('The app-level token belongs to a different Slack app. Unpair and use the token for this profile.'));
        }
      };
    });
    connection.addEventListener('message', ({ data }) => {
      if (socket !== connection || typeof data !== 'string') return;
      let envelope;
      try {
        envelope = JSON.parse(data);
      } catch {
        return;
      }
      if (envelope?.type === 'hello') {
        hello?.(envelope.connection_info?.app_id);
        return;
      }
      if (hello) return;
      if (envelope?.type === 'disconnect') {
        if (envelope.reason !== 'warning') connection.close();
        return;
      }
      if (typeof envelope?.envelope_id === 'string' && connection.readyState === WebSocket.OPEN) {
        try {
          connection.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        } catch {
          connection.close();
          return;
        }
      }
      if (envelope?.type === 'events_api') broadcast('onEvent', envelope.payload);
    });

    await ready.catch((error) => {
      connection.close();
      throw error;
    });
    attempt = 0;
    broadcast('onStatus', null);
    if (hasOpened) broadcast('onReconnect');
    hasOpened = true;
  }

  function connect() {
    if (pending) return pending;
    if (socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    pending = establish().finally(() => { pending = null; });
    return pending;
  }

  return {
    token,
    listeners,
    connect,
    close() {
      clearTimeout(retry);
      const closing = socket;
      socket = null;
      closing?.close();
    },
  };
}

/** Slack distributes events across an app's connections. Use one socket per app and route events locally. */
export async function subscribeSlackSocket(appId, token, listener) {
  let group = sockets.get(appId);
  if (group && group.token !== token) throw new Error('Use the same app-level token for all accounts using this Slack app.');
  if (!group) {
    group = createSocketGroup(appId, token);
    sockets.set(appId, group);
  }
  group.listeners.add(listener);
  const unsubscribe = () => {
    group.listeners.delete(listener);
    if (group.listeners.size) return;
    group.close();
    if (sockets.get(appId) === group) sockets.delete(appId);
  };
  try {
    await group.connect();
    return unsubscribe;
  } catch (error) {
    unsubscribe();
    throw error;
  }
}
