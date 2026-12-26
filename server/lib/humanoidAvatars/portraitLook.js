/** Shared display settings for a MetaHuman portrait, independent of its source geometry and textures. */
export const PORTRAIT_IRIS_OPTIONS = Object.freeze(['hazel', 'brown', 'blue', 'green', 'original']);
export const PORTRAIT_FIT_KEYS = Object.freeze([
  'jawWidth', 'neckWidth', 'hairVolume', 'hairLength', 'collarHeight', 'lapelWidth', 'weave',
]);

const level = (value, fallback) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;

export function normalizePortraitLook(value) {
  // Store only departures from the imported shape. Clearing the controls
  // restores the same look (and Cast comparison) as a legacy portrait.
  const fit = {};
  for (const key of PORTRAIT_FIT_KEYS) {
    const amount = value?.fit?.[key];
    if (Number.isFinite(amount) && amount !== 0) fit[key] = Math.max(-1, Math.min(1, amount));
  }
  return {
    studio: typeof value?.studio === 'boolean' ? value.studio : true,
    brows: level(value?.brows, 0.8),
    iris: PORTRAIT_IRIS_OPTIONS.includes(value?.iris) ? value.iris : 'hazel',
    finish: level(value?.finish, 0.5),
    light: level(value?.light, 0.5),
    ...(Object.keys(fit).length && { fit }),
  };
}
