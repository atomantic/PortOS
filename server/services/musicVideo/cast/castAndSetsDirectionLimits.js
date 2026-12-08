/** Bounds shared by Cast & Sets response parsing, normalization and director edits. */
export const CAST_SETS_LIMITS = Object.freeze({
  looks: { min: 1, max: 4 },
  sets: { min: 3, max: 8 },
  tests: { min: 2, max: 4 },
  rules: 6,
  expressions: 8,
  questions: 4,
  overlayElements: 4,
  // Every supporting character in one direction: the catalog-linked ones the
  // director cast (fixedSupportingCast) first, then any the model invents, in
  // the room left. Each gets its own sheet; how many sheets a single shot can
  // carry is bounded downstream (MAX_CAST_INPUTS, the reference-list budget).
  cast: 24,
  // Recurring objects (cameras, instruments, vehicles, signature items) on one prop sheet.
  props: 6,
  forms: 3,
});
export const CAST_SETS_IMAGE_ROLES = Object.freeze(['background', 'texture', 'decoration', 'cutout']);
export const CAST_SETS_PROTAGONIST_KINDS = Object.freeze(['human', 'vehicle', 'robot', 'creature', 'object']);
export const TEXT = 1000;
export const SHORT = 120;
export const HEIGHT = 80;
