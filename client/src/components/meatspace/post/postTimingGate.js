/**
 * Shared pure explainer for POST speed-gated timing-sample status.
 * Translates the current rung's `targetMs`, `timedSamples`, `avgResponseMs`,
 * `thresholds.minSamples`, and `recovery.active` into a consistent status for
 * both `ProgressiveBadge` (`PostDrillCard`) and `LadderGroupCard` (`PostProgress`).
 */

export function describeTimingGate(info) {
  if (!info || !Array.isArray(info.levels)) return null;
  const current = info.levels.find(level => level.level === info.level) || {};
  const targetMs = Number.isFinite(current.targetMs) && current.targetMs > 0 ? current.targetMs : null;
  if (targetMs == null) return null;

  const minSamples = Number.isFinite(info.thresholds?.minSamples) ? info.thresholds.minSamples : 0;
  const avgResponseMs = Number.isFinite(current.avgResponseMs) ? current.avgResponseMs : 0;
  const hasMeasuredTiming = avgResponseMs > 0;
  const timedSamples = Number.isFinite(current.timedSamples)
    ? current.timedSamples
    : (hasMeasuredTiming ? (current.samples || 0) : 0);
  const targetLabel = `${(targetMs / 1000).toFixed(1)}s`;
  const actualLabel = hasMeasuredTiming ? `${(avgResponseMs / 1000).toFixed(1)}s` : null;

  // During active soft recovery, re-probe eligibility is accuracy-only.
  // Suppress timed-Test instructions so recovery stays focused on accuracy.
  if (info.recovery?.active === true) {
    return {
      status: 'recovery_suppressed',
      targetMs,
      avgResponseMs,
      timedSamples,
      minSamples,
      hasMeasuredTiming,
      targetLabel,
      actualLabel,
      needsTimedSamples: false,
      missingTiming: false,
      badgeParts: [hasMeasuredTiming ? `${actualLabel}/${targetLabel} speed` : `—/${targetLabel} speed`],
      progressParts: [hasMeasuredTiming ? `${actualLabel} / ≤${targetLabel}` : `— / ≤${targetLabel}`],
      badgeNote: null,
      progressNote: null,
    };
  }

  // Count deficit: fewer timed Test samples than required to unlock the speed check.
  if (minSamples > 0 && timedSamples < minSamples) {
    return {
      status: 'insufficient_samples',
      targetMs,
      avgResponseMs,
      timedSamples,
      minSamples,
      hasMeasuredTiming,
      targetLabel,
      actualLabel,
      needsTimedSamples: true,
      missingTiming: false,
      badgeParts: hasMeasuredTiming
        ? [`${actualLabel}/${targetLabel} speed`, `${timedSamples}/${minSamples} timed Test`]
        : [`${timedSamples}/${minSamples} timed Test (≤${targetLabel} target)`],
      progressParts: hasMeasuredTiming
        ? [`${actualLabel} / ≤${targetLabel}`, `${timedSamples}/${minSamples} timed Test`]
        : [`${timedSamples}/${minSamples} timed Test (≤${targetLabel} target)`],
      badgeNote: 'Untimed Train runs do not count toward the speed gate — run timed Test mode to unlock it.',
      progressNote: 'Timed Test mode is needed to unlock the speed check (untimed Train runs do not count).',
    };
  }

  // Missing valid response timing: timedSamples count is met (or minSamples is 0)
  // but avgResponseMs <= 0 (e.g. legacy/historical timed records lacking responseMs).
  // Distinguish this from a count deficit without showing a bare dash or a fabricated count.
  if (!hasMeasuredTiming) {
    return {
      status: 'missing_timing',
      targetMs,
      avgResponseMs,
      timedSamples,
      minSamples,
      hasMeasuredTiming: false,
      targetLabel,
      actualLabel: null,
      needsTimedSamples: false,
      missingTiming: true,
      badgeParts: [`No response timing recorded (≤${targetLabel} target)`],
      progressParts: [`No response timing recorded (≤${targetLabel} target)`],
      badgeNote: 'Recorded results are missing valid response timing — run timed Test mode to measure speed and unlock the speed gate.',
      progressNote: 'Recorded results are missing valid response timing — run timed Test mode to measure speed and unlock the speed check.',
    };
  }

  return {
    status: 'measured',
    targetMs,
    avgResponseMs,
    timedSamples,
    minSamples,
    hasMeasuredTiming: true,
    targetLabel,
    actualLabel,
    needsTimedSamples: false,
    missingTiming: false,
    badgeParts: [`${actualLabel}/${targetLabel} speed`],
    progressParts: [`${actualLabel} / ≤${targetLabel}`],
    badgeNote: null,
    progressNote: null,
  };
}
