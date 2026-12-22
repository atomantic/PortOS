/**
 * HTML Pages bench: run installed local models against the fixed creative HTML brief and keep each model's pages as a durable run for side-by-side comparison.
 *
 * A run targets either an installed local model (`backend` + `modelId`, talked to directly) or any configured provider route (`route`: provider, model and effort — API, CLI, or TUI — run through the shared prompt runner with no fallback, so the gallery names what really answered). An MTPLX pack that is downloaded but not serving is a target too: MTPLX is switched to it for the run and switched back after.
 *
 * Each page is also written as a file under `data/html-pages/<runId>/` (`pageFiles.js`) so it can be downloaded or opened by path; the record stays authoritative, and a page whose file is missing gets it written from the record when it is first asked for.
 *
 * Each page is two requests to the run's model: a planning request that expands the brief into a detailed plan, then the page request built from the brief and that plan. Both prompts and the plan are stored on the page so they can be copied and reused on another model.
 *
 * Runs on a local model (a local runtime, or a provider route backed by one) are queued and executed one at a time under the machine-wide heavy-job claim; runs on a hosted provider start at once and run alongside them and each other, each page a separate request. Nothing here runs from boot or a read path: `startRuns` is the only way a model is reached, from an explicit request that named the models and page count. Queued and generating runs are tracked live work (Live activity, the idle verdict and the update preflight see them), so the updater waits for them and navigating away does not cancel them. A run a restart still cut off is reported as failed and never resumed on its own; `resumeRun` re-queues it for its unfinished pages when the person asks. Agentic CLIs are not held to a wall clock; a stall is only a long stretch with no output and no process activity.
 */

import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/paths.js';
import { claimHeavyLocalJob } from '../../lib/heavyJobClaim.js';
import { ASSESSABLE_RUNTIMES, LOCAL_RUNTIMES, isLocalInstanceEndpoint, localEndpointPort, localRuntimeKind } from '../../lib/localProviderRuntime.js';
import { awaitMtplxRequest, mtplxRequestLogPath } from '../../lib/mtplxRequestLog.js';
import { isEmbeddingModel } from '../../lib/localModelHeuristics.js';
import { htmlPagesProviderCapability } from '../../lib/provider/htmlPagesProvider.js';
import { htmlPagesAgentProvider } from '../../lib/provider/htmlPagesAgentMode.js';
import { restrictedOpenCodeExecutable } from '../../lib/provider/restrictedOpenCodeCli.js';
import { bareLocalModelId } from '../../lib/provider/providerModels.js';
import { splashHarnessTarget } from '../../lib/provider/splashHarnessContext.js';
import {
  HTML_BRIEF_MAX_CHARS, HTML_PAGE_DEFAULT_BRIEFS, HTML_PAGES_MAX, htmlPagePlanPrompt, htmlPagePrompt, htmlPagePromptParts, extractHtmlDocument, extractHtmlPagePlan, scoreHtmlPage, scoreHtmlPages,
} from '../../lib/htmlPageBench.js';
import { getCustomChallenge, listCustomChallenges } from './customTasks.js';
import { HTML_STORY_CHALLENGES, htmlStoryDirectedRenderPrompt, htmlStoryIsDirector, htmlStoryMusicChoice, htmlStoryRequests } from '../../lib/htmlStoryBench.js';
import { htmlPagesAllowToolsByDefault } from '../../lib/htmlPagesToolAccess.js';
import { listRuntimeModels } from '../localModelAssessments.js';
import { generate } from '../modelCapabilityTests.js';
import { trackedRenderMap } from '../renderActivity.js';
import { createRun, deleteRun as deleteStoredRun, getRun, listRuns as listStoredRuns, mutateRun } from './db.js';
import { ensurePageFile, pageFileName, removeRunFiles, writePageFile } from './pageFiles.js';
import { isCutPage, recoverCutPage } from './recoverPages.js';
import { chooseHtmlDocument, createHtmlPagesWorkspace, htmlPagesCliDeliveryPrompt, HTML_PAGE_OUTPUT_NAME, readWorkspaceHtml, removeHtmlPagesWorkspace } from './cliDelivery.js';

