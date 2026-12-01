/** Publish machine-local watch status changes after persistence. */

import { EventEmitter } from 'node:events';

export const sourceWatchEvents = new EventEmitter();
