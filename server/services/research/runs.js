/**
 * Research a question on the web with the agent the user picked, and save the cited report (#28167).
 *
 * Containment: web pages are untrusted and can carry instructions, so the agent gets web search and
 * page reading and nothing else (`webOnly`, see `webOnlyOneShotArgs`), in an empty scratch directory.
 * Its answer is stored as text and shown inertly; PortOS never acts on it. Failures are not handed to
 * the investigation queue, because that would put page text in front of an agent that has tools.
 * Every run starts from a request or a schedule the user set. Nothing here runs at boot or when a page is opened.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { RESEARCH_DEPTHS, RESEARCH_MAX_ACTIVE } from '../../lib/brain/researchSpec.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { isWebOnlyOneShotProvider } from '../../lib/provider/providerVendors.js';
import { providerLabel } from '../../lib/provider/providerTypes.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { assertResearchEnabled } from './feature.js';
import { buildResearchPrompt } from './prompt.js';
import { parseResearchReport } from './reportParser.js';
import { notifyScheduledVersion } from './scheduledNotice.js';
import { cancelSourceChecks, startSourceCheck } from './sourceChecks.js';
import { insertRunningReport, interruptUnfinishedReports, pruneVersions, readReport, researchQuestionKey, setReportRun, settleReport } from './store.js';

const PROBLEM_MAX_CHARS = 500;

export const deps = {
  resolve: async (args) => (await import('../promptRunner.js')).resolveProviderAndModel(args),
  run: async (args) => (await import('../promptRunner.js')).runPromptThroughProvider(args),
};

// Report id to `{ key, controller, status }`, for the runs this process owns.
const active = new Map();

/** Mark reports that say `running` but have no run in this process, such as after a restart. Starts nothing. */
export async function settleInterruptedResearch() {
  const ids = await interruptUnfinishedReports([...active.keys()]);
  for (const id of ids) await notifyScheduledVersion(id);
  return ids;
}