const ACTIVE = new Set(['queued', 'generating']);
// Thinking models spend most of their budget reasoning before the page starts (8,000 left pages cut off mid-CSS; 24,000 still cut off a 35B thinking model mid-page), and a designed page itself runs several thousand tokens. The cap is a token budget, not a wall clock.
const PAGE_MAX_TOKENS = 48_000;
// Claude Code requires a request allowance. Ask for its documented ceiling
// for custom model IDs; Splash enforces the actual room left in context.
const SPLASH_CLAUDE_MAX_TOKENS = 128_000;
// No wall-clock cap. A run that keeps streaming, writing, or using the process
// tree can take as long as it needs. This is only how long it may sit with
// none of that before it is treated as stalled.
const HTML_PAGE_STALL_MS = 12 * 60 * 60 * 1000;
const htmlPageRunTimeout = (provider) => (provider?.type === 'api' ? Math.max(provider.timeout || 0, HTML_PAGE_STALL_MS) : 0);
const NO_DOCUMENT_ERROR = 'The model did not return a complete HTML document. A page needs a <!doctype html> line, an <html> element, and a closing </html>.';
// Within this share of the cap the model was cut off, not finished.
const TRUNCATION_SHARE = 0.98;
// Higher than the capability tests' 0.2: this brief asks for variety.
const PAGE_TEMPERATURE = 0.8;
// One page stored whole so the gallery can render it; this only bounds a runaway document. A 150-second film with its own
// synthesized score runs to several hundred KB, and one that embeds finished audio runs to megabytes. A larger document is
// refused with an error, never cut: a cut document cannot play.
export const MAX_PAGE_HTML_CHARS = 8_000_000;
// How long a queued run waits for another heavy local job before it reports the machine busy.
const CLAIM_WAIT_MS = 10 * 60 * 1000;

const formatMegabytes = (chars) => `${(chars / 1_000_000).toFixed(1)} MB`;
const runtimeLabel = (id) => LOCAL_RUNTIMES[id]?.label || id;
// Run-source tag for provider routes; classified operational in lib/creativeLatitude.js, so the prompt goes out exactly as the form showed it.
const RUN_SOURCE = 'html-pages-bench';
// MTPLX serves one pack at a time under a short served id; a downloaded pack is named by its Hugging Face repo id.
const isMtplxCheckpoint = (backend, modelId) => backend === 'mtplx' && String(modelId).includes('/');

/** Downloaded MTPLX packs other than the one serving now: each can be run by switching MTPLX to it. Disk only; nothing is started. */
async function mtplxCheckpointModels() {
  const { getMtplxServerStatus } = await import('../mtplxServerManager.js');
  const status = await getMtplxServerStatus({ includeLogs: false }).catch(() => null);
  const serving = status?.running ? status.config?.model : null;
  const cachedRepos = status?.cachedModelRows?.filter((row) => row.valid !== false).map((row) => row.repo)
    ?? status?.cachedModels ?? [];
  return cachedRepos
    .filter((repo) => repo !== serving)
    .map((repo) => ({ backend: 'mtplx', runtimeLabel: runtimeLabel('mtplx'), modelId: repo, offline: false, switchesCheckpoint: true }));
}

// Runs that need the local accelerator, served one at a time. Hosted-provider runs skip it and start at once.
const queue = [];
// Run id → { controller }, from queueing until the run settles. A run this process holds is live; one marked active without a slot was cut off by a restart.
// `runId` is the provider run in flight; a TUI harness's Shell session shares that id.
const liveRuns = trackedRenderMap('html-pages', { noun: 'HTML pages run', link: () => '/html-pages', shellSession: (_id, live) => live?.runId });
let draining = false;
const isCutOff = (run) => ACTIVE.has(run.status) && !liveRuns.has(run.id);

/** Installed chat models and prompt defaults for the Create form. No model is called. */
export async function listSelectableModels() {
  const listed = await Promise.all(ASSESSABLE_RUNTIMES.map(async (runtime) => [runtime, await listRuntimeModels(runtime)]));
  const models = [];
  const listErrors = [];
  for (const [runtime, result] of listed) {
    if (result.error) listErrors.push({ id: runtime, label: runtimeLabel(runtime), error: result.error, offline: Boolean(result.offline) });
    // An offline MTPLX lists its downloaded packs, which mtplxCheckpointModels offers as runnable instead.
    if (runtime === 'mtplx' && result.offline) continue;
    for (const model of result.models || []) {
      if (!model?.id || isEmbeddingModel(model.id)) continue;
      models.push({ backend: runtime, runtimeLabel: runtimeLabel(runtime), modelId: model.id, offline: Boolean(result.offline) });
    }
  }
  if (ASSESSABLE_RUNTIMES.includes('mtplx')) models.push(...await mtplxCheckpointModels());
  return {
    models,
    listErrors,
    // What the form starts with, and the fixed text PortOS adds around each brief, so the form can show the exact prompt that will be sent.
    defaultPages: [...HTML_PAGE_DEFAULT_BRIEFS],
    promptParts: htmlPagePromptParts(),
    storyChallenges: [...HTML_STORY_CHALLENGES, ...await listCustomChallenges().catch((err) => {
      console.log(`🧩 HTML pages: custom benchmark tasks not listed (${err.message})`);
      return [];
    })],
    pageCountMax: HTML_PAGES_MAX,
    briefMaxChars: HTML_BRIEF_MAX_CHARS,
  };
}

