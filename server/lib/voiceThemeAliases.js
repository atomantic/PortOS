/**
 * Voice theme vocabulary (default id, families, modes and legacy id aliases) with no other imports.
 *
 * Kept apart from voiceUiCommands.js so the client theme catalog can read the legacy aliases on cold load without bundling the voice parser.
 */

export const DEFAULT_VOICE_THEME_ID = 'kestrel-neon';

export const VOICE_THEME_FAMILIES = Object.freeze(['classic', 'glass', 'terminal', 'blueprint', 'kestrel', 'wizardry']);
export const VOICE_THEME_MODES = Object.freeze(['day', 'night']);

export const LEGACY_THEME_ALIASES = Object.freeze({
  midnight: 'classic-midnight',
  phosphor: 'black-ice-terminal',
  ember: 'blueprint-ops',
  arctic: 'lumen-glass',
  synthwave: 'black-ice-terminal',
  'pastel-dawn': 'lumen-glass-day',
  'pastel-paper': 'classic-noon',
  'pastel-void': 'classic-midnight',
  'pastel-submarine': 'lumen-glass',
});