export function requireHostControl(hasHostControl) {
  if (hasHostControl !== true) {
    throw new ServerError('Research starts an agent on this machine, so it needs host control: an operator session, or a local connection when no password is set.', { status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
  }
}

async function resolveResearchProvider({ providerId, model }, hasHostControl) {
  const { provider, selectedModel } = await deps.resolve({ providerId, model: model || undefined });
  if (!provider) throw new ServerError('The selected provider is unavailable.', { status: 400, code: 'NO_PROVIDER' });
  if (provider.type === PROVIDER_TYPES.API) {
    throw new ServerError(`Provider '${providerLabel(provider)}' is a direct API model with no web search. Pick an agent CLI that can search the web with its other tools off, such as Claude Code.`, { status: 422, code: 'RESEARCH_NEEDS_WEB_SEARCH' });
  }
  if (!isWebOnlyOneShotProvider(provider)) {
    throw new ServerError(`Provider '${providerLabel(provider)}' cannot search the web with its other tools off. Pick the Claude Code CLI.`, { status: 422, code: 'RESEARCH_NEEDS_WEB_ONLY' });
  }
  requireHostControl(hasHostControl);
  return { provider, model: selectedModel };
}

/** Take a slot without yielding, so two requests can never both pass the checks. */
function reserve(id, question) {
  const key = researchQuestionKey(question);
  if ([...active.values()].some((run) => run.key === key)) {
    throw new ServerError('This question is already being researched.', { status: 409, code: 'RESEARCH_RUNNING' });
  }
  if (active.size >= RESEARCH_MAX_ACTIVE) {
    throw new ServerError(`${RESEARCH_MAX_ACTIVE} questions are already being researched. Wait for one to finish or cancel it.`, { status: 409, code: 'RESEARCH_BUSY' });
  }
  const run = { key, controller: new AbortController(), status: 'running' };
  active.set(id, run);
  return run;
}

/** What the answer becomes: a cited report, a partial one with its raw text, or a failure. */
function readAnswer(text) {
  if (typeof text !== 'string' || !text.trim()) return { status: 'failed', problem: 'The agent finished without an answer.' };
  const parsed = parseResearchReport(text);
  return parsed.ok
    ? { status: 'complete', body: parsed.body, sources: parsed.sources }
    : { status: 'partial', rawText: text, problem: parsed.problem };
}

async function runAgent(id, run, { provider, model, effort, depth, sentPrompt }) {
  const cwd = await mkdtemp(join(tmpdir(), 'portos-web-research-'));
  try {
    return await runCancellablePrompt(deps.run, {
      provider, model, effort: effort || undefined, prompt: sentPrompt, source: 'brain-research',
      webOnly: true, allowFallback: false, reportFailure: false, cwd, timeout: RESEARCH_DEPTHS[depth].minutes * 60_000,
      onRunCreated: (runId) => {
        run.runId = runId;
        setReportRun(id, runId).catch((error) => console.error(`❌ Research ${id} could not record its run: ${error.code || error.message}`));
      },
    }, run.controller.signal);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch((error) => console.error(`❌ Research scratch folder was not removed: ${error.code || error.message}`));
  }
}

async function execute(id, run, request) {
  let outcome;
  try {
    const result = await runAgent(id, run, request);
    outcome = { ...readAnswer(result?.text), model: result?.model ?? null };
  } catch (error) {
    const { aborted } = run.controller.signal;
    // A restart ended the process: leave the row for the next boot to mark interrupted.
    if (!aborted && isHostShuttingDown()) return;
    // `canceled` without an abort is a stop from the Runs page.
    outcome = aborted || error?.canceled === true
      ? { status: 'cancelled', problem: run.cancelReason ?? null }
      : { status: 'failed', problem: String(error?.message || 'Research failed').slice(0, PROBLEM_MAX_CHARS) };
  }
  run.status = 'saving';
  const saved = await settleReport(id, { ...outcome, runId: run.runId ?? null });
  console.log(`🔎 Research ${id} finished: ${outcome.status}`);
  if (!saved) return;
  // Not awaited: checking must not hold a research slot. Its failure leaves the report as it is.
  if (saved.status === 'complete') {
    void startSourceCheck(id).catch((error) => console.error(`❌ Research ${id} sources were not checked: ${error.code || error.message}`));
  }
  // Before pruning, so the version it is compared with is still there.
  await notifyScheduledVersion(id);
  await pruneVersions(saved.seriesId);
}

/**
 * Start one research run. Answers with the saved `running` report; the result arrives as a
 * `brain:research:changed` event. `seriesId` saves it as a new version of that report.
 */
export async function startResearch(input, { hasHostControl = false, seriesId, scheduled } = {}) {
  const id = randomUUID();
  const { provider, model } = await resolveResearchProvider(input, hasHostControl);
  const run = reserve(id, input.question);
  let report;
  const { sentPrompt, promptAdditions } = buildResearchPrompt(input);
  try {
    // After the reservation, so turning the feature off cannot miss this run.
    await assertResearchEnabled();
    // A row whose process is gone (its final save failed) must not hold its question.
    await settleInterruptedResearch();
    report = await insertRunningReport({ id, question: input.question, depth: input.depth, providerId: provider.id, model, effort: input.effort, sentPrompt, promptAdditions, seriesId, scheduled });
  } catch (error) {
    active.delete(id);
    throw error;
  }
  void execute(id, run, { provider, model, effort: input.effort, depth: input.depth, sentPrompt })
    .catch((error) => console.error(`❌ Research ${id} could not be saved: ${error.code || error.message}`))
    .finally(() => active.delete(id));
  return report;
}

/** Ask a report's question again with the same settings, as a new version. The earlier versions stay. */
export async function refreshResearch(reportId, { hasHostControl, scheduled } = {}) {
  const { question, depth, providerId, model, effort, seriesId } = await readReport(reportId);
  return startResearch({ question, depth, providerId, model, effort }, { hasHostControl, seriesId, scheduled });
}

/** Stop a run. The report becomes `cancelled` once its process has ended. */
export async function cancelResearch(id, reason = null) {
  const run = active.get(id);
  if (!run) {
    // A row without a process is stuck, not running: settle it.
    const settled = await settleInterruptedResearch();
    return settled.includes(id) ? { ok: true, id } : false;
  }
  if (run.status === 'saving') return CANCEL_ALREADY_TERMINAL;
  run.cancelReason = reason;
  run.controller.abort();
  return { ok: true, id };
}

/** Turning the feature off stops its runs and source checks. Each settles as `cancelled` when its process has ended. */
export async function reconcileResearch({ enabled }) {
  if (enabled) return;
  cancelSourceChecks();
  await Promise.all([...active.keys()].map((id) => cancelResearch(id, 'Web research was turned off.')));
}
