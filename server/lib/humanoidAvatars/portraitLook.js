/** Shared display settings for a MetaHuman portrait, independent of its source geometry and textures. */
export const PORTRAIT_IRIS_OPTIONS = Object.freeze(['hazel', 'brown', 'blue', 'green', 'original']);

const level = (value, fallback) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;

export function normalizePortraitLook(value) {
  return {
    studio: typeof value?.studio === 'boolean' ? value.studio : true,
    brows: level(value?.brows, 0.8),
    iris: PORTRAIT_IRIS_OPTIONS.includes(value?.iris) ? value.iris : 'hazel',
    finish: level(value?.finish, 0.5),
    light: level(value?.light, 0.5),
  };
}
