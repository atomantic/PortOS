/** Leaf EventEmitter for settings mutation and invalidation broadcasts. */
import { EventEmitter } from 'node:events';

// Pub/sub so cache holders invalidate on writes without socket.io; listeners receive the
// merged settings. Shared module-level emitter so duplicate imports see one bus.
export const settingsEvents = new EventEmitter();
// Raised listener cap: hot-reload / per-test re-imports trip the default-10 warning.
settingsEvents.setMaxListeners(50);
