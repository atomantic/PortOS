/** Leaf EventEmitter for PortOS update-check broadcasts. */
import { EventEmitter } from 'node:events';

export const updateEvents = new EventEmitter();
