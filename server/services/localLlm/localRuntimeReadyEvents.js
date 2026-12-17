import { EventEmitter } from 'node:events';

/**
 * `ready` `{ kind }`: a PortOS-managed local runtime (`LOCAL_RUNTIMES` kind) answered after a user-triggered start or
 * setup. Identity only; listeners re-check their own state and own their rejections.
 */
export const localRuntimeReadyEvents = new EventEmitter();

export const announceLocalRuntimeReady = (kind) => {
  if (typeof kind === 'string' && kind) localRuntimeReadyEvents.emit('ready', { kind });
};
