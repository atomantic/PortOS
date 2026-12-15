/** Leaf EventEmitter for recurring AI loop lifecycle and output broadcasts. */
import { EventEmitter } from 'node:events';

export const loopEvents = new EventEmitter();
