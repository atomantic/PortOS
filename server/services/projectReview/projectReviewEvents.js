/**
 * Leaf event bus for director reviews, bridged to Socket.IO as `project-review:changed` with `{ kind, targetId, reviewId }`.
 *
 * Invalidation only: the open review drawer refetches the project's review list.
 */
import { EventEmitter } from 'node:events';

export const projectReviewEvents = new EventEmitter();