/** A run without its generated HTML, plans and prompts: the list refetches on every progress event, and the pages are read one run at a time. */
export const summarizeRun = ({ prompts, planPrompts, ...run }) => ({
  ...run,
  pages: (run.pages || []).map(({ html, plan, planPrompt, prompt, ...page }) => {
    const musicChoice = htmlStoryMusicChoice(html);
    return musicChoice ? { ...page, musicChoice } : page;
  }),
});

/** Stored run summaries, newest first. A run still marked active that this process is not working on was cut off by a restart. */
export async function listRuns() {
  const runs = await listStoredRuns();
  const current = await Promise.all(runs.map(async (run) => {
    if (!isCutOff(run)) return run;
    try {
      return await markInterrupted(run.id);
    } catch (err) {
      // Soft-deleted between the list and the reconcile. Omit it; a 404 here must not fail the whole page.
      if (err?.status === 404 || err?.code === 'NOT_FOUND') return null;
      throw err;
    }
  }));
  return current.filter(Boolean).map(summarizeRun);
}

const markInterrupted = (id) => mutateRun(id, (current) => (ACTIVE.has(current.status)
  ? { ...current, status: 'failed', error: 'Interrupted by a server restart before it finished', finishedAt: new Date().toISOString() }
  : null));

export const readRun = async (id) => {
  const run = await getRun(id);
  if (!run) throw new ServerError('HTML pages run not found', { status: 404, code: 'NOT_FOUND' });
  return isCutOff(run) ? markInterrupted(id) : run;
};

/** Whether a provider route runs on this machine's accelerator: a known local runtime, or any provider whose endpoint is on this machine. */
const routeUsesAccelerator = (provider) => Boolean(localRuntimeKind(provider)) || isLocalInstanceEndpoint(provider?.endpoint);

/** Check the current configuration each time a route is admitted or dispatched. */
async function requireRouteProvider({ providerId, providerName = providerId, model, effort }) {
  const { getProviderById } = await import('../provider/providers.js');
  const provider = await getProviderById(providerId).catch(() => null);
  const resolvedModel = model || provider?.defaultModel || null;
  const capability = htmlPagesProviderCapability(provider, resolvedModel, effort);
  if (!capability) {
    throw new ServerError(`Provider ${providerName} is unavailable. Re-enable it or start a new run with another provider.`, {
      status: 409, code: 'HTML_PAGES_PROVIDER_UNAVAILABLE',
    });
  }
  return { provider, model: resolvedModel, capability };
}

async function resolveRoute({ providerId, model, effort, allowTools }) {
  const { provider, model: resolvedModel, capability } = await requireRouteProvider({ providerId, model, effort });
  const requested = typeof allowTools === 'boolean' ? allowTools : htmlPagesAllowToolsByDefault(provider);
  const forced = capability.kind === 'opencode-mtplx';
  return {
    route: { providerId, providerName: provider.name || providerId, model: resolvedModel, effort: effort || null },
    local: routeUsesAccelerator(provider),
    allowTools: forced ? false : requested,
    toolAccess: forced ? 'forced' : (requested ? 'full' : 'restricted'),
  };
}

/**
 * Queue one run per selected local model and per provider route. Local models are checked against what is installed right now and routes against the configured providers, so a typo or a stopped runtime is a 409 up front rather than a failed run later.
 */
