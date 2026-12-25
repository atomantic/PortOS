/** Configure Vitest watch mode for reliable checkout-local change detection. */

import { join } from 'node:path';

export const VITEST_WATCH_OPTIONS = {
  // Native macOS fsevents can reach idle without delivering config edits (#13103).
  useFsEvents: false,
  // Anchor to THIS checkout: **/data/** would also ignore claim-worktree source.
  ignored: [join(import.meta.dirname, '../../data/').replaceAll('\\', '/') + '**'],
};
