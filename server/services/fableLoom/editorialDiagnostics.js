/**
 * FableLoom editorial diagnostics: deterministic collection, compaction and
 * error-identity tracking. Split from editorial.js.
 */

import { asArray } from '../../lib/arrayUtils.js';
import {
  analyzeEpisodeContinuity, AUTHOR_ONLY_CONTINUITY_CODES, CONTINUITY_CODES,
} from '../../lib/fableLoom/fableLoomContinuity.js';
import { analyzeEpisodeGraph } from '../../lib/fableLoom/fableLoomGraph.js';
import { analyzeSeriesStoryOutlines } from '../../lib/fableLoom/fableLoomOutline.js';
import { analyzeLoomPlaythroughs } from '../../lib/fableLoom/fableLoomPlaytest.js';
import { analyzeCharacterEvolutionCoverage } from '../../lib/characterEvolutionCoverage.js';
import { loadEditorialDependencies, loomCastIntegrityReport } from './editorialContext.js';

const forEditor = (finding) => !AUTHOR_ONLY_CONTINUITY_CODES.includes(finding.code);
const editorMustRepair = (finding) => finding.severity === 'error' && forEditor(finding);

/** Assemble every deterministic series-level authoring/playthrough signal. */
export async function collectFableLoomEditorialDiagnostics(
  loom,
  dependencySnapshot = null,
  { playthroughReport = null } = {},
) {
  const { universe, voiceProfiles } = dependencySnapshot || await loadEditorialDependencies(loom);
  const outline = analyzeSeriesStoryOutlines(loom);
  const playthrough = playthroughReport || analyzeLoomPlaythroughs(loom);
  const episodes = loom.episodes.map((episode, index) => {
    const graph = analyzeEpisodeGraph(episode, {
      participationMode: loom.participationMode,
      requireAudienceIntroduction: index === 0,
    });
    const continuity = analyzeEpisodeContinuity({
      loom,
      episode,
      universe,
      localVoiceProfiles: voiceProfiles,
    });
    const playtest = playthrough.episodes.find((item) => item.episodeId === episode.id);
    return {
      episodeId: episode.id,
      number: episode.number || index + 1,
      title: episode.title || `Episode ${episode.number || index + 1}`,
      graph,
      continuity,
      playtest,
    };
  });
  const graphErrors = episodes.reduce((total, episode) => total + episode.graph.stats.errorCount, 0);
  const graphWarnings = episodes.reduce((total, episode) => total + episode.graph.stats.warningCount, 0);
  const continuityErrors = episodes.reduce((total, episode) => (
    total + episode.continuity.findings.filter(editorMustRepair).length
  ), 0);
  const continuityWarnings = episodes.reduce((total, episode) => total + episode.continuity.summary.warnings, 0);
  const convergenceIssues = episodes.reduce((total, episode) => total + episode.continuity.findings.filter((finding) => (
    finding.severity === 'error' && finding.code === CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE
  )).length, 0);
  const playthroughErrors = episodes.reduce((total, episode) => (
    total + (episode.playtest?.stats.errorCount || 0)
  ), 0);
  // Deterministic, zero-provider, and measured off the SAME universe snapshot
  // the continuity pass reads — so a depth ruling the editor is told is binding
  // always names a character the canon digest actually describes.
  const castIntegrity = loomCastIntegrityReport(loom, universe);
  // Branch coverage for the OPTIONAL evolution lens (#6444). `null` when the
  // plan never opted in, and every key it contributes is then omitted — so a
  // loom without a lens produces byte-identical diagnostics to a pre-#6444
  // install, and the lens never becomes a gate on a legacy story. Reuses the
  // playthrough report already computed above; it adds no enumeration.
  const evolutionCoverage = analyzeCharacterEvolutionCoverage(loom, {
    playthroughReport: playthrough,
  });
  const stats = {
    outlineErrors: outline.stats.errorCount,
    outlineWarnings: outline.stats.warningCount,
    graphErrors,
    graphWarnings,
    continuityErrors,
    continuityWarnings,
    convergenceIssues,
    playthroughErrors,
    variationCount: playthrough.stats.variationCount,
    endingVariationCount: playthrough.stats.endingVariationCount,
    visitedTransitionCount: playthrough.stats.visitedTransitionCount,
    transitionCount: playthrough.stats.transitionCount,
    castCharacterCount: castIntegrity.castCount,
    castIntegrityFindings: castIntegrity.findings.length,
    ...(evolutionCoverage ? {
      evolutionCoverageStatus: evolutionCoverage.status,
      evolutionCoverageFindings: evolutionCoverage.stats.findingCount,
      unreviewedEvolutionLenses: evolutionCoverage.stats.unreviewedLensCount,
    } : {}),
  };
  return {
    passed: outline.stats.ready
      && graphErrors === 0
      && continuityErrors === 0
      && playthrough.passed,
    outline,
    playthrough,
    episodes,
    // Reported, never gating: a thin spear-carrier must not block a FableLoom
    // autopilot run the way a broken graph does. The editor is told about it;
    // the pass/fail contract is unchanged.
    castIntegrity,
    // Reported, never gating — for the same reason cast integrity is not: an
    // unproven branch is a craft note, not a broken graph, and `passed` stays
    // exactly the contract it was before the lens existed.
    ...(evolutionCoverage ? { evolutionCoverage } : {}),
    stats,
  };
}

