/**
 * Autonomous Jobs — skill templates and effective-prompt assembly.
 *
 * Reads/writes the per-job skill template markdown files, assembles a job's
 * effective prompt (skill template + per-job enrichments, including the values
 * set in the job's own configuration form), and turns a due job into a CoS task
 * payload (`generateTaskFromJob`).
 */

import { prepareClaimWorkflowAudit } from './claimWorkflowAudit.js';
import { newAuditMetadata } from '../../lib/auditWorkflow.js';

import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { ensureDir, PATHS, sha256Text, tryReadFile, writeFileGuarded } from '../../lib/fileUtils.js'
import { JOBS_SKILLS_DIR, LEGACY_JOB_SKILL_OVERRIDES } from './constants.js'
import { getAppById } from '../apps.js'
import { cosEvents } from '../cos/cosEvents.js'
import { appendTaskDataInputs, resolveTaskDataInputs } from '../taskDataInputs.js'
import { appendJobFormValues } from '../../lib/jobFormFields.js'
import { FILE_ISSUES_DELIVERY_SETTINGS, isExplicitFileIssuesRequest } from '../../lib/auditCatalog.js'
import { ServerError } from '../../lib/errorHandler.js'
import { PR_COMPLETION_VALUES } from '../../lib/prDisposition.js'

const PROMPT_SECTION_RE = /^## Prompt Template/m

const KNOWN_SKILL_NAMES = new Set(Object.values(LEGACY_JOB_SKILL_OVERRIDES))

// Installed copies of the retired DataDog markdown must fall through to the
// fenced inline default, even on installs that predate .shipped snapshots.
const RETIRED_DATADOG_SKILL_HASHES = new Set([
  'e03a42ac63e310e11ddff8e53204ef8aa44cdf17a3a2b25774e6bf3633aa15f6', // Initial seed
  '7853a505c6c5fedb59370ea6fcc04a0fbe0dca55f6e708f65173d4d77ccda7e0', // Error monitor update
  '4e8e96627f60a0314378a948d475053f397722db21810dcebdb2922db70a524f' // API auth update
])

/**
 * Resolve a skill name to its template path, refusing anything but a known
 * job skill — the name arrives from a URL segment, where Express has already
 * decoded `%2F`, so an unchecked name could reach any `.md` file (#8762).
 */
function jobSkillTemplatePath(skillName) {
  if (typeof skillName !== 'string' || !/^[a-z0-9-]+$/.test(skillName) || !KNOWN_SKILL_NAMES.has(skillName)) {
    throw new ServerError('Unknown job skill template', { status: 400, code: 'VALIDATION_ERROR' })
  }
  return join(JOBS_SKILLS_DIR, `${skillName}.md`)
}

/**
 * Load a job skill template from disk
 * @param {string} skillName - The skill template name (e.g., 'daily-briefing')
 * @returns {Promise<string|null>} Template content or null if not found
 */
async function loadJobSkillTemplate(skillName, { quiet = false } = {}) {
  const filePath = jobSkillTemplatePath(skillName)
  const content = await tryReadFile(filePath)
  if (!content) return null
  if (skillName === 'datadog-error-monitor' && RETIRED_DATADOG_SKILL_HASHES.has(sha256Text(content.replaceAll('\r\n', '\n')))) {
    return null
  }
  if (!quiet) console.log(`🎯 Loaded job skill template: ${skillName}`)
  return content
}

// The Jobs views render promptOverride/effectivePrompt, so they must refetch
// when an override appears or goes away.
function announceOverrideChange(skillName) {
  const jobId = Object.keys(LEGACY_JOB_SKILL_OVERRIDES).find(id => LEGACY_JOB_SKILL_OVERRIDES[id] === skillName)
  if (jobId) cosEvents.emit('jobs:updated', { id: jobId, updates: {} })
}

/**
 * Save a job skill template to disk
 * @param {string} skillName - The skill template name
 * @param {string} content - The template content
 */
