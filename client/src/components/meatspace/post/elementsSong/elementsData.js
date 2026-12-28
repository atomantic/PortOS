import { shuffle } from '../../../../../../server/lib/arrayUtils.js';
import { partitionElementFlashCandidates } from '../../../../../../server/lib/post/postElementFlash.js';

// Standard periodic table layout: [row][col] = symbol or null
export const PERIODIC_TABLE = [
  ['H',  null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,'He'],
  ['Li','Be', null,null,null,null,null,null,null,null,null,null,'B', 'C', 'N', 'O', 'F', 'Ne'],
  ['Na','Mg', null,null,null,null,null,null,null,null,null,null,'Al','Si','P', 'S', 'Cl','Ar'],
  ['K', 'Ca','Sc','Ti','V', 'Cr','Mn','Fe','Co','Ni','Cu','Zn','Ga','Ge','As','Se','Br','Kr'],
  ['Rb','Sr','Y', 'Zr','Nb','Mo','Tc','Ru','Rh','Pd','Ag','Cd','In','Sn','Sb','Te','I', 'Xe'],
  ['Cs','Ba','La','Hf','Ta','W', 'Re','Os','Ir','Pt','Au','Hg','Tl','Pb','Bi','Po','At','Rn'],
  ['Fr','Ra','Ac','Rf','Db','Sg','Bh','Hs','Mt','Ds','Rg','Cn','Nh','Fl','Mc','Lv','Ts','Og'],
  // Lanthanides (Ce-Lu) and Actinides (Th-Lr) as separate rows
  [null,null,null,'Ce','Pr','Nd','Pm','Sm','Eu','Gd','Tb','Dy','Ho','Er','Tm','Yb','Lu',null],
  [null,null,null,'Th','Pa','U', 'Np','Pu','Am','Cm','Bk','Cf','Es','Fm','Md','No','Lr',null],
];

// Element categories for color coding
export const ELEMENT_CATEGORIES = {
  'alkali-metal': { label: 'Alkali Metal', color: 'bg-red-500/50', border: 'border-red-500/40', symbols: new Set(['Li','Na','K','Rb','Cs','Fr']) },
  'alkaline-earth': { label: 'Alkaline Earth', color: 'bg-orange-500/50', border: 'border-orange-500/40', symbols: new Set(['Be','Mg','Ca','Sr','Ba','Ra']) },
  'transition-metal': { label: 'Transition Metal', color: 'bg-yellow-600/40', border: 'border-yellow-600/40', symbols: new Set(['Sc','Ti','V','Cr','Mn','Fe','Co','Ni','Cu','Zn','Y','Zr','Nb','Mo','Tc','Ru','Rh','Pd','Ag','Cd','Hf','Ta','W','Re','Os','Ir','Pt','Au','Hg','Rf','Db','Sg','Bh','Hs','Mt','Ds','Rg','Cn']) },
  'post-transition': { label: 'Post-Transition', color: 'bg-teal-500/40', border: 'border-teal-500/40', symbols: new Set(['Al','Ga','In','Sn','Tl','Pb','Bi','Nh','Fl','Mc','Lv']) },
  'metalloid': { label: 'Metalloid', color: 'bg-cyan-500/40', border: 'border-cyan-500/40', symbols: new Set(['B','Si','Ge','As','Sb','Te']) },
  'nonmetal': { label: 'Nonmetal', color: 'bg-green-500/50', border: 'border-green-500/40', symbols: new Set(['H','C','N','O','P','S','Se']) },
  'halogen': { label: 'Halogen', color: 'bg-sky-500/50', border: 'border-sky-500/40', symbols: new Set(['F','Cl','Br','I','At','Ts']) },
  'noble-gas': { label: 'Noble Gas', color: 'bg-purple-500/50', border: 'border-purple-500/40', symbols: new Set(['He','Ne','Ar','Kr','Xe','Rn','Og']) },
  'lanthanide': { label: 'Lanthanide', color: 'bg-pink-500/40', border: 'border-pink-500/40', symbols: new Set(['La','Ce','Pr','Nd','Pm','Sm','Eu','Gd','Tb','Dy','Ho','Er','Tm','Yb','Lu']) },
  'actinide': { label: 'Actinide', color: 'bg-rose-600/40', border: 'border-rose-600/40', symbols: new Set(['Ac','Th','Pa','U','Np','Pu','Am','Cm','Bk','Cf','Es','Fm','Md','No','Lr']) },
};

