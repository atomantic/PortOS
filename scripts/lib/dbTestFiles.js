/** Share database suite filename patterns between Vitest and the CI test planner. */

import { posix } from 'node:path';

// Filename patterns relative to the Vitest root (server/). The DB runner
// includes these suites and the unit runner excludes the same files.
const DB_TEST_SUFFIX = 'db.test.js';
export const DB_TEST_INCLUDE = [`**/*.${DB_TEST_SUFFIX}`, `**/${DB_TEST_SUFFIX}`, `../scripts/**/*.${DB_TEST_SUFFIX}`];

const patterns = DB_TEST_INCLUDE.map((pattern) => posix.normalize(posix.join('server', pattern)));

/** Match repository-relative paths against the DB runner's include patterns. */
export const resolveDbTestFiles = (files) => files.filter(
  (file) => file.endsWith(DB_TEST_SUFFIX) && patterns.some((pattern) => posix.matchesGlob(file, pattern)),
);
