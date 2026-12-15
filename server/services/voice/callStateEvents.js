/** Leaf EventEmitter for cross-tab voice call state broadcasts. */
import { EventEmitter } from 'node:events';

export const callStateEvents = new EventEmitter();
