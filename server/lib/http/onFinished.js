/**
 * Run a callback once an HTTP request or response is finished (ended, or its socket errored or closed).
 *
 * Ported from on-finished 2.4.1 (MIT, see LICENSE.upstream). The body parsers
 * use it to skip a body that was already read and to drain one before answering
 * an error, and file serving uses it to stop a read stream when the client goes
 * away. Listeners share one hook per message, and every callback runs at most
 * once, with the error that finished the message (if any).
 */

const HOOK = Symbol('portos.http.onFinished');

/** True once the message is done; undefined for objects that are neither a request nor a response. */
export function isFinished(msg) {
  const socket = msg.socket;
  if (typeof msg.finished === 'boolean') return Boolean(msg.finished || (socket && !socket.writable));
  if (typeof msg.complete === 'boolean') {
    return Boolean(msg.upgrade || !socket || !socket.readable || (msg.complete && !msg.readable));
  }
  return undefined;
}

// First of `msg` end/finish or `socket` error/close wins; every listener is
// then removed.
function attachFinishedListener(msg, callback) {
  const listeners = [];
  let finished = false;
  const onFinish = (error) => {
    if (finished) return;
    finished = true;
    for (const [target, event, fn] of listeners) target.removeListener(event, fn);
    callback(error);
  };
  const listen = (target, events) => {
    for (const event of events) {
      const fn = (arg) => onFinish(event === 'error' ? arg : undefined);
      target.on(event, fn);
      listeners.push([target, event, fn]);
    }
  };
  listen(msg, ['end', 'finish']);
  const onSocket = (socket) => {
    msg.removeListener('socket', onSocket);
    if (!finished) listen(socket, ['error', 'close']);
  };
  if (msg.socket) {
    onSocket(msg.socket);
    return;
  }
  msg.on('socket', onSocket);
}

/** Call `listener(err, msg)` once `msg` is finished: on the next tick of the event loop when it already is. */
export function onFinished(msg, listener) {
  if (isFinished(msg) !== false) {
    setImmediate(listener, null, msg);
    return msg;
  }
  let hook = msg[HOOK];
  if (!hook) {
    const queue = [];
    hook = { queue };
    msg[HOOK] = hook;
    attachFinishedListener(msg, (err) => {
      msg[HOOK] = null;
      for (const fn of queue.splice(0)) fn(err, msg);
    });
  }
  hook.queue.push(listener);
  return msg;
}
