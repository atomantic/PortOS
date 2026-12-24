/**
 * Autonomous Jobs — effective-prompt assembly for a job.
 *
 * Assembles a job's effective prompt (its promptTemplate + the values set in the
 * job's own configuration form) and turns a due job into a CoS task payload
 * (`generateTaskFromJob`).
 */

import { PATHS } from '../../lib/fileUtils.js'
import { getAppById } from '../apps.js'
import { appendTaskDataInputs, resolveTaskDataInputs } from '../taskDataInputs.js'
import { appendJobFormValues } from '../../lib/jobFormFields.js'
import { FILE_ISSUES_DELIVERY_SETTINGS, isExplicitFileIssuesRequest } from '../../lib/auditCatalog.js'
import { newAuditMetadata } from '../../lib/auditWorkflow.js'
import { PR_COMPLETION_VALUES } from '../../lib/prDisposition.js'

/**
 * The effective prompt a job runs: its own promptTemplate plus its form values.
 * @param {Object} job - The job object
 * @returns {string} The effective prompt template
 */
function getJobEffectivePrompt(job) {
  return appendJobFormValues(job, job.promptTemplate)
}

// Loaded at use: the notepad store is only needed when a job fires, and a static
// import would grow the server boot closure (lib/importScoping.test.js budget).
const buildNotepadPromptSection = async (jobId) => (await import('./notepad.js')).buildJobNotepadPromptSection(jobId)

/**
 * Generate a CoS task from a due job
 * @param {Object} job - The job to generate a task for
 * @returns {Promise<Object>} Task data suitable for cos.addTask()
 */
async function generateTaskFromJob(job) {
  const prompt = getJobEffectivePrompt(job)
  const selectedInputs = Array.isArray(job.dataInputs) ? job.dataInputs : []
  const app = selectedInputs.length > 0
    ? (job.appId ? await getAppById(job.appId) : { id: null, name: 'PortOS', repoPath: PATHS.root })
    : null
  const inputs = selectedInputs.length > 0
    ? await resolveTaskDataInputs(selectedInputs, { app, taskMetadata: job.taskMetadata })
    : []
  const taskPrompt = appendTaskDataInputs(prompt, inputs) + await buildNotepadPromptSection(job.id)
  const description = taskPrompt.split('\n').map(line => line.trim()).find(Boolean) || job.name
  const meta = newAuditMetadata(job.taskMetadata || {})
  return {
    id: `${job.id}-${Date.now().toString(36)}`,
    description,
    priority: job.priority,
    metadata: {
      autonomousJob: true,
      ...(meta.auditDepth ? { auditDepth: meta.auditDepth } : {}),
      ...(meta.auditWorkflow ? { auditWorkflow: meta.auditWorkflow } : {}),
      ...(meta.deepAuditId ? { deepAuditId: meta.deepAuditId } : {}),
      jobId: job.id,
      jobName: job.name,
      jobCategory: job.category,
      autonomyLevel: job.autonomyLevel,
      prompt: taskPrompt,
      // App-scoped jobs carry the target app id so prepareAgentWorkspace resolves
      // the agent's workspace to the app's repoPath. Absent = runs in PortOS root.
      ...(job.appId != null ? { app: job.appId } : {}),
      // Forward git-workflow options so an app-scoped task can isolate via a
      // worktree and open a PR (same metadata flags the built-in task types use).
      ...(meta.useWorktree != null ? { useWorktree: meta.useWorktree } : {}),
      ...(meta.openPR != null ? { openPR: meta.openPR } : {}),
      ...(PR_COMPLETION_VALUES.includes(meta.prCompletion) ? { prCompletion: meta.prCompletion } : {}),
      ...(meta.simplify != null ? { simplify: meta.simplify } : {}),
      // Some PortOS-owned audits can legitimately conclude that no change is
      // needed. This is only a completion marker; agentFinalization still
      // requires verifyPrClaim to prove the branch is empty before honoring it.
      ...(meta.noChangeSuccess === true ? { noChangeSuccess: true } : {}),
      // The "lands no code" posture a job converted from a quota-burn step
      // carries (migration 359, #6381). Forwarded beside the git-workflow flags above
      // because the legacy executor derived all of them together: either of
      // these forces openPR/simplify off and makes a CLEAN worktree the success
      // condition, so dropping one here would turn a report-shaped run into a
      // `pr-missing` retry that burns agent quota on work already done.
      ...(meta.noCodeOutput != null ? { noCodeOutput: meta.noCodeOutput } : {}),
      ...(meta.discardWorktree != null ? { discardWorktree: meta.discardWorktree } : {}),
      ...(meta.worktreeChangesExpected != null ? { worktreeChangesExpected: meta.worktreeChangesExpected } : {}),
      // Optional per-job AI provider + model override. resolveAgentProviderAndModel
      // reads metadata.provider to switch providers and selectModelForTask reads
      // metadata.model as the highest-priority model choice. Absent = active
      // provider / per-task model selection (historical behavior).
      ...(job.providerId ? { provider: job.providerId } : {}),
      ...(job.model ? { model: job.model } : {}),
      // Reasoning-effort override — agentLifecycle reads metadata.effort and the
      // spawn builders emit `--effort`/`-c model_reasoning_effort=` (no-op for
      // non-effort providers). Absent = provider default.
      ...(job.effort ? { effort: job.effort } : {}),
      ...(job.executionOptions !== undefined ? { executionOptions: job.executionOptions } : {}),
      // File-issues delivery, from the SAME catalog object a scheduled audit
      // stamps (`lib/auditCatalog.js`) rather than a second definition of the
      // mode. A custom job is user-authored, so there is no catalog default to
      // consult — it is opt-in, and the opt-in is the explicit `fileIssues`
      // flag on the job's own taskMetadata. Stamped LAST so it wins over the
      // useWorktree/openPR/simplify forwards above: those describe a
      // code-shipping run, which is exactly what this mode is not.
      ...(isExplicitFileIssuesRequest(meta) ? FILE_ISSUES_DELIVERY_SETTINGS : {})
    },
    taskType: 'internal'
  }
}

export {
  getJobEffectivePrompt,
  generateTaskFromJob
}
