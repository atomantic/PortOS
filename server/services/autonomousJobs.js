/**
 * Autonomous Jobs Service — public barrel.
 *
 * Manages recurring scheduled jobs that the CoS executes proactively
 * on behalf of the user, using their digital twin identity to make decisions.
 *
 * Jobs are different from tasks:
 * - Tasks are one-shot work items (the CoS task queues)
 * - Jobs are recurring schedules that generate tasks when due
 *
 * Job types:
 * - github-maintenance: Audit and maintain user's GitHub repositories
 * - brain-processing: Process and act on brain ideas/inbox
 * - Custom user-defined jobs
 *
 * The implementation is split across the `autonomousJobs/` directory; this file
 * re-exports the public API so every importer keeps working unchanged:
 * - `autonomousJobs/constants.js`     — shared paths, mutex, field contracts
 * - `autonomousJobs/scriptHandlers.js`— `type: 'script'` handlers + registry
 * - `autonomousJobs/defaults.js`      — DEFAULT_JOBS + defaults-merge logic
 * - `autonomousJobs/store.js`         — load/save/init/migrate persistence
 * - `autonomousJobs/scheduler.js`     — due/next-due + interval helpers
 * - `autonomousJobs/crud.js`          — accessors + lock-guarded mutators
 * - `autonomousJobs/skillTemplates.js`— skill templates + effective prompt
 * - `autonomousJobs/execution.js`     — direct script/shell execution
 */

import { validateCommand } from '../lib/commandSecurity.js'
import { agentDataCleanup } from './autonomousJobs/scriptHandlers.js'
import { LEGACY_JOB_SKILL_OVERRIDES, INTERVAL_OPTIONS } from './autonomousJobs/constants.js'
import { initJobs, syncSkillTemplatesFromSample, withLiveRestore } from './autonomousJobs/store.js'
import {
  getAllJobs,
  getJob,
  getEnabledJobs,
  createJob,
  updateJob,
  deleteJob,
  recordJobExecution,
  recordJobGateSkip,
  recordJobBlockedConfig,
  clearJobBlockedConfig,
  setJobUnreachableRetryStep,
  toggleJob,
  getJobStats
} from './autonomousJobs/crud.js'
import { getNextDueJob } from './autonomousJobs/scheduler.js'
import {
  loadJobSkillTemplate,
  saveJobSkillTemplate,
  deleteJobSkillTemplate,
  listJobSkillTemplates,
  getJobEffectivePrompt,
  getJobPromptOverride,
  generateTaskFromJob
} from './autonomousJobs/skillTemplates.js'
import {
  isScriptJob,
  executeScriptJob,
  isShellJob,
  executeShellJob,
  getAllowedCommands
} from './autonomousJobs/execution.js'

export {
  agentDataCleanup,
  getAllJobs,
  getJob,
  getEnabledJobs,
  createJob,
  updateJob,
  deleteJob,
  recordJobExecution,
  recordJobGateSkip,
  recordJobBlockedConfig,
  clearJobBlockedConfig,
  setJobUnreachableRetryStep,
  toggleJob,
  generateTaskFromJob,
  getJobStats,
  getNextDueJob,
  INTERVAL_OPTIONS,
  loadJobSkillTemplate,
  saveJobSkillTemplate,
  deleteJobSkillTemplate,
  listJobSkillTemplates,
  getJobEffectivePrompt,
  getJobPromptOverride,
  LEGACY_JOB_SKILL_OVERRIDES,
  isScriptJob,
  executeScriptJob,
  isShellJob,
  executeShellJob,
  getAllowedCommands,
  validateCommand,
  syncSkillTemplatesFromSample,
  initJobs,
  withLiveRestore
}