export const diagnosticLines = (diagnostics) => {
  const lines = [
    `Series outlines: ${diagnostics.stats.outlineErrors} error(s), ${diagnostics.stats.outlineWarnings} warning(s).`,
    `Episode graphs: ${diagnostics.stats.graphErrors} error(s), ${diagnostics.stats.graphWarnings} warning(s).`,
    `Continuity: ${diagnostics.stats.continuityErrors} error(s), ${diagnostics.stats.continuityWarnings} warning(s), ${diagnostics.stats.convergenceIssues} ambiguous convergence scene(s).`,
    `Playthroughs: ${diagnostics.stats.variationCount} variation(s), ${diagnostics.stats.endingVariationCount} ending path(s), ${diagnostics.stats.visitedTransitionCount}/${diagnostics.stats.transitionCount} transitions exercised.`,
  ];
  diagnostics.outline.issues.forEach((issue) => {
    lines.push(`- [outline/${issue.severity}] episode=${issue.episodeId || 'series'} scene=${issue.sceneKey || '-'} code=${issue.code}: ${issue.message}`);
  });
  diagnostics.episodes.forEach((episode) => {
    episode.graph.issues.forEach((issue) => {
      lines.push(`- [graph/${issue.severity}] episode=${episode.episodeId} node=${issue.nodeId || '-'} code=${issue.code}: ${issue.message}`);
    });
    episode.continuity.findings.filter(forEditor).forEach((finding) => {
      lines.push(`- [continuity/${finding.severity}] episode=${episode.episodeId} node=${finding.nodeId || '-'} code=${finding.code}: ${finding.message} Fix: ${finding.remediation}`);
    });
    asArray(episode.playtest?.issues).forEach((issue) => {
      lines.push(`- [playthrough/${issue.severity}] episode=${episode.episodeId} path=${issue.pathId || '-'} node=${issue.nodeId || '-'} code=${issue.code}: ${issue.message}`);
    });
  });
  if (diagnostics.evolutionCoverage) {
    const coverage = diagnostics.evolutionCoverage;
    lines.push(`Character evolution coverage: ${coverage.status}; ${coverage.stats.declaredLensCount}/${coverage.stats.lensCount} lens(es) declared, ${coverage.stats.unreviewedLensCount} unreviewed.`);
    coverage.findings.forEach((finding) => {
      lines.push(`- [evolution/${finding.severity}] episode=${finding.episodeId || '-'} node=${finding.nodeId || '-'} stage=${finding.stageId || '-'} code=${finding.code}: ${finding.message} Fix: ${finding.remediation}`);
    });
  }
  return lines.join('\n');
};

