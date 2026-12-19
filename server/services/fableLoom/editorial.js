/**
 * FableLoom whole-series editorial automation.
 *
 * One editor call can diagnose and repair the series plan, missing/invalid beat
 * outlines, existing scene metadata, path labels/targets, and convergence
 * continuity without changing episode, scene, or transition membership. A
 * separate playthrough judge reviews the deterministic variation harness after
 * edits land; the autopilot composes the two bounded operations.
 */


import { analyzeLoomPlaythroughs } from '../../lib/fableLoom/fableLoomPlaytest.js';
import { ServerError } from '../../lib/errorHandler.js';
import { startAIOp } from '../aiStatusEvents.js';
import { runStageScopedInlineLLM } from '../stageRunner.js';
import { getLoom, mutateLoom } from './records.js';
import { trimTo } from '../../lib/textUtils.js';
import {
  assertEditorialDependenciesUnchanged,
  assertEditorialPromptBudget,
  assertEditorialSnapshotUnchanged,
  castIntegrityBudgetChars,
  editorialDependencyFingerprint,
  editorialFingerprint,
  editorialPromptBudgetChars,
  editorialPromptCharacterCount,
  exactGraphIdContract,
  llmOptions,
  loadEditorialDependencies,
  loomCastCharacterIds,
  loomCastIntegrityReport,
  renderEditorialPrompt,
  renderLoomCastIntegrity,
  resolveEditorialPromptBudgetChars,
  seriesPlanDigest,
  storyContext,
  teleplayDigest,
  withCompletePlaythroughDigest,
} from './editorialContext.js';
import {
  collectFableLoomEditorialDiagnostics,
  compactEditorialDiagnostics,
  diagnosticLines,
} from './editorialDiagnostics.js';
import {
  aiShapeError,
  analysisStrings,
  applyFableLoomEditorialPatch,
  sanitizeEvaluation,
  sanitizePlaythroughReview,
} from './editorialPatch.js';

export { collectFableLoomEditorialDiagnostics, applyFableLoomEditorialPatch };

const AUTOPILOT_QUALITY_THRESHOLD = 8;

