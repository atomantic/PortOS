/** Modeling acceptance goals, not calibrated identity probabilities. The
 * immutable manifest keeps the requested thresholds even if presets evolve. */
export const CAST_LIKENESS_TARGETS = Object.freeze({
  standard: Object.freeze({ label: 'Standard', landmarkTolerance: 0.04, contourTolerance: 0.03, holdoutRegressionTolerance: 0.01 }),
  high: Object.freeze({ label: 'High precision', landmarkTolerance: 0.025, contourTolerance: 0.02, holdoutRegressionTolerance: 0.005 }),
  production: Object.freeze({ label: 'Production fidelity', landmarkTolerance: 0.015, contourTolerance: 0.01, holdoutRegressionTolerance: 0.003 }),
});
export const DEFAULT_CAST_LIKENESS_TARGET = 'high';

export function castLikenessTarget(level, builtFrom, references = []) {
  if (!Object.hasOwn(CAST_LIKENESS_TARGETS, level)) return null;
  // Match the comparison's first staged portrait; it may not have a body-view slot.
  const portrait = references.find(row => row.kind === 'portrait');
  const requiredSourceMediaKeys = [...new Set([...Object.values(builtFrom || {}), ...(portrait ? [portrait.mediaKey] : [])])];
  const requiredNormalizers = Object.fromEntries(requiredSourceMediaKeys.map(key =>
    [key, key === portrait?.mediaKey ? 'face-width' : 'body-height']));
  return { level, ...CAST_LIKENESS_TARGETS[level], requiredSourceMediaKeys, requiredNormalizers };
}

/** Checks the agent's submitted observations against the pinned target. This
 * is neither independent measurement nor an importer/rig validity decision.
 * Partial evidence remains useful without being mislabeled target met. */
export function assessCastLikeness(target, evidence, iteration) {
  if (!target) return null;
  const result = { target, ...(iteration && { iteration }), status: 'unverified' };
  if (!iteration) return { ...result, reason: 'No iteration outcome was reported.' };
  if (iteration.stop !== 'target-met') {
    return { ...result, status: iteration.stop, reason: iteration.reason };
  }
  const metrics = evidence?.metrics || [];
  const views = target.requiredSourceMediaKeys;
  if (!target.requiredNormalizers || !views.every(key => Object.hasOwn(target.requiredNormalizers, key))) {
    return { ...result, reason: 'This request predates pinned source normalization; target attainment cannot be verified.' };
  }
  const isContour = row => row.metric === 'contour-mean-absolute';
  const adequate = row => row.sampleCount >= (isContour(row) ? 8 : 3);
  // Scope is explicit rather than inferred from arbitrary region names.
  // Canonical body coverage cannot be supplied by face-only measurements.
  const isComparable = row => {
    if (row.regionScope !== 'face' && row.regionScope !== 'body') return false;
    const pinned = Object.hasOwn(target.requiredNormalizers, row.sourceMediaKey) ? target.requiredNormalizers[row.sourceMediaKey] : null;
    if (pinned === 'face-width' && row.regionScope !== 'face') return false;
    return row.normalizer === (row.regionScope === 'face' ? 'face-width' : 'body-height');
  };
  const comparable = metrics.filter(isComparable);
  const canonical = comparable.filter(row => views.includes(row.sourceMediaKey) && row.normalizer === target.requiredNormalizers[row.sourceMediaKey]);
  const covers = views.length > 0 && views.every(key =>
    canonical.some(row => row.sourceMediaKey === key && !isContour(row) && adequate(row))
    && canonical.some(row => row.sourceMediaKey === key && isContour(row) && adequate(row)));
  const fit = canonical.some(row => row.split === 'fit' && adequate(row) && !isContour(row));
  const holdout = canonical.some(row => row.split === 'holdout' && adequate(row) && !isContour(row));
  const outside = comparable.some(row => row.after > (isContour(row) ? target.contourTolerance : target.landmarkTolerance)
    || (row.split === 'holdout' && row.after - row.before > target.holdoutRegressionTolerance));
  if (outside) return { ...result, status: 'not-met', reason: 'Reported residuals exceed the pinned acceptance goals or holdout regression tolerance.' };
  if (comparable.length !== metrics.length) {
    return { ...result, reason: 'Reported measurements use missing or incompatible region scopes or normalization; use fixed face-width or body-height spans, not canvas height.' };
  }
  if (evidence?.status !== 'measured' || !covers || !fit || !holdout || !iteration.visualChecksPassed || iteration.iterationCount < 1) {
    return { ...result, reason: 'Target met was reported, but source-view landmark/contour coverage, holdout or visual checks are incomplete.' };
  }
  return { ...result, status: 'reported-met', reason: iteration.reason };
}

