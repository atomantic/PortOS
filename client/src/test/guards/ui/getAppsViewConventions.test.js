/**
 * Rule: Every non-status `getApps(...)` caller in `client/src` must pass an explicit `view` projection (`'nav'`, `'picker'`, `'metadata'`, or `'probe'`).
 * Fix: Pass `{ view: 'nav' }` for identity-only callers, `{ view: 'picker' }` (with `includeGit: true` for task forms) for pickers, or add the file to `STATUS_CALLERS_ALLOWED_WITHOUT_VIEW` only if it renders live PM2 status.
 * What this guard cannot see:
 *   - Calls that pass an options variable (`getApps(opts)`) or wrap `getApps` behind a helper without an inline object literal containing `view:`.
 *   - Matches inside comments or strings still count.
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');

// Only callers that genuinely display live PM2 status may omit `view`.
const STATUS_CALLERS_ALLOWED_WITHOUT_VIEW = new Set([
  'src/pages/Dashboard.jsx',
  'src/pages/ProcessesPage.jsx',
  'src/hooks/useSidebarApps.js',
]);

const GET_APPS_CALL = /\bgetApps\s*\(([^)]*)\)/g;

const findMissingViewCalls = (source) => [...source.matchAll(GET_APPS_CALL)]
  .filter((match) => !/\bview\s*:/.test(match[1]))
  .map((match) => match[0]);

describe('getApps caller view audit', () => {
  it('flags getApps() calls without view and accepts calls with an explicit view', () => {
    expect(findMissingViewCalls('getApps()')).toEqual(['getApps()']);
    expect(findMissingViewCalls('api.getApps({ silent: true })')).toEqual(['getApps({ silent: true })']);
    expect(findMissingViewCalls("getApps({ silent: true, view: 'picker' })")).toEqual([]);
    expect(findMissingViewCalls("api.getApps({ silent: true, view: 'nav' })")).toEqual([]);
  });

  it('requires an explicit view on every non-status getApps() caller in client/src', () => {
    const tracked = trackedSourceFiles(CLIENT_ROOT);
    expect(tracked.length).toBeGreaterThan(100);
    const offenders = [];

    for (const file of tracked) {
      if (file === 'src/services/apiNavNames.js' || STATUS_CALLERS_ALLOWED_WITHOUT_VIEW.has(file)) continue;
      const source = readText(join(CLIENT_ROOT, file));
      for (const call of findMissingViewCalls(source)) {
        offenders.push(`${file}: ${call}`);
      }
    }

    expect(offenders, 'Non-status getApps() callers must specify an explicit view projection').toEqual([]);
  });
});
