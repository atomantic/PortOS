/**
 * CoS route-boundary Zod schemas, re-exported from the cohesive domain modules (#23750).
 *
 * Split out of the retired validation.js catch-all (#1831). Import from here or from the owning module.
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
