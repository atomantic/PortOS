/**
 * Image verification profiles offered by the single-image and batch verify controls.
 */

export const VERIFICATION_PROFILES = [
  { id: 'strict_anatomy', label: 'Strict Anatomy (Hands & Limbs)' },
  { id: 'composition_and_text', label: 'Composition & Typography' },
  { id: 'full_audit', label: 'Comprehensive Quality Audit' },
  { id: 'quick_screen', label: 'Quick Defect Screen' },
];

export const DEFAULT_VERIFICATION_PROFILE = 'strict_anatomy';
