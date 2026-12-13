/** Build the prompt that continues or resumes a stored run, split into labelled parts with counts and the model's limit. */

import { assertContentFitsWindow, manuscriptContentBudgetChars } from '../../contextBudget.js';
import { knownContextWindow } from '../providerStatus.js';

// One builder serves both the preview route and the run it previews, so the
// text shown is the text sent. Parts keep their order; the prompt is their join.
export function buildContinuationPrompt({ run, previousPrompt, previousOutput, instructions }) {
  const failed = run?.success === false;
  // Run metadata stores the fix inside the error analysis; a top-level field is legacy.
  const suggestedFix = run?.suggestedFix || run?.errorAnalysis?.suggestedFix || null;
  const sections = [
    { id: 'previous-prompt', label: 'Previous prompt', heading: 'PREVIOUS PROMPT', text: previousPrompt },
    ...(previousOutput || !failed
      ? [{ id: 'previous-output', label: 'Previous output', heading: failed ? 'PREVIOUS OUTPUT (BEFORE FAILURE)' : 'PREVIOUS OUTPUT', text: previousOutput }]
      : []),
    ...(failed ? [{ id: 'error', label: 'Error', heading: 'ERROR', text: run.error || 'Unknown error' }] : []),
    ...(failed && suggestedFix ? [{ id: 'suggested-fix', label: 'Suggested fix', heading: 'SUGGESTED FIX', text: suggestedFix }] : []),
    { id: 'instructions', label: 'New instructions', heading: 'NEW INSTRUCTIONS', text: instructions },
  ];
  const header = failed ? 'RESUMING FAILED RUN:' : 'CONTINUATION OF PREVIOUS CONVERSATION:';
  const prompt = `${header}\n\n${sections.map(s => `--- ${s.heading} ---\n${s.text}`).join('\n\n')}`;
  return {
    prompt,
    chars: prompt.length,
    parts: sections.map(({ id, label, text }) => ({ id, label, text, chars: text.length })),
  };
}

const notFound = (ServerError) => new ServerError('Run to continue was not found', { status: 404, code: 'NOT_FOUND' });

/**
 * Load the stored run and build its continuation. A missing run is a 404; a run
 * that never wrote output continues with an empty output, while any other read
 * failure propagates rather than passing for "no output".
 */
export async function loadContinuation(runnerService, runId, instructions, { ServerError }) {
  const run = await runnerService.getRun(runId);
  if (!run || !Object.keys(run).length) throw notFound(ServerError);
  const previousPrompt = await runnerService.getRunPrompt(runId);
  if (previousPrompt === null) throw notFound(ServerError);
  const previousOutput = await Promise.resolve(runnerService.getRunOutput(runId))
    .catch(err => { if (err?.code === 'ENOENT') return ''; throw err; });
  return buildContinuationPrompt({ run, previousPrompt, previousOutput: previousOutput ?? '', instructions });
}

/**
 * The character budget the selected provider/model allows for one prompt, or
 * null when its context window is unknown (unknown is unconstrained). A blank
 * provider resolves to the active provider, as run creation does.
 */
export async function continuationLimit(providerService, { providerId, model }) {
  if (!providerService) return null;
  const provider = providerId ? await providerService.getProviderById(providerId) : await providerService.getActiveProvider();
  if (!provider) return null;
  const effectiveModel = model || provider.defaultModel || null;
  const contextWindow = knownContextWindow(provider, effectiveModel);
  if (!contextWindow) return null;
  return {
    maxChars: manuscriptContentBudgetChars({ contextWindow }),
    contextWindow,
    providerId: provider.id,
    model: effectiveModel,
  };
}

/** Refuse a continuation over the limit with its count; nothing is cut. */
export function assertContinuationFits(built, limit) {
  if (!limit) return;
  assertContentFitsWindow(built.prompt, { contentMax: limit.maxChars, model: limit.model, label: 'The continuation prompt' });
}