export async function startRuns({ models = [], routes = [], pages, storyChallenge }) {
  const { models: installed } = await listSelectableModels();
  const missing = models.filter((m) => !installed.some((i) => i.backend === m.backend && i.modelId === m.modelId));
  if (missing.length) {
    throw new ServerError(`${missing[0].modelId} is not installed on ${runtimeLabel(missing[0].backend)}`, {
      status: 409, code: 'HTML_PAGES_MODEL_UNAVAILABLE', context: { missing: missing.length },
    });
  }
  const resolvedRoutes = await Promise.all(routes.map(resolveRoute));
  // The exact planning request each page sends is recorded on the run, so a later change to the fixed text never rewrites what an old run was asked; the page request, which carries the model's plan, is recorded on each page.
  const challenge = storyChallenge == null ? null
    : HTML_STORY_CHALLENGES.find(({ id }) => id === storyChallenge) || await getCustomChallenge(storyChallenge);
  if (storyChallenge != null && !challenge) {
    throw new ServerError('That benchmark task no longer exists', { status: 404, code: 'HTML_STORY_TASK_NOT_FOUND' });
  }
  if (challenge?.mode === 'fixed' && pages !== undefined) {
    throw new ServerError('A locked-brief task takes no seed', { status: 400, code: 'HTML_STORY_SEED_FORBIDDEN' });
  }
  const themes = challenge ? [pages?.[0] ?? challenge.brief] : pages;
  const storyRequests = challenge ? htmlStoryRequests(challenge, themes[0]) : null;
  // A custom task is copied onto the run, so editing or deleting the task never changes how the run reads.
  const storyTask = challenge?.custom
    ? { id: challenge.id, mode: challenge.mode, durationSec: challenge.durationSec, label: challenge.label, runLabel: challenge.runLabel }
    : null;
  const planPrompts = storyRequests ? (storyRequests.plan ? [storyRequests.plan] : null) : themes.map(htmlPagePlanPrompt);
  const runs = [];
  const targets = [
    ...models.map((m) => {
      const allowTools = m.allowTools === true;
      return { local: true, target: { backend: m.backend, modelId: m.modelId, route: null, allowTools, toolAccess: allowTools ? 'full' : 'restricted' } };
    }),
    ...resolvedRoutes.map(({ route, local, allowTools, toolAccess }) => ({
      local, target: { backend: 'provider', modelId: route.model || route.providerName, route, allowTools, toolAccess },
    })),
  ];
  // Each run is dispatched as soon as it is stored, so one that a later createRun failure leaves behind still runs and clears Live activity.
  for (const { local, target } of targets) {
    const run = await createRun({
      ...target, pageCount: themes.length, themes, planPrompts,
      ...(storyRequests ? { storyChallenge, prompts: [storyRequests.render] } : {}),
      ...(storyTask ? { storyTask } : {}),
    });
    liveRuns.set(run.id, { controller: new AbortController() });
    dispatch(run.id, local);
    runs.push(run);
  }
  console.log(`🧩 HTML pages: queued ${runs.length} run${runs.length === 1 ? '' : 's'} of ${themes.length} page${themes.length === 1 ? '' : 's'}`);
  return runs;
}

const pagePasses = (page) => Boolean(page?.html) && page.passed === page.total;

/** A run worth retrying: failed or cut off (a queued/generating row nothing is working on, which resumeRun has already ruled out), or finished with a page that did not pass every check. */
const isRetryable = (run) => run.status !== 'complete' || run.pages.some((page) => !pagePasses(page));

/** Start a live run: a local-model run joins the serial accelerator queue, a hosted-provider run starts now. */
function dispatch(id, local) {
  if (local) {
    queue.push(id);
    void drain();
    return;
  }
  void settle(id, processRun(id, { usesAccelerator: false }));
}

const settle = (id, work) => work
  .catch((err) => console.log(`🧩 HTML pages: run ${id} stopped: ${err.message}`))
  .finally(() => liveRuns.delete(id));

/**
 * Re-queue a failed or cut-off run, or a finished one with a page that failed a check, on the same model with the prompts it recorded. It first restores cut pages from saved provider output (`recoverPages.js`), keeps every page that passes every check in its place, and regenerates only the rest. Only an explicit request reaches here.
 */
export async function resumeRun(id) {
  if (liveRuns.has(id)) throw new ServerError('That run is already queued or generating', { status: 409, code: 'HTML_PAGES_RUN_ACTIVE' });
  // Held before the write so a concurrent read cannot see the re-queued row as cut off.
  liveRuns.set(id, { controller: new AbortController() });
  let run;
  let local = true;
  try {
    const saved = await getRun(id);
    const recovered = saved && !saved.deleted ? await recoverCutPages(saved) : new Map();
    if (recovered.size) {
      run = await mutateRun(id, (current) => withRecoveredPages(current, recovered));
      await writeRecoveredPageFiles(run, recovered);
      if (!isRetryable(run)) {
        liveRuns.delete(id);
        console.log(`🧩 HTML pages: recovered ${recovered.size} cut page(s) of ${run.modelId} from saved run output; nothing left to retry`);
        return summarizeRun(run);
      }
    }
    if (saved && !saved.deleted && isRetryable(run || saved) && saved.route) {
      local = routeUsesAccelerator((await requireRouteProvider(saved.route)).provider);
    }
    run = await mutateRun(id, (current) => {
      if (!isRetryable(current)) return null;
      // Every page keeps its place: a passing page (a recovered one too) is kept, and the run regenerates only the rest.
      return {
        ...current, status: 'queued', progress: { done: current.pages.filter(pagePasses).length, total: current.pageCount }, detail: null, error: null, finishedAt: null,
      };
    });
  } catch (err) {
    liveRuns.delete(id);
    throw err;
  }
  if (run.status !== 'queued') {
    liveRuns.delete(id);
    throw new ServerError('Only a failed run, or one with a page that failed a check, can be retried', { status: 409, code: 'HTML_PAGES_RUN_NOT_RESUMABLE' });
  }
  console.log(`🧩 HTML pages: resuming ${run.modelId}, ${run.pageCount - run.pages.filter(pagePasses).length} of ${run.pageCount} page(s) to generate`);
  dispatch(id, local);
  return summarizeRun(run);
}

