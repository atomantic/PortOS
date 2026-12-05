import { EventEmitter } from 'node:events';

// Invalidation only: `status` and `agreement` carry no content, source, verdict or count.
export const guardCandidateEvents = new EventEmitter();

export function notifyGuardCandidateChanged(resource) {
  // Install, idle-unload, child-exit and shadow-scoring paths run outside Express.
  try {
    guardCandidateEvents.emit(resource, {});
  } catch (error) {
    console.error(`❌ Guard candidate notification failed: ${error.message}`);
  }
}
