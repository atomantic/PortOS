/**
 * Task Prompt Service
 *
 * Prompt-resolution logic for scheduled improvement tasks. Split out of
 * taskSchedule.js (issue #744) so the prompt getters live separate from the
 * schedule/interval orchestration that consumes them. The default prompt
 * catalog and the distribution-model compatibility constants live one level
 * down in taskPromptDefaults.js (issue #1083) — a pure data leaf with no
 * task-graph imports.
 *
 * Import graph (issue #1083 — no cycles):
 *   taskPromptDefaults.js  (data leaf, imports only PORTOS_API_URL)
 *     ↑ static            ↑ static
 *   taskPromptService.js   taskScheduleStore.js
 *     │                    ↑ static
 *     └──── static ─── taskSchedule.js
 *       (this module imports getTaskInterval from the compatibility facade)
 *
 * The prior split papered over a static circular import (taskSchedule ⇄
 * taskPromptService) with a lazy `await import('./taskSchedule.js')` inside
 * getTaskInterval. Moving the data to the leaf removes taskSchedule's need to
 * import this module, so this module can import getTaskInterval statically and
 * the lazy hack is gone.
 *
 * This module re-exports the data constants (DEFAULT_TASK_PROMPTS,
 * PROMPT_VERSIONS, REFERENCE_WATCH_AUDITED_VERSION)
 * so existing importers of taskPromptService are unaffected by the leaf split.
 */

import { auditDomainFor } from '../lib/auditDomains.js';
import { PATHS } from '../lib/fileUtils.js';
import { loadSlashdoFile, loadSlashdoLib } from '../lib/slashdoLoader.js';
import { getTaskInterval } from './taskSchedule.js';
import {
  DEFAULT_TASK_PROMPTS,
  PROMPT_VERSIONS,
  REFERENCE_WATCH_AUDITED_VERSION,
  promptMatchesShippedDefault
} from './taskPromptDefaults.js';
import { composeClaimIssuePrompt, getDefaultTaskPrompt } from './taskPromptDefaults/prompts.js';

// Re-export the prompt data/compat constants so existing importers of this
// module keep working unchanged after the leaf split.
export {
  DEFAULT_TASK_PROMPTS,
  PROMPT_VERSIONS,
  REFERENCE_WATCH_AUDITED_VERSION
};

// ============================================================
// Prompt getters
// ============================================================

export function getDefaultPrompt(taskType) {
  return getDefaultTaskPrompt(taskType);
}

// Cache slashdo command bodies loaded from the bundled submodule
const _slashdoCache = {};
async function loadSlashdoCommandBody(commandName) {
  // hasOwn instead of truthy check so we don't re-fetch when the file is
  // legitimately empty (cached '' would otherwise look the same as "not yet loaded").
  if (Object.hasOwn(_slashdoCache, commandName)) return _slashdoCache[commandName];
  _slashdoCache[commandName] = await loadSlashdoFile(commandName, { stripFrontmatter: true }) || '';
  return _slashdoCache[commandName];
}

/**
 * The slashdo review LENSES — the per-file / cross-file checklists that
 * `/do:review` dispatches its focused reviewers with — behind the
 * `{reviewLenses}` placeholder the public-review actions stage
 * (`pr-reviewer-review`) carries. `review-structural-ambition` is left out on
 * purpose: `/do:review` itself only selects it under `--strict`.
 *
 * That stage runs a single sandboxed agent with no network, no forge
 * credential, no sub-agent dispatch, and — on the local wrappers it is
 * commonly pinned to — a model server that prefills at a few hundred tokens per
 * second. The full `/do:review` body it used to receive is ~260KB: argument
 * parsing, reviewer-selection protocol, five reviewer LOOPS (Copilot, GitHub
 * `@login`, local agent, Ollama, multi-reviewer), issue filing and PR posting —
 * every one of them a procedure the stage's own contract forbids, and together
 * ~75K prompt tokens the model had to chew through before reading the PR. On
 * 2026-09-04 that prefill outlived Claude Code's stream-idle watchdog on every
 * attempt, so Stage 3 sat at `API error · Retrying … attempt 1/10` forever
 * (agent-e057cca7). The lenses are the review; the rest was the harness for a
 * different runtime.
 */
const PUBLIC_REVIEW_LENS_LIBS = [
  'review-surface-scan',
  'review-surface-quality',
  'review-security-audit',
  'review-cross-file-tracing',
  'review-cross-file-contract',
];
async function loadReviewLenses() {
  const lenses = await Promise.all(PUBLIC_REVIEW_LENS_LIBS.map((name) => loadSlashdoLib(name).catch(() => null)));
  return lenses.filter(Boolean).join('\n\n');
}

/**
 * Substitute the prompt-level placeholders. Every replacement is FUNCTION-form:
 * a string replacement makes `String.replace` interpret its `$`-prefixed
 * tokens (`$&`, `$n`, the "text before the match" and "text after the match"
 * forms) in the replacement text, and the shell-heavy slashdo bodies are full
 * of `$`. One "text before the match" token inside the inlined `/do:review` (a
 * regex like `^[^/]+/[^/]+#[0-9]+$` followed by a backtick) spliced EVERYTHING
 * BEFORE THE PLACEHOLDER back into the prompt at that point — seven copies of
 * the stage prompt inside one Stage 3 body, the same footgun
 * `resolveSlashdoIncludes` documents for its own includes.
 */