async function saveJobSkillTemplate(skillName, content) {
  const filePath = jobSkillTemplatePath(skillName)
  // The parser keeps only text under the known headings, so a file without a
  // Prompt Template section would run as an empty prompt.
  if (!PROMPT_SECTION_RE.test(content)) {
    throw new ServerError('A job skill override needs a "## Prompt Template" section; without it the job would run an empty prompt', { status: 400, code: 'VALIDATION_ERROR' })
  }
  await ensureDir(JOBS_SKILLS_DIR)
  await writeFileGuarded(filePath, content)
  console.log(`💾 Saved job skill template: ${skillName}`)
  announceOverrideChange(skillName)
}

/**
 * Remove a job skill override so the job runs its own promptTemplate again.
 * @param {string} skillName - The skill template name
 * @returns {Promise<boolean>} true when a file was removed, false when none existed
 */
async function deleteJobSkillTemplate(skillName) {
  const filePath = jobSkillTemplatePath(skillName)
  if (!(await tryReadFile(filePath))) return false
  await rm(filePath, { force: true })
  console.log(`🗑️ Removed job skill override: ${skillName}`)
  announceOverrideChange(skillName)
  return true
}

/**
 * List installed job skill overrides.
 * @returns {Promise<Array>} Array of { name, jobId, hasTemplate }
 */
async function listJobSkillTemplates() {
  const results = []
  for (const [jobId, skillName] of Object.entries(LEGACY_JOB_SKILL_OVERRIDES)) {
    if (await loadJobSkillTemplate(skillName)) {
      results.push({ name: skillName, jobId, hasTemplate: true })
    }
  }
  return results
}

/**
 * Build additional prompt instructions based on daily briefing config options.
 * @param {Object} config - The briefing config object
 * @returns {string} Additional instructions to append, or empty string
 */
function buildBriefingConfigInstructions(config) {
  const parts = []

  if (config.dailyJoke) {
    parts.push('- Include a "Daily Joke" section with a short, clever joke to start the day on a light note.')
  }
  if (config.dailyQuote) {
    parts.push('- Include a "Daily Quote" section with an inspirational or thought-provoking quote relevant to the day\'s focus areas.')
  }
  if (config.dailyImage) {
    parts.push(
      '- Generate a "Daily Image" to accompany the briefing by calling POST /api/image-gen/generate with a creative prompt related to today\'s theme or focus areas. Use a cyberpunk or futuristic aesthetic. Include the image in the briefing as a markdown image line, `![Daily Image](<path>)`, using the exact path the generate call returned. If the image gen API is unavailable (GET /api/image-gen/status returns connected: false), skip this section silently.'
    )
  }

  if (parts.length === 0) return ''
  return 'Optional enrichments (include these sections in the briefing):\n' + parts.join('\n')
}

/**
 * Append briefing config instructions to a prompt if this is the daily briefing job.
 */
function appendBriefingConfig(job, prompt) {
  if (job.id !== 'job-daily-briefing' || !job.config) return prompt
  const extras = buildBriefingConfigInstructions(job.config)
  return extras ? prompt + '\n\n' + extras : prompt
}

/**
 * Apply every per-job enrichment that turns a stored template into the prompt a
 * run actually receives. The job's own configuration form goes LAST so its
 * values read as the final word on this run, after any generic enrichment.
 */
function enrichJobPrompt(job, prompt) {
  return appendJobFormValues(job, appendBriefingConfig(job, prompt))
}

/**
 * Get the effective prompt for a job, using skill template if available
 * Extracts the prompt from the skill template's structured format
 * @param {Object} job - The job object
 * @returns {Promise<string>} The effective prompt template
 */
