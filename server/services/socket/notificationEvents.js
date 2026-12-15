/** Leaf EventEmitter for user notification broadcasts. */
import { EventEmitter } from 'node:events';

export const notificationEvents = new EventEmitter();
