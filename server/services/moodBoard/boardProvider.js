/**
 * Which provider a mood board run uses: the pick when it can read images, else an API provider when nothing was picked.
 *
 * The mood board pickers offer API providers and the CLI/TUI providers that
 * read image attachments, because one selection drives both the per-pin
 * analysis and the board-level steps.
 */

import { isVisionCapableCodexTuiProvider } from '../../lib/codex.js';
import { isVisionCapableCliProvider } from '../../lib/localModelHeuristics.js';
import { resolveAPIProvider } from '../aiProvider.js';
import { requirePickedProvider } from '../provider/pickedProvider.js';

/** Can this provider take images as attachments? */
export const readsImages = (provider) =>
  provider?.type === 'api' || isVisionCapableCliProvider(provider) || isVisionCapableCodexTuiProvider(provider);

export async function resolveBoardProvider(providerId) {
  return providerId ? requirePickedProvider(providerId, readsImages, 'unable to read images') : resolveAPIProvider();
}