/** Index → complete document, for each cut page a saved provider run output still holds whole. */
async function recoverCutPages(run) {
  const recovered = new Map();
  if (!(run.pages || []).some(isCutPage)) return recovered;
  const { listRuns: listProviderRuns, getRunOutput } = await import('../runner.js');
  for (const [index, page] of run.pages.entries()) {
    const html = await recoverCutPage(run, page, { listRuns: listProviderRuns, getRunOutput, source: RUN_SOURCE, maxChars: MAX_PAGE_HTML_CHARS })
      .catch((err) => { console.log(`🧩 HTML pages: could not read saved output for page ${index + 1} of ${run.id} (${err.message})`); return null; });
    if (html) recovered.set(index, html);
  }
  return recovered;
}

/** The run with its recovered pages whole and rescored. Only a page still holding the text it was recovered from is replaced. */
function withRecoveredPages(current, recovered) {
  const pages = current.pages.map((page, index) => {
    const html = recovered.get(index);
    if (!html || !isCutPage(page) || !html.startsWith(page.html)) return page;
    return { ...page, html, ...scoreHtmlPage(html), error: null };
  });
  // A run missing pages stays as it was, so the retry still generates the rest.
  if (pages.length < current.pageCount) return { ...current, pages };
  const detail = scoreHtmlPages(pages);
  return { ...current, pages, detail, status: 'complete', error: detail.rendered === 0 ? (pages[0]?.error || current.error) : null };
}

async function writeRecoveredPageFiles(run, recovered) {
  for (const index of recovered.keys()) {
    const page = run.pages[index];
    if (page?.html) await writePageFile(run.id, index, page.theme, page.html).catch((err) => console.log(`🧩 HTML pages: recovered page ${index + 1} of ${run.id} kept in the record only (file write failed: ${err.message})`));
  }
}

/** Soft-delete a run. A run still generating is stopped first. */
export async function removeRun(id) {
  const index = queue.indexOf(id);
  if (index >= 0) {
    queue.splice(index, 1);
    liveRuns.delete(id);
  }
  liveRuns.get(id)?.controller.abort();
  const deleted = await deleteStoredRun(id);
  await removeRunFiles(id).catch((err) => console.log(`🧩 HTML pages: run ${id} deleted, its page files were not (${err.message})`));
  return deleted;
}

/** The file for one page of a stored run, written from the record if it is missing: its absolute path and download name. 404 for a run or page with no HTML. */
export async function pageFile(id, index) {
  const run = await readRun(id);
  const path = await ensurePageFile(run, index);
  if (!path) throw new ServerError('That page has no HTML', { status: 404, code: 'HTML_PAGES_PAGE_NOT_FOUND' });
  return { path, fileName: pageFileName(index, run.pages[index].theme) };
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const id = queue.shift();
      await settle(id, processRun(id, { usesAccelerator: true }));
    }
  } finally {
    draining = false;
  }
}

