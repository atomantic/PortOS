/** FableLoom workflow record lookup, stage options, and request-scoped AI status. */

import { CHARS_PER_TOKEN, usableInputTokens } from '../../lib/contextBudget.js';
import { asArray } from '../../lib/arrayUtils.js';
import { trimTo } from '../../lib/textUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { startAIOp } from '../aiStatusEvents.js';
import { buildPrompt } from '../promptService.js';
import { resolveStageContext, runStagedLLM } from '../stageRunner.js';
import { getLoom } from './records.js';

export const aiShapeError = (message) =>
  new ServerError(message, { status: 502, code: 'AI_RESPONSE_INVALID' });

/** The non-empty strings of a list in a model's answer, trimmed and at most `limit` of them. */
export const analysisStrings = (value, limit = 12) => asArray(value)
  .filter((item) => typeof item === 'string')
  .map((item) => trimTo(item, 1000))
  .filter(Boolean)
  .slice(0, limit);

export const requireLoom = async (loomId) => {
  const loom = await getLoom(loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  return loom;
};

export const llmOptions = ({ providerId, model, effort } = {}, source) => ({
  source,
  returnsJson: true,
  ...(providerId ? { providerOverride: providerId } : {}),
  ...(model ? { modelOverride: model } : {}),
  ...(effort ? { effortOverride: effort } : {}),
});

export const editorialLlmOptions = (route, source) => ({
  ...llmOptions(route, source),
  // The prompt is budgeted against this exact resolved route. A smaller
  // proactive/runtime fallback could silently exceed its context.
  allowFallback: false,
});

// --- Prompt budget for the steps that must read the whole story --------------

const EDITORIAL_PROMPT_HARD_MAX_CHARS = 1_000_000;
const EDITORIAL_OUTPUT_RESERVE_TOKENS = 8_000;

export const editorialPromptBudgetChars = (contextWindow) => Math.min(
  EDITORIAL_PROMPT_HARD_MAX_CHARS,
  usableInputTokens({
    contextWindow,
    outputReserveTokens: EDITORIAL_OUTPUT_RESERVE_TOKENS,
  }) * CHARS_PER_TOKEN,
);

export const editorialPromptCharacterCount = (variables) => Object.values(variables).reduce((total, value) => (
    total + (typeof value === 'string' ? value.length : 0)
  ), 0);

export const assertEditorialPromptBudget = (variables, maxChars = EDITORIAL_PROMPT_HARD_MAX_CHARS) => {
  const characterCount = editorialPromptCharacterCount(variables);
  if (characterCount > maxChars) {
    throw new ServerError(
      `This story needs ${characterCount.toLocaleString()} prompt characters, above the selected model's ${maxChars.toLocaleString()}-character single-editor limit. Shorten the series, choose a larger-context model, or review it in smaller sections.`,
      { status: 413, code: 'FABLELOOM_EDITORIAL_CONTEXT_TOO_LARGE' },
    );
  }
  return variables;
};

export const renderEditorialPrompt = async (
  stage,
  variables,
  maxPromptChars,
  { buildPromptFn = buildPrompt } = {},
) => {
  const prompt = await buildPromptFn(stage, variables);
  assertEditorialPromptBudget({ renderedPrompt: prompt }, maxPromptChars);
  return prompt;
};

export const resolveEditorialPromptBudgetChars = async (stage, route, source) => {
  const { contextWindow } = await resolveStageContext(stage, editorialLlmOptions(route, source));
  return editorialPromptBudgetChars(contextWindow);
};

// FableLoom edits are one HTTP request but can spend minutes inside a TUI. The
// operation id is minted by the requesting view, so status frames cannot be
// mistaken for a different loom or a stale run in another tab. The normal
// `ai:status` channel carries these frames; `localOnly` keeps the global toast
// surface from duplicating the drawer's inline status and error message.
export const createLoomAiStatus = (route, { action, label }) => route.operationId
    ? startAIOp({
      op: `fableloom-${action}`,
      label,
      operationId: route.operationId,
      localOnly: true,
      silent: true,
    })
  : null;

export const runLoomAi = (stage, variables, route, {
  action, label, source, status: existingStatus = null, complete = true, wholeStory = false,
}) => {
  const status = existingStatus || createLoomAiStatus(route, { action, label });
  // `wholeStory` steps judge or replace the full text, so a story that does not
  // fit the selected model is refused here instead of being cut.
  const options = wholeStory ? editorialLlmOptions(route, source) : llmOptions(route, source);
  if (status) {
    options.onRunCreated = (runId, meta = {}) => status.update(
      'running',
      `${label} is running…`,
      { ...meta, runId, shellReady: false },
    );
    options.onRunReady = (meta = {}) => status.update(
      'ready',
      'TUI run is ready — open Shell to watch and interact',
      meta,
    );
    options.onRunSettled = (runId) => status.update(
      'applying',
      'AI response received — applying changes…',
      { runId },
    );
  }
  const run = wholeStory
    ? resolveEditorialPromptBudgetChars(stage, route, source)
      .then((maxChars) => renderEditorialPrompt(stage, variables, maxChars))
      .then(() => runStagedLLM(stage, variables, options))
    : runStagedLLM(stage, variables, options);
  return run.then((result) => {
    if (complete) status?.complete('AI response ready', { runId: result.runId, shellReady: false });
    return result;
  }, (error) => {
    status?.error(
      error?.message || 'AI operation failed',
      error?.runId ? { runId: error.runId } : {},
    );
    throw error;
  });
};
