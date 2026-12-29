/**
 * Shared pure explainer for POST ladder soft-recovery and re-probe state.
 * Translates `info.recovery` (`{ active, fromLevel, thresholdAccuracy, reprobe }`)
 * from `server/lib/post/postProgression.js` into a consistent badge label,
 * semantic tone, and plain-language explanation for Progress and Settings.
 */

export function describeRecovery(info) {
  const recovery = info?.recovery;
  if (!recovery || typeof recovery !== 'object') return null;

  const active = recovery.active === true;
  const reprobe = recovery.reprobe === true;
  if (!active && !reprobe) return null;

  const floorLevel = Number.isInteger(info?.floorLevel) ? info.floorLevel : null;

  if (active) {
    const fromLevel = Number.isInteger(recovery.fromLevel)
      ? recovery.fromLevel
      : (Number.isInteger(info?.level) ? info.level + 1 : null);
    const protectedFloor = floorLevel ?? fromLevel;
    const parts = [];
    if (fromLevel != null) {
      parts.push(`Difficulty eased from L${fromLevel} for a recovery rep`);
    } else {
      parts.push('Difficulty temporarily eased for a recovery rep');
    }
    if (protectedFloor != null) {
      parts[0] = `${parts[0]}; Earned floor: L${protectedFloor} stays protected.`;
    } else {
      parts[0] = `${parts[0]}.`;
    }
    if (reprobe) {
      parts.push(
        fromLevel != null
          ? `Next qualifying run re-probes L${fromLevel}.`
          : 'Next qualifying run re-probes the higher rung.'
      );
    }
    return {
      badgeLabel: 'Soft recovery',
      tone: 'warning',
      explanation: parts.join(' '),
    };
  }

  const targetLevel = Number.isInteger(recovery.fromLevel)
    ? recovery.fromLevel
    : (Number.isInteger(info?.level) ? info.level : floorLevel);
  const reprobeSentence = targetLevel != null
    ? `Recovery complete — next qualifying run re-probes L${targetLevel}.`
    : 'Recovery complete — next qualifying run re-probes the higher rung.';
  const floorSentence = floorLevel != null
    ? ` Earned floor: L${floorLevel} stays protected.`
    : '';

  return {
    badgeLabel: 'Re-probe ready',
    tone: 'accent',
    explanation: `${reprobeSentence}${floorSentence}`,
  };
}