async function processRun(id, { usesAccelerator }) {
  const run = await getRun(id);
  if (!run || run.deleted || run.status !== 'queued') return;
  const { controller } = liveRuns.get(id);
  let claim = null;
  try {
    // Delete aborts this controller. Leave before taking the accelerator, and
    // again as soon as the wait returns, so a deleted run does not hold the
    // machine lock or the serial queue for the rest of the claim budget.
    if (controller.signal.aborted) return;
    // Only a local model uses the accelerator; a hosted provider neither waits for it nor holds it.
    if (usesAccelerator) {
      claim = await claimHeavyLocalJob({
        kind: 'html pages bench', id: `${run.backend}/${run.modelId}`, timeoutMs: CLAIM_WAIT_MS, signal: controller.signal,
      });
      if (controller.signal.aborted || claim.aborted) return;
      if (!claim.ok) throw new ServerError(claim.message, { status: 409, code: 'HEAVY_LOCAL_JOB_BUSY' });
    }
    await mutateRun(id, (c) => ({ ...c, status: 'generating', startedAt: new Date().toISOString() }));
    console.log(`🧩 HTML pages: ${run.modelId} on ${run.route?.providerName || runtimeLabel(run.backend)} — ${run.themes.filter((_, index) => !pagePasses(run.pages[index])).length} page(s)`);

    const noHtmlError = 'Model returned no HTML';
    const generatePages = async (send) => {
      for (const [index, theme] of run.themes.entries()) {
        // A resumed run keeps every page that already passed, wherever it sits, and redoes the rest in place.
        if (pagePasses(run.pages[index])) continue;
        if (controller.signal.aborted) return;
        // A run stored before the plan step recorded its page prompts up front and has no planning request.
        const planPrompt = run.planPrompts?.[index] ?? null;
        let plan = null;
        let planError = null;
        let planElapsedMs = null;
        if (planPrompt) {
          const planStartedAt = Date.now();
          const planned = await send(planPrompt);
          if (controller.signal.aborted) return;
          // A reply that came back with an error may carry partial text; it is not a plan.
          plan = planned?.error ? null : (extractHtmlPagePlan(planned?.text) || null);
          // A failed plan step degrades to the brief alone; the page records why, and its prompt shows what was really sent.
          planError = plan ? null : (planned?.error || 'The plan step returned no plan');
          planElapsedMs = Math.max(0, Date.now() - planStartedAt);
        }
        const savedPrompt = run.prompts?.[index];
        const director = run.storyTask ? run.storyTask.mode === 'director' : htmlStoryIsDirector(run.storyChallenge);
        const prompt = director
          ? (plan ? htmlStoryDirectedRenderPrompt(plan, savedPrompt) : null)
          : (planPrompt ? htmlPagePrompt(theme, plan) : (savedPrompt ?? htmlPagePrompt(theme)));
        const startedAt = Date.now();
        // An absent director brief is a failed creative stage, not a baseline render.
        const result = prompt ? await send(prompt, { captureOutputLimit: true, expectDocument: true }) : { error: `Director stage failed: ${planError}` };
        if (controller.signal.aborted) return;
        // Cut to the document, never repaired: a truncated page must read as truncated.
        const replyText = String(result?.text || '');
        const extracted = extractHtmlDocument(replyText);
        const oversized = extracted.length > MAX_PAGE_HTML_CHARS;
        const html = oversized ? '' : extracted;
        const limit = html ? null : result?.reasoningOutputLimit;
        const missingHtmlError = oversized
          ? `The document is ${formatMegabytes(extracted.length)}, over the ${formatMegabytes(MAX_PAGE_HTML_CHARS)} page limit.`
          : limit
            ? `Model returned no HTML. The first turn reached the ${limit.outputTokens}-token output limit, using ${limit.thinkingTokens} tokens on thinking and returning no answer text.`
            : (replyText.trim() ? NO_DOCUMENT_ERROR : noHtmlError);
        const page = {
          theme,
          html,
          ...scoreHtmlPage(html),
          error: result?.error || (html ? null : missingHtmlError),
          // The runtime reported using (nearly) the whole token budget: the page, or the reasoning before it, was cut off.
          hitTokenLimit: limit ? true : Number.isFinite(result?.timings?.completionTokens) ? result.timings.completionTokens >= PAGE_MAX_TOKENS * TRUNCATION_SHARE : null,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          tokensPerSecond: result?.timings?.tokensPerSecond ?? null,
          // Runtime count, or the exhausted first turn when it explains a missing page.
          completionTokens: limit?.outputTokens ?? (Number.isFinite(result?.timings?.completionTokens) ? result.timings.completionTokens : null),
          finishedAt: new Date().toISOString(),
          // Exactly what each request sent and what the plan step returned, so both can be copied and reused on another model.
          planPrompt,
          plan,
          planError,
          planElapsedMs,
          prompt: result?.prompt || prompt,
          // The provider run that wrote the page, whose saved output holds the whole reply.
          ...(result?.agentRunId ? { agentRunId: result.agentRunId } : {}),
        };
        await mutateRun(id, (c) => {
          const pages = [...c.pages];
          pages[index] = page;
          return { ...c, pages, progress: { done: pages.filter((p, i) => i <= index || pagePasses(p)).length, total: c.pageCount } };
        });
        // The record is what counts; a file that could not be written is written from it when first asked for.
        if (html) await writePageFile(id, index, theme, html).catch((err) => console.log(`🧩 HTML pages: page ${index + 1} of ${id} kept in the record only (file write failed: ${err.message})`));
      }
    };
    const local = (modelId) => (prompt) => generate({
      backend: run.backend, modelId, prompt, maxTokens: PAGE_MAX_TOKENS,
      temperature: PAGE_TEMPERATURE, timeoutMs: HTML_PAGE_STALL_MS, progressBound: true, signal: controller.signal,
    });
    if (run.route) {
      await generatePages((prompt, options) => generateViaProvider(run.route, prompt, controller.signal, {
        ...options, allowTools: run.allowTools,
        onRunCreated: (runId) => { const live = liveRuns.get(id); if (live) live.runId = runId; },
      }));
    } else if (isMtplxCheckpoint(run.backend, run.modelId)) {
      const { runOnMtplxCheckpoint } = await import('../mtplxServerManager.js');
      await runOnMtplxCheckpoint(run.modelId, (served) => generatePages(local(served || run.modelId)), { signal: controller.signal });
    } else {
      await generatePages(local(run.modelId));
    }
    if (controller.signal.aborted) return;

    await mutateRun(id, (c) => {
      const detail = scoreHtmlPages(c.pages);
      const failedAll = detail.rendered === 0;
      return {
        ...c,
        status: failedAll ? 'failed' : 'complete',
        detail,
        error: failedAll ? (c.pages[0]?.error || noHtmlError) : null,
        finishedAt: new Date().toISOString(),
      };
    });
  } catch (err) {
    if (controller.signal.aborted) return;
    console.log(`🧩 HTML pages: ${run.modelId} failed: ${err.message}`);
    await mutateRun(id, (c) => (c.deleted ? null : { ...c, status: 'failed', error: err.message, finishedAt: new Date().toISOString() })).catch(() => null);
  } finally {
    await claim?.release?.();
  }
}

