/**
 * Pipeline — Series Arc Planning Service (re-exporting barrel)
 *
 * Phase 3 of the Story Arc Planning initiative. Owns the LLM-driven planning
 * passes that populate `series.arc` and `series.seasons[]`:
 *
 *   generateArcOverview(seriesId)         → seeds series.arc + series.seasons[]
 *   generateSeasonEpisodes(seriesId, seasonId, { force? })
 *                                          → seeds issues under a season
 *   verifyArc(seriesId)                   → cross-season continuity pass
 *
 * Each function returns `{ result, runId, providerId, model }` so the caller
 * can react to a successful run (persisted via `updateSeries` / `createSeason`
 * / `createIssue` chains as appropriate) and surface the runId in /runs.
 *
 * Extraction-only; mirrors how `bibleExtractor.js` and `sceneExtractor.js`
 * are split — the caller decides whether to persist.
 *
 * This file was 2137 lines mixing four LLM-call-chain concerns plus a shared
 * context layer. Issue #1152 split it into ./arcPlanner/ (context, arcCore,
 * episodeSeedPass, completenessPass, manuscriptDerive, coverConcepts); this
 * barrel explicitly re-exports the public surface so existing
 * `from './arcPlanner.js'` imports keep working. New code may import the
 * focused module directly.
 */

export {
  ERR_VALIDATION,
  MANUSCRIPT_STAGES,
  NO_LINKED_UNIVERSE_PLACEHOLDER,
  collectIssueSourceText,
  collectManuscriptByType,
  collectManuscriptSections,
  compareIssuesByPosition,
  groupIssuesBySeasonTree,
  manuscriptSectionHeader,
  matchIssueForEpisodeEdit,
  seasonIdByNumberOf,
  sectionsCorpus,
  shapeEpisodeResolutions,
  shapeVerifyIssues,
  stageVersionsOf,
} from './arcPlanner/context.js';
export {
  RESOLVE_NO_CHANGE_REASONS,
  applyExactTextEdits,
  buildSeasonRemap,
  collapseDuplicateSeasonNumbers,
  commitSeasonsWithRemap,
  generateArcOverview,
  generateReaderMap,
  hasDuplicateSeasonNumbers,
  isolatedCandidateRejection,
  matchProposedSeasons,
  mergeAuthoredArc,
  preserveDroppedSeasonRecords,
  refineArc,
  refineReaderMap,
  resolveVerifyIssues,
  resolvedEpisodeEdits,
  restoreArcState,
  selectFindingKeyedEdits,
  snapshotArcState,
  verifyArc,
  verifyVolume,
} from './arcPlanner/arcCore.js';
export {
  analyzeBeatContinuity,
  resolveBeatContinuity,
} from './arcPlanner/beatContinuity.js';
export {
  commitEpisodesToIssues,
  extractEpisodeCanon,
  generateSeasonEpisodes,
} from './arcPlanner/episodeSeedPass.js';
export {
  REPLACEMENT_STRATEGIES,
  analyzeManuscriptCompleteness,
  buildCompletenessContext,
  capCanonReference,
  completenessSourceHash,
  replacementStrategyForCategory,
  shapeCompletenessFindings,
} from './arcPlanner/completenessPass.js';
export {
  commitDerivedManuscript,
  deriveFromManuscript,
  generateArcFromSource,
  issueSynopsisFromSeason,
} from './arcPlanner/manuscriptDerive.js';
export {
  generateComicCoverConcepts,
  generateVolumeCoverConcepts,
} from './arcPlanner/coverConcepts.js';

// Internals surfaced for tests (was an inline `export const __testing` before
// the split). Pulled back together here from their new home modules so the
// existing `__testing` import contract is preserved.
import { buildArcOverviewContext, shapeSeasonOutlines, buildVerifyContext, buildResolveContext, shapeVerifyIssues, shapeFindings, renderVolumeIssue, buildNeighborVolumes, buildBeatContinuityContext, shapeBeatResolutions } from './arcPlanner/context.js';
import { buildVolumeVerifyContext, collapseDuplicateSeasonNumbers, hasDuplicateSeasonNumbers, matchProposedSeasons, mergeArcWithLocks, mergeSeasonsWithLocks, preserveDroppedSeasonRecords } from './arcPlanner/arcCore.js';
import { applyBeatResolutions } from './arcPlanner/beatContinuity.js';
import { buildSeasonEpisodesContext, shapeEpisodes } from './arcPlanner/episodeSeedPass.js';
import { shapeCompletenessFindings, buildCompletenessContext } from './arcPlanner/completenessPass.js';
import { issueSynopsisFromSeason } from './arcPlanner/manuscriptDerive.js';

export const __testing = {
  buildArcOverviewContext,
  buildSeasonEpisodesContext,
  buildVerifyContext,
  buildVolumeVerifyContext,
  buildResolveContext,
  shapeSeasonOutlines,
  shapeEpisodes,
  shapeVerifyIssues,
  shapeFindings,
  shapeCompletenessFindings,
  buildCompletenessContext,
  issueSynopsisFromSeason,
  renderVolumeIssue,
  buildNeighborVolumes,
  mergeArcWithLocks,
  mergeSeasonsWithLocks,
  preserveDroppedSeasonRecords,
  matchProposedSeasons,
  hasDuplicateSeasonNumbers,
  collapseDuplicateSeasonNumbers,
  buildBeatContinuityContext,
  shapeBeatResolutions,
  applyBeatResolutions,
};