export function getCategory(sym) {
  for (const [id, cat] of Object.entries(ELEMENT_CATEGORIES)) {
    if (cat.symbols.has(sym)) return { id, ...cat };
  }
  return null;
}

export const ROW_LABELS = [null, null, null, null, null, null, null, 'Lanthanides', 'Actinides'];

function bucketAccuracy(buckets) {
  const attempted = Object.values(buckets || {})
    .map(stat => {
      const progress = elementMasteryProgress(stat);
      return progress.mastered && progress.attempts === 0
        ? { ...progress, attempts: 1, correct: 1, accuracy: 1 }
        : progress;
    })
    .filter(progress => progress.attempts > 0);
  if (attempted.length === 0) return null;
  const attempts = attempted.reduce((sum, progress) => sum + progress.attempts, 0);
  const correct = attempted.reduce((sum, progress) => sum + progress.correct, 0);
  return attempts > 0 ? correct / attempts : null;
}

const ELEMENT_MASTERY_MIN_ATTEMPTS = 3;
const ELEMENT_MASTERY_TARGET_ACCURACY = 0.8;
const ELEMENT_FLASH_MAINTENANCE_SHARE = 0.2;
const DELAYED_RECALL_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Mirror the server's decay-aware mastery gate for every Elements UI surface.
// Recent answers take precedence; cumulative counts remain the legacy fallback.
export function elementMasteryProgress(stat) {
  const hasRecent = Array.isArray(stat?.recent) && stat.recent.length > 0;
  const attempts = hasRecent
    ? stat.recent.length
    : (Number.isFinite(stat?.attempts) ? stat.attempts : 0);
  const correct = hasRecent
    ? stat.recent.reduce((sum, result) => sum + (result ? 1 : 0), 0)
    : (Number.isFinite(stat?.correct) ? stat.correct : 0);
  const accuracy = attempts > 0 ? correct / attempts : 0;

  return {
    accuracy,
    attempts,
    correct,
    hasRecent,
    mastered: typeof stat?.masteredAt === 'string' || (attempts >= ELEMENT_MASTERY_MIN_ATTEMPTS
      && accuracy >= ELEMENT_MASTERY_TARGET_ACCURACY),
  };
}

/**
 * Which practice mode to lead with on the Elements page (issue #3249) — the
 * surface offers five modes with no ordering, so a "Start here" hint answers
 * "which do I pick?". Pure, so it's unit-testable. Follows study → test → apply:
 *   - nothing practiced yet    → Flash Cards (study the name↔symbol pairings)
 *   - element recall still weak → Element Flash (test those pairings)
 *   - elements solid, verses not → Fill the Lyrics
 *   - everything solid          → Element Flash as maintenance
 */
export function recommendedElementsMode(mastery) {
  if (mastery?.retention?.status === 'attested' || mastery?.retention?.status === 'mastered') return null;
  const elementAccuracy = bucketAccuracy(mastery?.elements);
  if (elementAccuracy === null) return 'element-study';
  if (elementAccuracy < 0.8) return 'element-flash';
  const chunkAccuracy = bucketAccuracy(mastery?.chunks);
  if (chunkAccuracy === null || chunkAccuracy < 0.8) return 'fill-blank';
  return 'element-flash';
}

// Element [symbol, info] entries ordered weakest-mastery-first, so the passive
// study deck surfaces the least-known elements first.
export function weakestFirstElements(elementMap, mastery) {
  return shuffle(Object.entries(elementMap)).sort((a, b) => {
    const progressA = elementMasteryProgress(mastery.elements?.[a[0]]);
    const progressB = elementMasteryProgress(mastery.elements?.[b[0]]);
    return progressA.accuracy - progressB.accuracy;
  });
}