async function getJobEffectivePrompt(job) {
  const skillName = LEGACY_JOB_SKILL_OVERRIDES[job.id]
  if (!skillName) return enrichJobPrompt(job, job.promptTemplate)

  const template = await loadJobSkillTemplate(skillName)
  if (!template) return enrichJobPrompt(job, job.promptTemplate)
  const overridePrompt = buildOverridePrompt(job, template)
  if (overridePrompt !== null) return overridePrompt
  console.log(`⏭️ Job skill override ${skillName} has no usable prompt section; ${job.id} runs its own prompt`)
  return enrichJobPrompt(job, job.promptTemplate)
}

/**
 * Report the markdown override that replaces a job's own promptTemplate, with
 * the prompt that will actually run. Null when the job has no override file.
 * `prompt` is null when the file has no usable section: the job then runs its
 * own prompt and the override is ignored.
 * @param {Object} job - The job object
 * @returns {Promise<{skill: string, prompt: string|null}|null>}
 */
async function getJobPromptOverride(job) {
  const skillName = LEGACY_JOB_SKILL_OVERRIDES[job.id]
  if (!skillName) return null
  const template = await loadJobSkillTemplate(skillName, { quiet: true })
  if (!template) return null
  return { skill: skillName, prompt: buildOverridePrompt(job, template) }
}

// Returns null when the template has no usable prompt or steps text.
function buildOverridePrompt(job, template) {
  // Extract structured sections from the skill template and build a prompt
  // The skill template has: Prompt Template header, Steps, Expected Outputs, Success Criteria
  const lines = template.split('\n')
  const sections = { prompt: '', steps: '', expectedOutputs: '', successCriteria: '' }
  let currentSection = null

  for (const line of lines) {
    if (line.startsWith('## Prompt Template')) { currentSection = 'prompt'; continue }
    if (line.startsWith('## Steps')) { currentSection = 'steps'; continue }
    if (line.startsWith('## Expected Outputs')) { currentSection = 'expectedOutputs'; continue }
    if (line.startsWith('## Success Criteria')) { currentSection = 'successCriteria'; continue }
    if (line.startsWith('## Job Metadata')) { currentSection = 'metadata'; continue }
    if (line.startsWith('# ')) { currentSection = null; continue }
    if (currentSection && currentSection !== 'metadata') {
      sections[currentSection] += line + '\n'
    }
  }

  // Free-form text outside the known headings is dropped above; with nothing
  // left the override would run as an empty prompt, so it is unusable.
  if (!sections.prompt.trim() && !sections.steps.trim()) return null

  // Build the effective prompt from structured sections
  let prompt = sections.prompt.trim()
  if (sections.steps.trim()) {
    prompt += '\n\nTasks to perform:\n' + sections.steps.trim()
  }

  prompt = appendBriefingConfig(job, prompt)

  if (sections.expectedOutputs.trim()) {
    prompt += '\n\nExpected outputs:\n' + sections.expectedOutputs.trim()
  }
  if (sections.successCriteria.trim()) {
    prompt += '\n\nSuccess criteria:\n' + sections.successCriteria.trim()
  }

  return appendJobFormValues(job, prompt)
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
  const prompt = await getJobEffectivePrompt(job)
  const selectedInputs = Array.isArray(job.dataInputs) ? job.dataInputs : []
  const app = selectedInputs.length > 0
    ? (job.appId ? await getAppById(job.appId) : { id: null, name: 'PortOS', repoPath: PATHS.root })
    : null
  const inputs = selectedInputs.length > 0
    ? await resolveTaskDataInputs(selectedInputs, { app, taskMetadata: job.taskMetadata })
    : []
  const taskPrompt = appendTaskDataInputs(prompt, inputs) + await prepareClaimWorkflowAudit(job) + await buildNotepadPromptSection(job.id)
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
  loadJobSkillTemplate,
  saveJobSkillTemplate,
  deleteJobSkillTemplate,
  listJobSkillTemplates,
  buildBriefingConfigInstructions,
  appendBriefingConfig,
  enrichJobPrompt,
  getJobEffectivePrompt,
  getJobPromptOverride,
  generateTaskFromJob
}
