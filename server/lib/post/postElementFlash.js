/** Pure helper for scoping Element Flash candidates to a deterministic 8-element working set. */

// Bounded active working set of unmastered elements for Element Flash so
// repeated sessions clear the 3-attempt mastery gate before introducing more.
export const ELEMENT_FLASH_WORKING_SET_SIZE = 8;

/**
 * Partition `elementMap` entries into a deterministic active working set of
 * unmastered elements (ordered by `atomicNumber` ascending, symbol `localeCompare`
 * tie-breaker) and the full mastered pool for maintenance review.
 */
export function partitionElementFlashCandidates(
  elementMap,
  elementMastery = {},
  isMastered = () => false,
  workingSetSize = ELEMENT_FLASH_WORKING_SET_SIZE,
) {
  const entries = Object.entries(elementMap || {}).sort((a, b) => {
    const numA = a[1]?.atomicNumber ?? Number.MAX_SAFE_INTEGER;
    const numB = b[1]?.atomicNumber ?? Number.MAX_SAFE_INTEGER;
    if (numA !== numB) return numA - numB;
    return a[0].localeCompare(b[0]);
  });

  const unmastered = [];
  const mastered = [];
  for (const entry of entries) {
    const [symbol] = entry;
    if (isMastered(elementMastery?.[symbol] || null)) {
      mastered.push(entry);
    } else {
      unmastered.push(entry);
    }
  }

  return {
    unmastered: unmastered.slice(0, Math.max(0, workingSetSize)),
    mastered,
  };
}