const requireLoom = async (loomId) => {
  const loom = await getLoom(loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  return loom;
};

const runEditorialAi = (stage, prompt, route, { action, label, source }) => {
  const status = route.operationId ? startAIOp({
    op: `fableloom-${action}`,
    label,
    operationId: route.operationId,
    localOnly: true,
    silent: true,
  }) : null;
  const options = llmOptions(route, source);
  if (status) {
    options.onRunCreated = (runId, meta = {}) => status.update(
      'running',
      `${label} is running…`,
      { ...meta, runId, shellReady: false },
    );
    options.onRunReady = (meta = {}) => status.update(
      'ready',
      'TUI run is ready — open Shell to watch and interact',
      meta,
    );
    options.onRunSettled = (runId) => status.update(
      'applying',
      'AI response received — validating the story changes…',
      { runId },
    );
  }
  return runStageScopedInlineLLM(stage, prompt, options).then((result) => {
    return { ...result, status };
  }, (error) => {
    status?.error(error?.message || 'FableLoom editorial operation failed', {
      ...(error?.runId ? { runId: error.runId } : {}),
    });
    throw error;
  });
};

const finalizeEditorialOperation = (status, runId, work) => Promise.resolve()
  .then(work)
  .then((result) => {
    status?.complete('Editorial operation complete', { runId, shellReady: false });
    return result;
  }, (error) => {
    status?.error(error?.message || 'FableLoom editorial operation failed', {
      ...(runId ? { runId } : {}),
    });
    throw error;
  });

/** One AI call that evaluates and repairs the complete existing loom. */
export async function evaluateAndRemediateFableLoom(loomId, {
  guidance = '', providerId, model, effort, operationId,
} = {}) {
  const loom = await requireLoom(loomId);
  const fingerprint = editorialFingerprint(loom);
  const dependencies = await loadEditorialDependencies(loom);
  const dependencyFingerprint = editorialDependencyFingerprint(dependencies);
  const diagnostics = await collectFableLoomEditorialDiagnostics(loom, dependencies);
  const stage = 'fableloom-editorial-remediate';
  const maxPromptChars = await resolveEditorialPromptBudgetChars(
    stage,
    { providerId, model, effort },
    'fableloom-editorial-remediate',
  );
  const castIntegrity = renderLoomCastIntegrity(diagnostics.castIntegrity, maxPromptChars);
  const variables = withCompletePlaythroughDigest({
    loom,
    report: diagnostics.playthrough,
    // Carved out, not added beside: the playthrough digest is offered what the
    // integrity block did not spend, so the editorial prompt total is bounded
    // exactly as it was before this block existed.
    maxPromptChars: Math.max(0, maxPromptChars - castIntegrity.length),
    variables: {
      storyContext: storyContext(loom),
      canonDigest: dependencies.canonDigest || '(none)',
      castIntegrity,
      seriesPlanJson: seriesPlanDigest(loom),
      teleplayDigest: teleplayDigest(loom),
      deterministicDigest: diagnosticLines(diagnostics),
      guidance: trimTo(guidance, 4000) || '(none)',
    },
  });
  const prompt = await renderEditorialPrompt(stage, variables, maxPromptChars);
  const { content, runId, status } = await runEditorialAi(stage, prompt, {
    providerId, model, effort, operationId,
  }, {
    action: 'editorial-remediate',
    label: 'Evaluating and remediating the FableLoom series',
    source: 'fableloom-editorial-remediate',
  });
  return finalizeEditorialOperation(status, runId, async () => {
    const evaluation = sanitizeEvaluation(content, loom);
    if (!evaluation.summary && !evaluation.strengths.length && !evaluation.findings.length) {
      throw aiShapeError('The model returned no usable editorial evaluation');
    }
    const applied = applyFableLoomEditorialPatch(loom, content, dependencies);
    let verifiedDependencies;
    const updated = applied.changed ? await mutateLoom(loomId, async (current) => {
      assertEditorialSnapshotUnchanged(current, fingerprint, {
        code: 'LOOM_CHANGED_DURING_GENERATION',
        message: 'The story changed while the editorial pass was running',
      });
      verifiedDependencies = await loadEditorialDependencies(current);
      assertEditorialDependenciesUnchanged(verifiedDependencies, dependencyFingerprint, {
        code: 'LOOM_DEPENDENCIES_CHANGED_DURING_GENERATION',
        message: 'Linked canon or voice profiles changed while the editorial pass was running',
      });
      return applied.loom;
    }) : await requireLoom(loomId);
    if (!applied.changed) {
      assertEditorialSnapshotUnchanged(updated, fingerprint, {
        code: 'LOOM_CHANGED_DURING_GENERATION',
        message: 'The story changed while the editorial pass was running',
      });
      verifiedDependencies = await loadEditorialDependencies(updated);
      assertEditorialDependenciesUnchanged(verifiedDependencies, dependencyFingerprint, {
        code: 'LOOM_DEPENDENCIES_CHANGED_DURING_GENERATION',
        message: 'Linked canon or voice profiles changed while the editorial pass was running',
      });
    }
    const afterDiagnostics = await collectFableLoomEditorialDiagnostics(
      updated,
      verifiedDependencies || dependencies,
    );
    return {
      loom: updated,
      changed: applied.changed,
      changes: analysisStrings(content?.changes),
      evaluation,
      before: diagnostics.stats,
      after: afterDiagnostics.stats,
      diagnostics: afterDiagnostics,
      runId,
    };
  });
}

/** Run the deterministic variations and optionally one AI quality review. */
export async function reviewFableLoomPlaythroughs(loomId, {
  aiReview = true, maxPaths, providerId, model, effort, operationId,
} = {}) {
  const loom = await requireLoom(loomId);
  const fingerprint = editorialFingerprint(loom);
  const deterministic = analyzeLoomPlaythroughs(loom, { maxPaths });
  if (!aiReview) return { passed: deterministic.passed, deterministic, review: null, runId: null };
  const dependencies = await loadEditorialDependencies(loom);
  const dependencyFingerprint = editorialDependencyFingerprint(dependencies);
  const diagnostics = await collectFableLoomEditorialDiagnostics(
    loom,
    dependencies,
    { playthroughReport: deterministic },
  );
  const stage = 'fableloom-review-playthroughs';
  const maxPromptChars = await resolveEditorialPromptBudgetChars(
    stage,
    { providerId, model, effort },
    'fableloom-review-playthroughs',
  );
  const variables = withCompletePlaythroughDigest({
    loom,
    report: deterministic,
    maxPromptChars,
    variables: {
      storyContext: storyContext(loom),
      canonDigest: dependencies.canonDigest || '(none)',
      seriesPlanJson: seriesPlanDigest(loom),
      teleplayDigest: teleplayDigest(loom),
      deterministicDigest: diagnosticLines(diagnostics),
    },
  });
  const prompt = await renderEditorialPrompt(stage, variables, maxPromptChars);
  const { content, runId, status } = await runEditorialAi(stage, prompt, {
    providerId, model, effort, operationId,
  }, {
    action: 'review-playthroughs',
    label: 'Reviewing FableLoom playthrough variations',
    source: 'fableloom-review-playthroughs',
  });
  return finalizeEditorialOperation(status, runId, async () => {
    const current = await requireLoom(loomId);
    assertEditorialSnapshotUnchanged(current, fingerprint, {
      code: 'LOOM_CHANGED_DURING_REVIEW',
      message: 'The story changed while the playthrough review was running',
    });
    const currentDependencies = await loadEditorialDependencies(current);
    assertEditorialDependenciesUnchanged(currentDependencies, dependencyFingerprint, {
      code: 'LOOM_DEPENDENCIES_CHANGED_DURING_REVIEW',
      message: 'Linked canon or voice profiles changed while the playthrough review was running',
    });
    const review = sanitizePlaythroughReview(content, loom, deterministic);
    const hasHighFinding = review.findings.some((finding) => finding.severity === 'high');
    return {
      passed: diagnostics.passed
        && deterministic.passed
        && review.passed
        && !hasHighFinding
        && review.qualityScore >= AUTOPILOT_QUALITY_THRESHOLD,
      deterministic,
      diagnostics: compactEditorialDiagnostics(diagnostics),
      review,
      runId,
      qualityThreshold: AUTOPILOT_QUALITY_THRESHOLD,
    };
  });
}

export const __testing = {
  assertEditorialDependenciesUnchanged,
  assertEditorialPromptBudget,
  assertEditorialSnapshotUnchanged,
  castIntegrityBudgetChars,
  compactEditorialDiagnostics,
  diagnosticLines,
  editorialDependencyFingerprint,
  editorialPromptBudgetChars,
  editorialPromptCharacterCount,
  editorialFingerprint,
  exactGraphIdContract,
  finalizeEditorialOperation,
  loadEditorialDependencies,
  loomCastCharacterIds,
  loomCastIntegrityReport,
  renderEditorialPrompt,
  renderLoomCastIntegrity,
  sanitizeEvaluation,
  sanitizePlaythroughReview,
  seriesPlanDigest,
  storyContext,
  teleplayDigest,
  withCompletePlaythroughDigest,
};
