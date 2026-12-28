import { getGenomeSummary } from '../genome.js';
import {
  GOALS_FILE,
  LONGEVITY_FILE,
  DEFAULT_GOALS,
  DEFAULT_LONGEVITY,
  loadJSON,
  saveJSON,
  queueDerivedIdentityWrite
} from './store.js';
import {
  computeLifeExpectancy,
  computeTimeHorizons,
  extractLongevityMarkers,
  extractCardiovascularMarkers,
  foundMarkers,
  hasAnyFoundMarkers,
  holdsMissingMarkers
} from './markers.js';
import { readEffectiveBirthDate } from '../meatspace/effectiveProfile.js';

/**
 * Overlay freshly-computed `timeHorizons` onto a stored longevity snapshot.
 *
 * `deriveLongevity()` only runs on `setBirthDate` or an explicit derive, so the
 * persisted `timeHorizons.yearsRemaining` is frozen as of that run and drifts a
 * little further from the truth every day (#4122). Every read path funnels through
 * here so urgency, feasibility and the insight rules rank on today's number.
 *
 * When the horizons can't be recomputed — no birth date, or no derived life
 * expectancy to measure against — the stored snapshot is returned untouched.
 * Nulling it there would turn "we lost the inputs" into "you have no horizons",
 * which is a different and more misleading claim than a slightly stale number.
 */
export function applyFreshTimeHorizons(longevity, birthDate) {
  const timeHorizons = computeTimeHorizons(birthDate, longevity?.lifeExpectancy?.adjusted);
  if (!timeHorizons) return longevity;
  return { ...longevity, timeHorizons };
}

/**
 * `applyFreshTimeHorizons` against the birth date goals are planned from: the
 * synced MortalLoom one when sync supplies it, else goals.json. A synced clear
 * (or unusable date) drops the horizons rather than keeping ones computed from
 * a date the user has since removed.
 */
export async function applyGoalTimeHorizons(longevity, goals) {
  const birth = await readEffectiveBirthDate(goals?.birthDate);
  const dropped = birth.synced && Number.isNaN(new Date(birth.birthDate || '').getTime());
  return {
    birth,
    dropped,
    longevity: dropped ? { ...longevity, timeHorizons: null } : applyFreshTimeHorizons(longevity, birth.birthDate),
  };
}

const needsCorrection = (record) => holdsMissingMarkers(record.longevityMarkers, record.cardiovascularMarkers);

/**
 * The stored record. One that counted markers the genome file does not contain is derived again from
 * its other markers. It keeps its `derivedAt` (a newer derivation on a peer must still win the sync)
 * and its stored horizons, which every reader replaces.
 */
export async function readStoredLongevity() {
  const existing = await loadJSON(LONGEVITY_FILE, DEFAULT_LONGEVITY);
  if (!needsCorrection(existing)) return existing;
  return queueDerivedIdentityWrite(LONGEVITY_FILE, async () => {
    const latest = await loadJSON(LONGEVITY_FILE, DEFAULT_LONGEVITY, { strict: true });
    if (!needsCorrection(latest)) return latest;
    const longevityMarkers = foundMarkers(latest.longevityMarkers);
    const cardiovascularMarkers = foundMarkers(latest.cardiovascularMarkers);
    const { timeHorizons: _none, ...scores } = computeLifeExpectancy(longevityMarkers, cardiovascularMarkers, null);
    const corrected = { ...latest, longevityMarkers, cardiovascularMarkers, ...scores };
    await saveJSON(LONGEVITY_FILE, corrected);
    return corrected;
  });
}

/**
 * Load the persisted longevity snapshot with `timeHorizons` re-derived against
 * today. Callers that already hold the goals record should call
 * `applyFreshTimeHorizons` directly rather than paying for the extra read here.
 */
export async function readLongevity() {
  const [longevity, goals] = await Promise.all([
    readStoredLongevity(),
    loadJSON(GOALS_FILE, DEFAULT_GOALS)
  ]);
  return (await applyGoalTimeHorizons(longevity, goals)).longevity;
}

export async function getLongevity() {
  const existing = await readLongevity();
  if (existing.derivedAt) return existing;
  // The queue is not re-entrant, so the full read stays outside it.
  const created = await queueDerivedIdentityWrite(LONGEVITY_FILE, async () => {
    const latest = await loadJSON(LONGEVITY_FILE, DEFAULT_LONGEVITY);
    return latest.derivedAt ? null : saveLongevity();
  });
  return created ?? readLongevity();
}

/**
 * True when the longevity record says something about the user: marker coverage
 * (confidence) or a birth date (time horizons). The default derivation has neither
 * and holds only the population average, so its figure is not a personal statement.
 */
export const isStatedLongevity = (record) => record?.confidence > 0 || !!record?.timeHorizons;

export function deriveLongevity(birthDate, options) {
  return queueDerivedIdentityWrite(LONGEVITY_FILE, () => saveLongevity(birthDate, options));
}

async function saveLongevity(birthDate, { withoutGenetics = false } = {}) {
  const genomeSummary = withoutGenetics ? null : await getGenomeSummary();
  const savedMarkers = genomeSummary?.savedMarkers || {};

  const existing = withoutGenetics ? null : await loadJSON(LONGEVITY_FILE, DEFAULT_LONGEVITY, { strict: true });
  // A machine without the genome still uses the markers synced from the one that has it.
  const useSyncedMarkers = !withoutGenetics && !genomeSummary?.uploaded;
  const longevityMarkers = useSyncedMarkers ? foundMarkers(existing.longevityMarkers) : extractLongevityMarkers(savedMarkers);
  const cardiovascularMarkers = useSyncedMarkers ? foundMarkers(existing.cardiovascularMarkers) : extractCardiovascularMarkers(savedMarkers);

  // Use the provided birthDate, else the effective one over goals.json
  const goals = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
  const effectiveBirthDate = birthDate || (await readEffectiveBirthDate(goals.birthDate)).birthDate || null;

  const { longevityScore, cardiovascularRisk, lifeExpectancy, timeHorizons, confidence } =
    computeLifeExpectancy(longevityMarkers, cardiovascularMarkers, effectiveBirthDate);

  const longevity = {
    longevityMarkers,
    cardiovascularMarkers,
    longevityScore,
    cardiovascularRisk,
    lifeExpectancy,
    timeHorizons,
    confidence,
    derivedAt: new Date().toISOString()
  };
  const hasMarkersNow = hasAnyFoundMarkers(longevityMarkers, cardiovascularMarkers);
  const hadMarkers = hasAnyFoundMarkers(existing?.longevityMarkers, existing?.cardiovascularMarkers);
  // Explicit erasure marker: lets a peer merge prefer this marker-free record over
  // older populated snapshots (see signalAwareLWW in syncMerge.js). A later
  // derivation of the cleared record keeps it; real markers drop it.
  const geneticsClearedAt = withoutGenetics
    ? longevity.derivedAt
    : useSyncedMarkers
      ? (hasMarkersNow ? undefined : existing?.geneticsClearedAt)
      : (!hasMarkersNow && (hadMarkers || existing?.geneticsClearedAt) ? longevity.derivedAt : undefined);
  if (geneticsClearedAt) longevity.geneticsClearedAt = geneticsClearedAt;

  await saveJSON(LONGEVITY_FILE, longevity);
  const markerCount = Object.keys(longevityMarkers).length + Object.keys(cardiovascularMarkers).length;
  console.log(`🧬 Longevity derived: ${markerCount} markers`);

  return longevity;
}
