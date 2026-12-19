import { EventEmitter } from 'node:events';

// Signals that the run log or the `run once` ledger changed; no run data crosses this boundary.
export const quotaBurnEvents = new EventEmitter();
export const notifyQuotaBurnChanged = () => quotaBurnEvents.emit('changed', {});
