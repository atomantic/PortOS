/** Cast features that can be held or varied together in an Explorer round, and their shared prompt instructions. */

export const CAST_FEATURES = Object.freeze({
  face: 'Face',
  age: 'Age',
  hair: 'Hair',
  clothing: 'Clothing style',
  build: 'Build',
  facialHair: 'Facial hair',
  accessories: 'Accessories',
});
export const CAST_FEATURE_HINT_MAX = 160;
export const CAST_FEATURE_MODES = Object.freeze(['lock', 'explore']);

// Rebuild from known keys for gallery metadata, which can come from another
// version. Omit neutral controls so ordinary rounds keep the original contract.
export function castFeatureSubject(kind, features) {
  if (kind !== 'character' || !features || typeof features !== 'object') return {};
  const castFeatures = {};
  for (const key of Object.keys(CAST_FEATURES)) {
    const feature = features[key];
    if (!CAST_FEATURE_MODES.includes(feature?.mode)) continue;
    const hint = typeof feature.hint === 'string' ? feature.hint.trim() : '';
    castFeatures[key] = { mode: feature.mode, ...(hint && hint.length <= CAST_FEATURE_HINT_MAX && { hint }) };
  }
  return Object.keys(castFeatures).length ? { castFeatures } : {};
}

export function castFeatureLabels(features, mode, includeHints = false) {
  return Object.entries(CAST_FEATURES).flatMap(([key, label]) => {
    const feature = features?.[key];
    if (feature?.mode !== mode) return [];
    return [includeHints && feature.hint ? `${label} (${feature.hint})` : label];
  });
}

export const allFeaturesLocked = features => Object.keys(CAST_FEATURES).every(key => features?.[key]?.mode === 'lock');

export function castFeatureInstructions(features, branch) {
  if (!features) return '';
  const locked = castFeatureLabels(features, 'lock', true);
  const explore = castFeatureLabels(features, 'explore', true);
  if (!locked.length && !explore.length) return '';
  return [
    branch
      ? 'Use the picked character as the baseline. Apply the feature choices below even if earlier descriptions or a variation disagree.'
      : 'Use the character described in the idea and any reference images as the baseline for these feature choices.',
    locked.length && `Keep these features fixed across all options, using the stated details where given: ${locked.join('; ')}.`,
    explore.length
      ? `Vary only these character features across the options: ${explore.join('; ')}. Keep every other character feature consistent.`
      : allFeaturesLocked(features)
        ? 'Keep the full design fixed. Limit differences to subtle expression and fabric folds.'
        : 'Vary the remaining features without changing the locked ones.',
    'Each option shows one person at one age, with a single consistent look across all views.',
    features.face?.mode === 'explore' && 'Audition distinct facial identities for the role. Keep any age and hair constraints.',
    features.face?.mode === 'lock' && 'Preserve facial identity, bone structure, eye shape, nose and mouth.',
    features.age?.mode === 'explore' && features.face?.mode !== 'explore' && 'Show the same person at visibly different ages.',
  ].filter(Boolean).join('\n');
}
