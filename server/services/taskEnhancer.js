/**
 * Task Enhancer Service
 *
 * Uses AI to enhance task descriptions/prompts to be more detailed,
 * actionable, and comprehensive for agent execution.
 *
 * Uses the 'cos-task-enhance' prompt stage for provider/model configuration.
 */

import { PROVIDER_TYPES } from '../lib/aiToolkit/constants.js';
import { applyTemplate } from '../lib/promptTemplate.js';
import { getActiveProvider, getProviderById } from './provider/providers.js';
import { getStage, buildPrompt } from './promptService.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { resolveModel } from './stageRunner.js';

const STAGE_NAME = 'cos-task-enhance';

/**
 * Fallback enhancement prompt template (used if stage template not found)
 */
const FALLBACK_PROMPT = `You are a task prompt enhancer for an AI agent system. Expand the task into an executable prompt with clear scope, acceptance criteria, edge cases, and verification steps. Preserve the requested behavior and explicit constraints.

{{#hasTools}}Use your tools to search for files, read relevant code, and understand the current state. Include specific file paths discovered during research, relevant code conventions, and an implementation plan grounded in the codebase.{{/hasTools}}
{{^hasTools}}Use only the supplied task description and context. Do not invent file paths, symbols, or other codebase details. Leave missing codebase details for the executing agent to verify.{{/hasTools}}

## Original Task Description
{{description}}

{{contextSection}}

## Your Enhanced Prompt

Output only the enhanced prompt text, without a preamble.`;

/**
 * Enhance a task prompt using AI
 *
 * @param {string} description - The original task description
 * @param {string} context - Optional additional context
 * @returns {Promise<{enhancedDescription: string, originalDescription: string, model: string, provider: string}>}
 */
export async function enhanceTaskPrompt(description, context = '') {
  console.log(`✨ Enhancing task prompt (${description.length} chars)`);

  // Get prompt stage configuration for cos-task-enhance
  const stage = getStage(STAGE_NAME);

  // Determine provider and model from stage config or fallback.
  // `stage.model` is usually a TIER name (`default`/`quick`/`coding`/`heavy`)
  // rather than a model id — that is what the Prompt Manager's model dropdown
  // writes — so it has to go through `resolveModel`, which maps the tier onto
  // the provider's per-tier model field and falls back to defaultModel /
  // models[0]. Passing the raw value straight through would send the literal
  // string `default` to the provider as a model name (#3314: shipping the
  // `cos-task-enhance` stage-config entry is what first made stage.model
  // non-null here).
  let provider;
  let model;

  if (stage?.provider && stage.enabled !== false) {
    // Use stage-configured provider
    provider = await getProviderById(stage.provider).catch(() => null);
    if (provider?.enabled === false) provider = null;
    if (provider) model = resolveModel(provider, stage.model);
  }

  // Fallback to active provider if stage provider not available
  if (!provider) {
    provider = await getActiveProvider();
    if (provider?.enabled === false) provider = null;
    if (provider) model = resolveModel(provider, stage?.model);
  }

  if (!provider) {
    throw new Error('No AI provider available for enhancement');
  }

  const hasTools = provider.type === PROVIDER_TYPES.CLI || provider.type === PROVIDER_TYPES.TUI;
  const templatePrompt = await buildPrompt(STAGE_NAME, { description, context, hasTools }).catch(() => null);
  const fullPrompt = templatePrompt || applyTemplate(FALLBACK_PROMPT, {
    description,
    contextSection: context ? `## Additional Context\n${context}` : '',
    hasTools,
  });

  const { text, model: effectiveModel } = await runPromptThroughProvider({
    provider, prompt: fullPrompt, source: 'task-enhancement', model,
    // The runner can swap providers while reusing the already-rendered prompt.
    callerPolicy: hasTools ? 'agent-harness' : 'direct-api',
  });
  // Keep the caller's chosen model (or provider default) when the runner
  // resolves to a null effectiveModel — overwriting unconditionally would
  // report `model: null` in logs + return values even though we explicitly
  // chose one upstream.
  model = effectiveModel || model || provider.defaultModel || null;

  // Clean up the response - remove any leading/trailing whitespace and common prefixes
  let enhancedDescription = text.trim();

  // Remove common AI response prefixes
  const prefixesToRemove = [
    /^Here is the enhanced prompt[:\s]*/i,
    /^Enhanced prompt[:\s]*/i,
    /^Here's the enhanced version[:\s]*/i,
    /^Certainly[!,.\s]*/i,
    /^Sure[!,.\s]*/i
  ];

  for (const prefix of prefixesToRemove) {
    enhancedDescription = enhancedDescription.replace(prefix, '');
  }

  enhancedDescription = enhancedDescription.trim();

  // Fall back to original description if enhancement returned empty
  if (!enhancedDescription) {
    console.warn(`⚠️ Task enhancement returned empty result from ${provider.name}/${model}, using original`);
    return {
      enhancedDescription: description,
      originalDescription: description,
      model,
      provider: provider.id,
      fallback: true
    };
  }

  console.log(`✅ Enhanced task prompt (${enhancedDescription.length} chars) using ${provider.name}/${model}`);

  return {
    enhancedDescription,
    originalDescription: description,
    model,
    provider: provider.id
  };
}
