/** Where the imported ChatGPT conversation archives are and which names are archives. */

import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';

// Resolved on each call: suites that mock fileUtils with a partial PATHS (e.g. brain.test.js) would crash at import.
export const chatgptArchiveRoot = () => join(PATHS.brain, 'imports', 'chatgpt');

// Archive names are flat `<safe-id>.json`, so this also rejects path traversal.
export const isArchiveName = (name) => /^[a-zA-Z0-9-_]+\.json$/.test(name);
