/**
 * Chief-of-Staff (CoS) route-boundary Zod schemas, re-exported from the
 * cohesive domain modules (split out of the retired validation.js catch-all,
 * issue #1831; further split in #23750). Import from here or from the module
 * that owns the schema.
 *
 * `createCosTaskSchema`'s metadata-bound fields are carried onto the task by
 * `services/cos/cosTaskIntake.js` (parity-checked by its test). Task-metadata
 * constants and `sanitizeTaskMetadata` / `reviewerConfigMetadata` live in `cosTaskMetadata.js`.
 */

export * from './cosTaskValidation.js';
export * from './cosScheduleValidation.js';
export * from './cosJobValidation.js';
export * from './cosCodeReviewValidation.js';
export * from './cosAgentValidation.js';
export { scheduleExecutionFieldsSchema } from '../scheduleExecutionFieldsValidation.js';
