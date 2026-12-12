/** Remove obsolete per-iteration output copies. Provider runs retain their output. */

import { join } from 'node:path';
import { removeLegacyLoopOutput } from '../../server/lib/loops/legacyOutput.js';

export default {
  up({ rootDir }) {
    return removeLegacyLoopOutput(join(rootDir, 'data'), { pruneAll: true });
  },
};