const TIMEOUT_MESSAGE = /timed out|timeout/i;

/**
 * The benchmark error for a local MTPLX run that produced output tokens but no answer: it timed out with no answer text and MTPLX's own request log holds exactly one request, cancelled by this run and begun after it, with output tokens. Null keeps the caller's generic timeout, so a concurrent client, a missing log or a different model never produces a claim. Only the completion counter is read; the model, effort and prompt of the run are untouched.
 */
async function reasoningOnlyTimeoutError({ provider, route, capability, message, startedAtMs, aborted }) {
  if (aborted || !TIMEOUT_MESSAGE.test(message)) return null;
  const openCode = capability.kind === 'opencode-mtplx';
  let endpoint = capability.endpoint;
  if (!openCode) {
    const { isMtplxProvider } = await import('../mtplxServerManager.js');
    if (!isMtplxProvider(provider)) return null;
    endpoint = provider.endpoint;
  }
  const port = localEndpointPort(endpoint);
  if (!port) return null;
  const model = openCode ? bareLocalModelId(route.model, 'mtplx') : route.model || null;
  const attribution = await awaitMtplxRequest({ logPath: mtplxRequestLogPath(port), startedAtMs, endedAtMs: Date.now(), model }).catch(() => null);
  if (attribution?.status !== 'matched' || !(attribution.completionTokens > 0)) return null;
  return `${message} The run ended reasoning-only: MTPLX generated ${attribution.completionTokens} completion tokens before the deadline and no answer text was received.`;
}

/**
 * One page through a provider route: the configured provider, model and effort exactly as picked, with no fallback (the gallery must name what answered).
 * Agentic CLIs run in agent mode, in a private directory, and may write `page.html` or use subagents. The isolated MTPLX OpenCode recipe stays tool-free. API runs have no process. There is no wall-clock cap.
 * Resolves to the same `{ text, error, timings }` shape `generate` does. `text` is a recovered document when the agent wrote one, otherwise the reply.
 */
