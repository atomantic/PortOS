/**
 * Rule: every server caller of `deleteMediaAnywhere` consults the in-use index
 *   (`assertMediaDeletable` / `assertMediaKeysDeletable`, services/mediaUsage.js)
 *   before it deletes, so a delete path cannot leave a broken tile on a Mood
 *   Board, Storyboard, Film take or Video Timeline (#24707, #25008).
 * Fix: call the guard first and pass the user's `force` through, then add the
 *   file to CHECKED_CALLERS. A caller that must not be guarded (a peer-driven
 *   delete, say) needs its own entry here with the reason.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const CHECKED_CALLERS = [
  'server/routes/imageGen.js',
  'server/routes/videoGenHistory.js',
  'server/services/musicVideo/mediaPoolDelete.js',
  'server/services/videoDownload.js',
];
// The definition itself.
const DEFINITION = 'server/services/mediaRemoteDelete.js';

const CALLS_DELETE = /\bdeleteMediaAnywhere\b/;
const CALLS_GUARD = /\bassertMedia(?:Keys)?Deletable\(/;

describe('media delete in-use guard', () => {
  const sources = trackedFiles(REPO_ROOT, ['server/*.js'])
    .filter((rel) => !/\.test(?:\.fixture)?\.js$|\/fixtures\/|\.testFixtures\.js$|^server\/test\//.test(rel) && rel !== DEFINITION)
    .map((rel) => [rel, readText(join(REPO_ROOT, rel))]);
  const callers = sources.filter(([, source]) => CALLS_DELETE.test(source)).map(([rel]) => rel).sort();

  it('lists every caller of deleteMediaAnywhere as checked', () => {
    expect(callers).toEqual(CHECKED_CALLERS);
  });

  it('has each checked caller consult the in-use index', () => {
    const unguarded = sources.filter(([rel, source]) => CHECKED_CALLERS.includes(rel) && !CALLS_GUARD.test(source)).map(([rel]) => rel);
    expect(unguarded).toEqual([]);
  });
});
