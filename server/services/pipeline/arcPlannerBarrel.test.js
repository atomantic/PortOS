import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

// arcPlanner.js loads the pipeline + universe graph transitively; stub the
// peer-fan-out + filesystem the way the per-leaf arcPlanner suites do so this
// pure import-shape test stays hermetic.
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

import * as barrel from './arcPlanner.js';
import * as context from './arcPlanner/context.js';
import * as arcCore from './arcPlanner/arcCore.js';
import * as beatContinuity from './arcPlanner/beatContinuity.js';
import * as episodeSeedPass from './arcPlanner/episodeSeedPass.js';
import * as completenessPass from './arcPlanner/completenessPass.js';
import * as manuscriptDerive from './arcPlanner/manuscriptDerive.js';
import * as coverConcepts from './arcPlanner/coverConcepts.js';

const BARREL_SRC = readFileSync(join(import.meta.dirname, 'arcPlanner.js'), 'utf8');

const PUBLIC_EXPORTS = [
  ['context', context, [
    'ERR_VALIDATION', 'MANUSCRIPT_STAGES', 'NO_LINKED_UNIVERSE_PLACEHOLDER',
    'collectIssueSourceText', 'collectManuscriptByType', 'collectManuscriptSections',
    'compareIssuesByPosition', 'groupIssuesBySeasonTree', 'manuscriptSectionHeader',
    'matchIssueForEpisodeEdit', 'seasonIdByNumberOf', 'sectionsCorpus',
    'shapeEpisodeResolutions', 'shapeVerifyIssues', 'stageVersionsOf',
  ]],
  ['arcCore', arcCore, [
    'RESOLVE_NO_CHANGE_REASONS', 'applyExactTextEdits', 'buildSeasonRemap',
    'collapseDuplicateSeasonNumbers', 'commitSeasonsWithRemap', 'generateArcOverview',
    'generateReaderMap', 'hasDuplicateSeasonNumbers', 'isolatedCandidateRejection',
    'matchProposedSeasons', 'mergeAuthoredArc', 'preserveDroppedSeasonRecords',
    'refineArc', 'refineReaderMap', 'resolveVerifyIssues', 'resolvedEpisodeEdits',
    'restoreArcState', 'selectFindingKeyedEdits', 'snapshotArcState', 'verifyArc',
    'verifyVolume',
  ]],
  ['beatContinuity', beatContinuity, [
    'analyzeBeatContinuity', 'resolveBeatContinuity',
  ]],
  ['episodeSeedPass', episodeSeedPass, [
    'commitEpisodesToIssues', 'extractEpisodeCanon', 'generateSeasonEpisodes',
  ]],
  ['completenessPass', completenessPass, [
    'REPLACEMENT_STRATEGIES', 'analyzeManuscriptCompleteness', 'buildCompletenessContext',
    'capCanonReference', 'completenessSourceHash', 'replacementStrategyForCategory',
    'shapeCompletenessFindings',
  ]],
  ['manuscriptDerive', manuscriptDerive, [
    'commitDerivedManuscript', 'deriveFromManuscript', 'generateArcFromSource',
    'issueSynopsisFromSeason',
  ]],
  ['coverConcepts', coverConcepts, [
    'generateComicCoverConcepts', 'generateVolumeCoverConcepts',
  ]],
];

// Issue #1152 split the 2137-line arcPlanner.js into ./arcPlanner/* with the
// original file kept as an explicit re-exporting barrel. This pins the public
// contract: every public symbol matches its source module by reference, no
// wildcard `export *` leaks internals, and internal-only symbols stay private.
describe('arcPlanner barrel re-exports (issue #1152)', () => {
  it('uses explicit named re-exports with no wildcard export * statements', () => {
    expect(BARREL_SRC).not.toMatch(/\bexport\s+\*\s+from\b/);
  });

  it('exports exactly the explicit public contract plus __testing', () => {
    const expected = [...PUBLIC_EXPORTS.flatMap(([, , names]) => names), '__testing'].sort();
    expect(Object.keys(barrel).sort()).toEqual(expected);
  });

  it.each(PUBLIC_EXPORTS)('%s public exports match the barrel by reference', (_name, mod, names) => {
    for (const key of names) {
      expect(barrel[key], `barrel re-export of '${key}'`).toBe(mod[key]);
      expect(barrel[key], `barrel re-export of '${key}' defined`).toBeDefined();
    }
  });

  it('the public planning entry points are present on the barrel', () => {
    for (const fn of [
      'generateArcOverview', 'generateSeasonEpisodes', 'verifyArc', 'verifyVolume',
      'resolveVerifyIssues', 'commitSeasonsWithRemap', 'analyzeManuscriptCompleteness',
      'deriveFromManuscript', 'commitDerivedManuscript', 'generateReaderMap',
      'refineReaderMap', 'refineArc', 'generateVolumeCoverConcepts', 'generateComicCoverConcepts',
      'commitEpisodesToIssues', 'extractEpisodeCanon', 'collectManuscriptSections', 'collectManuscriptByType',
    ]) {
      expect(typeof barrel[fn], fn).toBe('function');
    }
  });

  it('does not leak internal-only or submodule-private symbols onto the barrel', () => {
    for (const internal of [
      'loadWorldContext', 'EMPTY_WORLD_CONTEXT', 'SOURCE_STAGE_ORDER',
      'findingIdAt', 'stampFindingIds', 'RESOLVE_BEAT_MAX', 'RESOLVE_FINDING_MAX',
      'COMPLETENESS_CATEGORIES', 'COMPLETENESS_REPLACE_MAX', 'COMPLETENESS_STAGE',
      'COMPLETENESS_OUTPUT_RESERVE_TOKENS', 'COMPLETENESS_WITH_EDITS_OUTPUT_RESERVE_TOKENS',
      'COMPLETENESS_CANON_REFERENCE_CHARS', 'COMPLETENESS_PRIOR_DIGEST_MAX',
      'COMPLETENESS_PRIOR_DIGEST_CHARS', 'priorFindingsDigest',
      'seedIssueSynopsis', 'assertReaderMapUnlocked', 'mergeCharacterArcPatches',
      'buildArcBaseContext', 'findingKey', 'applyBeatResolutions',
    ]) {
      expect(barrel[internal], `leaked internal '${internal}'`).toBeUndefined();
    }
  });

  it('preserves the __testing internals bundle pulled from the split modules', () => {
    const keys = Object.keys(barrel.__testing || {});
    expect(keys.length).toBeGreaterThanOrEqual(16);
    for (const [k, v] of Object.entries(barrel.__testing)) {
      expect(v, `__testing.${k}`).toBeDefined();
    }
  });
});