async function generateViaProvider(route, prompt, signal, { captureOutputLimit = false, expectDocument = false, allowTools, onRunCreated } = {}) {
  const [{ runPromptThroughProvider }, { stopRun }] = await Promise.all([
    import('../promptRunner.js'), import('../runner.js'),
  ]);
  // A provider can change after queueing or between the plan and page requests.
  const { provider, capability, model } = await requireRouteProvider(route);
  signal.throwIfAborted();
  const isolateMtplxOpenCode = capability.kind === 'opencode-mtplx'
    && Boolean(await restrictedOpenCodeExecutable(provider.command, PATHS.data));
  signal.throwIfAborted();
  // A missing choice uses the provider default. OpenCode on MTPLX cannot leave tool-free mode.
  const requestedTools = isolateMtplxOpenCode ? false : (typeof allowTools === 'boolean' ? allowTools : htmlPagesAllowToolsByDefault(provider));
  const agentCli = requestedTools && !isolateMtplxOpenCode && provider.type !== 'api';
  const toolFree = !agentCli && provider.type !== 'api';
  const workspace = agentCli && expectDocument ? await createHtmlPagesWorkspace() : null;
  const outputPath = workspace ? `${workspace}/${HTML_PAGE_OUTPUT_NAME}` : null;
  const sentPrompt = outputPath ? htmlPagesCliDeliveryPrompt(prompt, outputPath) : prompt;
  let runId = null;
  const stop = () => { if (runId) stopRun(runId).catch(() => { /* best-effort cancel */ }); };
  signal.addEventListener('abort', stop, { once: true });
  const startedAtMs = Date.now();
  const launchProvider = isolateMtplxOpenCode ? { ...provider, args: [] } : (agentCli ? htmlPagesAgentProvider(provider) : provider);
  try {
    const splashClaude = splashHarnessTarget(provider, model)?.kind === 'claude';
    const runOnce = (body) => runPromptThroughProvider({
      // The restricted recipe is fresh. Saved argv model or variant pins
      // cannot take precedence over the run's recorded selection.
      provider: launchProvider,
      model: route.model || undefined, effort: route.effort || undefined, prompt: body,
      source: RUN_SOURCE, timeout: htmlPageRunTimeout, stallTimeoutMs: HTML_PAGE_STALL_MS, absoluteTimeoutMs: 0,
      allowFallback: false, reportFailure: false, toolFree, cwd: workspace || PATHS.data,
      ...(isolateMtplxOpenCode ? { isolateMtplxOpenCode } : {}),
      ...(splashClaude ? { maxTokens: SPLASH_CLAUDE_MAX_TOKENS, ...(captureOutputLimit && toolFree ? { captureClaudeOutputLimit: true } : {}) } : {}),
      beforeExecute: async () => {
        const { provider: current } = await requireRouteProvider(route);
        if (!isDeepStrictEqual(current, provider) || current.apiKey !== provider.apiKey) {
          throw new ServerError('The HTML Pages provider changed during dispatch. Resume the run to use its current configuration.', {
            status: 409, code: 'HTML_PAGES_PROVIDER_CHANGED',
          });
        }
        signal.throwIfAborted();
      },
      onRunCreated: (createdId) => { runId = createdId; onRunCreated?.(createdId); if (signal.aborted) stop(); },
    });
    let usedPrompt = sentPrompt;
    let result = await runOnce(usedPrompt);
    let files = workspace ? await readWorkspaceHtml(workspace) : [];
    const replyOf = (value) => String(value?.text || '').split(usedPrompt).join('').split(sentPrompt).join('').split(prompt).join('');
    let chosen = chooseHtmlDocument({ reply: replyOf(result), files });
    if (expectDocument && !chosen && !signal.aborted) {
      usedPrompt = outputPath
        ? `${sentPrompt}\n\nThe previous reply was not an HTML document. Write the complete document to the output file.`
        : `${sentPrompt}\n\nThe previous reply was not an HTML document. Reply with only the complete document, beginning with a line that is <!doctype html>, then an <html> element, and close it with </html>.`;
      result = await runOnce(usedPrompt);
      files = workspace ? await readWorkspaceHtml(workspace) : files;
      chosen = chooseHtmlDocument({ reply: replyOf(result), files }) || chosen;
    }
    // A CLI transcript can echo the prompt, whose rules mention `<!doctype html>`; drop it so only the reply is read.
    return {
      text: chosen || replyOf(result), error: null, timings: null, prompt: usedPrompt, agentRunId: runId,
      ...(result?.reasoningOutputLimit ? { reasoningOutputLimit: result.reasoningOutputLimit } : {}),
    };
  } catch (err) {
    const message = err?.message || 'The provider run failed';
    const files = workspace ? await readWorkspaceHtml(workspace).catch(() => []) : [];
    const chosen = chooseHtmlDocument({ files });
    if (chosen) return { text: chosen, error: null, timings: null, prompt: sentPrompt, agentRunId: runId };
    return { text: '', error: await reasoningOnlyTimeoutError({ provider, route, capability, message, startedAtMs, aborted: signal.aborted }) ?? message, timings: null, prompt: sentPrompt };
  } finally {
    signal.removeEventListener('abort', stop);
    if (workspace) await removeHtmlPagesWorkspace(workspace).catch(() => {});
  }
}
