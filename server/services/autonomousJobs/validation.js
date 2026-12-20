/**
 * Autonomous Jobs — validation.
 *
 * Pure rule checks shared by `createJob` and `updateJob` so callers that bypass
 * the HTTP route enforce the same invariants.
 */

import { validateCommand } from '../../lib/commandSecurity.js'
import { findAuditMetadataError } from '../../lib/auditWorkflow.js'
import { ServerError } from '../../lib/http/serverError.js'
import { parseCronToNextRun, isValidRecurrence } from '../eventScheduler.js'
import { findCronExpressionError } from '../../lib/cronValidation.js'

const validationError = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' })

/**
 * Validate a 5-field cron expression for job create/update. Throws a 400
 * ServerError on a malformed field count or an unparseable expression.
 */
function assertValidCronExpression(cronExpression) {
  if (typeof cronExpression !== 'string') {
    throw validationError('cronExpression must be a 5-field cron expression (minute hour dayOfMonth month dayOfWeek)')
  }
  const syntaxError = findCronExpressionError(cronExpression)
  if (syntaxError) throw validationError(`Invalid cronExpression: ${syntaxError}`)
  // Calendar reachability against a fixed leap-year window so leap-day crons
  // pass in any year while impossible dates (0 0 31 2 *) are still rejected.
  let nextRun
  try {
    nextRun = parseCronToNextRun(cronExpression, new Date('2024-01-01T00:00:00Z'), 'UTC')
  } catch (err) {
    throw validationError(`Invalid cronExpression: ${err?.message || 'unable to parse'}`)
  }
  if (nextRun === null) {
    throw validationError('Invalid cronExpression: no valid run time could be determined')
  }
}

function assertValidRecurrenceRule(rule) {
  if (!isValidRecurrence(rule)) {
    throw validationError('Invalid cron recurrence rule')
  }
}

/**
 * Assert that a job record satisfies all domain invariants.
 * Throws a 400 `ServerError` (`code: 'VALIDATION_ERROR'`) on the first violation.
 *
 * @param {Object} job - Incoming job (when creating) or merged job (when updating).
 * @param {{ creating?: boolean }} [options]
 */
export function assertValidJob(job, { creating = false } = {}) {
  const jobType = job.type || 'agent'

  if (creating && jobType === 'script') {
    throw validationError('Script job types cannot be created through the jobs API')
  }
  if (jobType === 'shell') {
    if (typeof job.command !== 'string' || !job.command.trim()) {
      throw validationError('Shell jobs require a non-empty command')
    }
    const validation = validateCommand(job.command)
    if (!validation.valid) {
      throw validationError(`Invalid command: ${validation.error}`)
    }
  }
  if (jobType === 'agent' && (typeof job.promptTemplate !== 'string' || !job.promptTemplate.trim())) {
    throw validationError('promptTemplate is required for agent jobs')
  }
  if (job.cronExpression) {
    assertValidCronExpression(job.cronExpression)
  }
  if (job.cronSchedule) {
    assertValidRecurrenceRule(job.cronSchedule)
  }
  const auditError = job.taskMetadata && findAuditMetadataError(job.taskMetadata)
  if (auditError) throw validationError(auditError)
}