export const compactEditorialDiagnostics = (diagnostics) => {
  const findings = [
    ...diagnostics.outline.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => ({
        severity: 'high',
        category: 'structure',
        episodeId: issue.episodeId || null,
        nodeId: issue.sceneKey || null,
        pathId: null,
        problem: issue.message,
        suggestion: 'Repair and revalidate the complete episode beat outline.',
      })),
    ...diagnostics.episodes.flatMap((episode) => episode.graph.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => ({
        severity: 'high',
        category: 'structure',
        episodeId: episode.episodeId,
        nodeId: issue.nodeId || null,
        pathId: null,
        problem: issue.message,
        suggestion: 'Repair the episode graph contract before another playthrough review.',
      }))),
    ...diagnostics.episodes.flatMap((episode) => episode.continuity.findings
      .filter(editorMustRepair)
      .map((finding) => ({
        severity: 'high',
        category: 'continuity',
        episodeId: episode.episodeId,
        nodeId: finding.nodeId || null,
        pathId: null,
        problem: finding.message,
        suggestion: finding.remediation || 'Repair the continuity break.',
      }))),
    // Branch coverage for the evolution lens lands in the shared shape as
    // `character`, so the editor reads it beside every other finding. Absent
    // entirely when no lens is authored.
    ...asArray(diagnostics.evolutionCoverage?.findings).map((finding) => ({
      severity: finding.severity === 'error' ? 'high' : 'medium',
      category: 'character',
      episodeId: finding.episodeId || null,
      nodeId: finding.nodeId || null,
      pathId: finding.pathId || null,
      problem: finding.message,
      suggestion: finding.remediation,
    })),
  ];
  return {
    passed: diagnostics.passed,
    stats: diagnostics.stats,
    findings: findings.slice(0, 80),
  };
};

export const countGraphErrors = (loom) => loom.episodes.reduce((total, episode, index) => (
  total + analyzeEpisodeGraph(episode, {
    participationMode: loom.participationMode,
    requireAudienceIntroduction: index === 0,
  }).stats.errorCount
), 0);

export const graphErrorIdentities = (loom) => new Set(loom.episodes.flatMap((episode, index) => (
  analyzeEpisodeGraph(episode, {
    participationMode: loom.participationMode,
    requireAudienceIntroduction: index === 0,
  }).issues
    .filter((issue) => issue.severity === 'error')
    .map((issue) => JSON.stringify([
      episode.id,
      issue.code,
      issue.nodeId || null,
      issue.transitionId || null,
    ]))
)));

export const outlineErrorIdentities = (loom) => new Set(analyzeSeriesStoryOutlines(loom).issues
  .filter((issue) => issue.severity === 'error')
  .map((issue) => JSON.stringify([
    issue.episodeId || null,
    issue.code,
    issue.sceneKey || null,
    Number.isInteger(issue.transitionIndex) ? issue.transitionIndex : null,
  ])));

export const playthroughErrorIdentities = (report) => new Set(report.episodes.flatMap((episode) => (
  episode.issues
    .filter((issue) => issue.severity === 'error')
    .map((issue) => JSON.stringify([
      episode.episodeId,
      issue.code,
      issue.nodeId || null,
      issue.transitionId || null,
    ]))
)));

/**
 * What a patch must not add. The editor cannot turn live conversation off, but it can make a live scene a cut or
 * an ending, so that error counts here although only the author can repair it.
 */
export const continuityBlockers = (loom, { universe = null, voiceProfiles = [] } = {}) => (
  loom.episodes.flatMap((episode) => analyzeEpisodeContinuity({
    loom,
    episode,
    universe,
    localVoiceProfiles: voiceProfiles,
  }).findings
    .filter((finding) => editorMustRepair(finding) || finding.code === CONTINUITY_CODES.INTERACTION_ON_ENDING_OR_CUT)
    .map((finding) => ({ episodeId: episode.id, ...finding })))
);

export const continuityBlockerIdentities = (findings) => new Set(findings.map((finding) => JSON.stringify([
  finding.episodeId,
  finding.code,
  finding.severity,
  finding.nodeId || null,
  finding.characterId || null,
  finding.assetId || null,
])));

export const hasIntroducedIdentity = (before, after) => [...after].some((identity) => !before.has(identity));
