/** Build the prompt a run sends: the typed or continued text, plus what PortOS adds for the provider's type, and the model's limit. */

import { resolve } from 'node:path';
import { assertContentFitsWindow, manuscriptContentBudgetChars } from '../../contextBudget.js';
import { knownContextWindow } from '../providerStatus.js';

// These harnesses open files themselves. An API request carries the image bytes instead.
const FILE_READING_TYPES = new Set(['cli', 'tui']);

/** The unadorned prompt, in the same labelled-parts shape as a continuation. */
export const typedPrompt = (text) => ({
  prompt: text,
  chars: text.length,
  parts: [{ id: 'instructions', label: 'New instructions', text, chars: text.length }],
});

/**
 * Name the stored screenshots by absolute path for a CLI or TUI provider.
 * `screenshots` must already be sanitized basenames. Returns `built` itself when
 * nothing is added.
 */
export function addScreenshots(built, { provider, screenshots, screenshotsDir, ServerError }) {
  if (!screenshots.length || !FILE_READING_TYPES.has(provider?.type)) return built;
  if (!screenshotsDir) {
    throw new ServerError('Screenshots cannot be listed: no screenshots directory is configured', { status: 500, code: 'SCREENSHOTS_DIR_UNCONFIGURED' });
  }
  const text = [
    'Screenshots (image files that are part of this request):',
    ...screenshots.map(name => `- \`${resolve(screenshotsDir, name)}\``),
  ].join('\n');
  const prompt = `${built.prompt}\n\n${text}`;
  return {
    prompt,
    chars: prompt.length,
    parts: [...built.parts, { id: 'screenshots', label: 'Screenshots', text, chars: text.length }],
  };
}

/** The provider a request selects; a blank id means the active one, as run creation does. */
export async function selectedProvider(providerService, providerId) {
  if (!providerService) return null;
  return providerId ? providerService.getProviderById(providerId) : providerService.getActiveProvider();
}

/**
 * The character budget the provider/model allows for one prompt, or null when
 * its context window is unknown (unknown is unconstrained).
 */
export function promptLimit(provider, model) {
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

/** Refuse a prompt over the limit with its count; nothing is cut. */
export function assertPromptFits(built, limit, label) {
  if (!limit) return;
  assertContentFitsWindow(built.prompt, { contentMax: limit.maxChars, model: limit.model, label });
}