function masteredSortTime(stat) {
  const practicedMs = Date.parse(stat?.lastPracticed ?? '');
  if (Number.isFinite(practicedMs)) return practicedMs;
  const masteredMs = Date.parse(stat?.masteredAt ?? '');
  return Number.isFinite(masteredMs) ? masteredMs : 0;
}

function isDelayedRecallReady(stat, nowMs) {
  if (!Number.isFinite(nowMs)) return false;
  const timestamps = [stat?.lastPracticed, stat?.masteredAt]
    .map(ts => Date.parse(ts ?? ''))
    .filter(Number.isFinite);
  const referenceMs = timestamps.length ? Math.max(...timestamps) : 0;
  return nowMs - referenceMs >= DELAYED_RECALL_MIN_INTERVAL_MS;
}

/**
 * Select up to `count` [symbol, info] entries for standalone Element Flash,
 * scoping unmastered cards to the first 8 unmastered elements ordered by
 * `atomicNumber` (mirroring server Element Flash drills) while preserving up to
 * a 20% maintenance share of mastered elements when both pools are non-empty.
 * Mastered candidates at least 24 hours old are prioritized first, ordered by
 * oldest `lastPracticed` (falling back to `masteredAt` or 0).
 */
export function selectElementFlashDeck(elementMap, mastery, count = 15, now = new Date()) {
  if (count <= 0) return [];

  const elements = mastery?.elements || {};
  const { unmastered: unmasteredEntries, mastered: masteredEntries } = partitionElementFlashCandidates(
    elementMap,
    elements,
    stat => elementMasteryProgress(stat).mastered,
  );

  const totalCandidates = unmasteredEntries.length + masteredEntries.length;
  const maxDeck = Math.min(count, totalCandidates);
  if (maxDeck <= 0) return [];

  const unmastered = unmasteredEntries.map(entry => {
    const stat = elements[entry[0]] || null;
    return { entry, stat, progress: elementMasteryProgress(stat) };
  });
  const mastered = masteredEntries.map(entry => {
    const stat = elements[entry[0]] || null;
    return { entry, stat, progress: elementMasteryProgress(stat) };
  });

  let unmasteredTake = 0;
  let masteredTake = 0;
  if (unmastered.length === 0) {
    masteredTake = maxDeck;
  } else if (mastered.length === 0 || maxDeck < 2) {
    unmasteredTake = Math.min(unmastered.length, maxDeck);
  } else {
    const baseMaintenance = Math.min(
      mastered.length,
      maxDeck - 1,
      Math.max(1, Math.floor(maxDeck * ELEMENT_FLASH_MAINTENANCE_SHARE)),
    );
    if (unmastered.length >= maxDeck - baseMaintenance) {
      unmasteredTake = maxDeck - baseMaintenance;
      masteredTake = baseMaintenance;
    } else {
      unmasteredTake = unmastered.length;
      const proportionalMaintenance = Math.max(
        1,
        Math.floor((unmasteredTake * ELEMENT_FLASH_MAINTENANCE_SHARE) / (1 - ELEMENT_FLASH_MAINTENANCE_SHARE)),
      );
      masteredTake = Math.min(mastered.length, maxDeck - unmasteredTake, proportionalMaintenance);
    }
  }

  const pickedUnmastered = shuffle(unmastered)
    .sort((a, b) => a.progress.accuracy - b.progress.accuracy)
    .slice(0, unmasteredTake)
    .map(item => item.entry);

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const pickedMastered = shuffle(mastered)
    .sort((a, b) => {
      const readyA = isDelayedRecallReady(a.stat, nowMs);
      const readyB = isDelayedRecallReady(b.stat, nowMs);
      if (readyA !== readyB) return readyA ? -1 : 1;
      const timeA = masteredSortTime(a.stat);
      const timeB = masteredSortTime(b.stat);
      if (timeA !== timeB) return timeA - timeB;
      return a.progress.accuracy - b.progress.accuracy;
    })
    .slice(0, masteredTake)
    .map(item => item.entry);

  return [...pickedUnmastered, ...pickedMastered];
}
