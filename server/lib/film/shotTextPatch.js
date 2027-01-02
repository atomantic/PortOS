/** Checks a partial change to a shot's saved text, for the finishing PATCH and a review's suggested settings. */

import { shotTextWindowProblem } from './shotEffectsValidation.js';

/**
 * Why `patch` (`shotTextPatchSchema`) cannot be merged into the `saved` text, as `{ field, message }`, or null.
 * The window is checked on the merged ends, because the cleaner would repair one that can never show.
 */
export function shotTextPatchProblem(saved, patch) {
  if (!patch) return null;
  if (!patch.text && !saved) return { field: 'text', message: 'This shot has no text yet. Send the text with it.' };
  if (!('startSec' in patch || 'endSec' in patch)) return null;
  const message = shotTextWindowProblem({ ...saved, ...patch });
  return message ? { field: 'endSec', message } : null;
}
