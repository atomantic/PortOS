import { describe, it, expect } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../scripts/lib-catalog.js';

// The module catalog (`node scripts/lib-catalog.js <term>`) is derived from each
// module's header, so a module without a short summary is invisible to discovery.
describe('server/lib module summaries', () => {
  it.each(['server/lib', 'server/lib/codeAnimation', 'server/lib/creative', 'server/lib/eidoverse', 'server/lib/fableLoom', 'server/lib/threejs'])(
    `opens every module in %s with a summary paragraph of at most ${SUMMARY_MAX} characters`,
    (dir) => expect(summaryProblems(dir)).toEqual([]),
  );
});