export const CAST_LIKENESS_GUIDANCE = `ITERATE TOWARD THE REQUESTED LIKENESS TARGET IN THIS RUN:
- Read manifest.likenessTarget for the pinned acceptance goals (if absent, use ordinary measured-fit guidance). These are normalized geometric residual tolerances, not a percentage of identity or a guarantee of perfect likeness. Landmark and contour tolerances apply to each reported region/view, not a pooled average that hides a bad face or profile. The holdout regression tolerance is an absolute normalized distance budget. Choose meaningful, sufficiently localized regions and document normalization and measurement uncertainty. For each metric record regionScope ("face" or "body") and the actual visible source span, raw pixel residuals, and normalized ratio in your diagnostic notes. Use manifest.likenessTarget.requiredNormalizers: canonical portrait uses face-width (actual visible facial breadth at a fixed stable landmark span), canonical whole-body views use body-height (actual visible body height from crown to sole, excluding canvas margins); supplemental face metrics always use face-width even on a full-body view. Body regions and contours use body-height. Freeze the denominator for every iteration, do not substitute image-height or arbitrary crops. If a reliable source span is unavailable, report limited evidence, not a target-met claim. Do not change the chosen regions, camera, normalizers or holdout split to pass. Include every source key in manifest.likenessTarget.requiredSourceMediaKeys: canonical body views and the first staged portrait when available; if a view cannot provide trustworthy landmarks or contours, explain why and report limited evidence instead of pretending coverage. Check both landmark and contour evidence per view; include held-out landmarks reserved from the fitting objective, at least three confident landmark samples and eight contour samples per view/metric where possible. Check distinctive material/texture, identity and visual fidelity as well as geometry.
- Do not stop after a first plausible pass. Within the same agent run, measure the starting model, sculpt, render with frozen cameras, measure the new candidate, inspect overlays/holdouts, and repeat until acceptance targets are reached or a concrete stopping condition below applies. Prioritize the worst reliable region; keep the best verified candidate, roll back a worsening edit, and reevaluate visual/rig integrity after geometry and material changes. A holdout consulted while choosing candidates is validation evidence, not an independent final test; reserve untouched final landmarks/views when feasible and disclose if none remain. Save iteration-by-iteration evidence, uncertainty and candidate selection in editable local work. No fixed small iteration count; use the available task resources intelligently. No autonomous follow-up jobs or retries outside this task.
- Stop at target only when all usable views/regions meet these goals without material holdout regression, manual visual identity/material checks pass, and required native rig/import validation remains intact. If progress genuinely plateaus despite different meaningful fitting attempts, reference inconsistency/occlusion or measurement uncertainty prevents reaching/verifying the goal, or actual resource limits are reached, explain the specific blocker and preserve the strongest verified usable candidate. A cancelled task must not deliver. Never describe an unmet goal as met, and never deliver an unusable rig. A usable limited result is a new candidate for human review, not proof of achieved likeness.
- Include likenessIteration in the local completion body: {"stop":"target-met"|"plateau"|"unverifiable"|"resource-limit","iterationCount":1,"visualChecksPassed":true,"reason":"Specific stopping evidence and best candidate rationale"}. Count actual fit/render/measure iterations (not number of commands), use false for incomplete visual checks, and provide fitEvidence with the final candidate measurements including before/after and holdouts. The server compares the supplied observations to the pinned goals; it cannot independently verify identity. If the goal cannot be verified, report that honestly.`;