async function resolvePromptPlaceholders(prompt, { deferSlashdo = false } = {}) {
  // {worktreesRoot} → PortOS's shared worktrees dir (absolute). The claim flows
  // (plan-task, claim-issue, claim-issue-gitlab, claim-issue-jira) create their
  // agent worktree here rather than inside the managed app repo, so a worktree
  // checkout never pollutes the target repo's working tree.
  if (prompt.includes('{worktreesRoot}')) {
    prompt = prompt.replace(/\{worktreesRoot\}/g, () => PATHS.worktrees);
  }
  // {portosRoot} → the PortOS install root, where the claim flows find
  // scripts/link-worktree-deps.js (#9052). Distinct from {repoPath}, which is
  // the managed app's own checkout and has no such script.
  if (prompt.includes('{portosRoot}')) {
    prompt = prompt.replace(/\{portosRoot\}/g, () => PATHS.installRoot);
  }
  if (prompt.includes('{reviewChecklist}')) {
    const checklist = await loadSlashdoCommandBody('review').catch(() => '');
    prompt = prompt.replace(/\{reviewChecklist\}/g, () => checklist);
  }
  if (prompt.includes('{reviewLenses}')) {
    const lenses = await loadReviewLenses();
    prompt = prompt.replace(/\{reviewLenses\}/g, () => lenses);
  }
  if (!deferSlashdo && prompt.includes('{slashdoReplan}')) {
    const replan = await loadSlashdoCommandBody('replan').catch(() => '');
    prompt = prompt.replace(/\{slashdoReplan\}/g, () => replan);
  }
  return prompt;
}

/**
 * Resolve the shipped prompt template for `taskType` without reading or mutating
 * `data/cos/task-schedule.json`.
 */
export async function getShippedTaskPrompt(taskType, { claimFlow = false, claimIssueOptions = null, app = null, deferSlashdo = false } = {}) {
  let prompt = getDefaultTaskPrompt(claimFlow && taskType === 'plan-task' ? 'plan-task-claim' : taskType)
    || `[Improvement] ${taskType} analysis

Repository: {repoPath}

Perform ${taskType} analysis on {appName}.
Analyze the codebase and make improvements. Commit changes with clear descriptions.`;

  if (claimFlow && claimIssueOptions && (taskType === 'claim-issue' || taskType === 'claim-issue-gitlab')) {
    prompt = composeClaimIssuePrompt({
      ...claimIssueOptions,
      forge: taskType === 'claim-issue' ? 'github' : 'gitlab',
    });
  }
  if (app && (taskType === 'claim-issue' || taskType === 'plan-task')) {
    const [{ readGithubPromptRequirements }, { buildGithubRequiredCiWait }] = await Promise.all([
      import('./promptSections/githubRequiredCi.js'),
      import('./taskPromptDefaults/catalog/guidance.js'),
    ]);
    const pr = taskType === 'claim-issue' ? '<pr-number>' : '<num>';
    const requirements = await readGithubPromptRequirements(app);
    prompt = prompt.replace(buildGithubRequiredCiWait(pr), () => buildGithubRequiredCiWait(pr, requirements));
  }
  return resolvePromptPlaceholders(prompt, { deferSlashdo });
}

/**
 * The task type's own prompt, stored or shipped, with its placeholders left
 * unresolved: the text the operator configured, before any run data is added.
 * Null when the type has neither.
 */
export async function getTaskPromptTemplate(taskType) {
  taskType = auditDomainFor(taskType);
  const interval = await getTaskInterval(taskType);
  return interval.prompt || getDefaultTaskPrompt(taskType) || null;
}

export async function getTaskPrompt(taskType, { claimFlow = false, claimIssueOptions = null, withSource = false, app = null, deferSlashdo = false } = {}) {
  taskType = auditDomainFor(taskType);
  const interval = await getTaskInterval(taskType);
  const storedDefault = claimFlow && interval.promptSource !== 'user'
    && promptMatchesShippedDefault(interval.prompt, taskType);
  const customized = Boolean(interval.prompt && !storedDefault);
  // Compose only a recognized shipped default. A stored user prompt remains
  // intact, including text that resembles a shipped section or phase heading.
  if (customized) {
    const resolvedPrompt = await resolvePromptPlaceholders(interval.prompt, { deferSlashdo });
    return withSource ? { prompt: resolvedPrompt, composed: false } : resolvedPrompt;
  }
  const composed = Boolean(claimFlow && claimIssueOptions
    && (taskType === 'claim-issue' || taskType === 'claim-issue-gitlab'));
  const resolvedPrompt = await getShippedTaskPrompt(taskType, { claimFlow, claimIssueOptions, app, deferSlashdo });
  return withSource ? { prompt: resolvedPrompt, composed } : resolvedPrompt;
}

/**
 * Get the prompt for a specific pipeline stage.
 * Resolves the promptKey from the stage definition in the task's pipeline config.
 */
export async function getStagePrompt(taskType, stageIndex) {
  const interval = await getTaskInterval(taskType);
  const stages = interval.taskMetadata?.pipeline?.stages;
  const stage = stages?.[stageIndex];
  if (!stage?.promptKey) return getTaskPrompt(taskType);
  const prompt = DEFAULT_TASK_PROMPTS[stage.promptKey];
  if (!prompt) return getTaskPrompt(taskType);
  return resolvePromptPlaceholders(prompt);
}
