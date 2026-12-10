/**
 * Pure resolvers for voice-driven theme switching and transceiver/shell UI commands.
 *
 * Shared by the client Tier-1 fast path and the server voice tools so spoken theme and
 * transceiver requests resolve identically everywhere with zero DOM or Node dependencies.
 */

import {
  DEFAULT_VOICE_THEME_ID,
  LEGACY_THEME_ALIASES,
  VOICE_THEME_FAMILIES,
  VOICE_THEME_MODES,
} from './voiceThemeAliases.js';

// Re-exported so existing importers keep one import path for the voice theme vocabulary.
export { DEFAULT_VOICE_THEME_ID, LEGACY_THEME_ALIASES, VOICE_THEME_FAMILIES, VOICE_THEME_MODES };

export const VOICE_THEME_CATALOG = Object.freeze([
  Object.freeze({ id: 'classic-midnight', label: 'Classic Midnight', family: 'classic', mode: 'night' }),
  Object.freeze({ id: 'classic-noon', label: 'Classic Noon', family: 'classic', mode: 'day' }),
  Object.freeze({ id: 'lumen-glass', label: 'Lumen Glass', family: 'glass', mode: 'night' }),
  Object.freeze({ id: 'lumen-glass-day', label: 'Lumen Glass Day', family: 'glass', mode: 'day' }),
  Object.freeze({ id: 'black-ice-terminal', label: 'Black ICE Terminal', family: 'terminal', mode: 'night' }),
  Object.freeze({ id: 'black-ice-terminal-day', label: 'Phosphor Paper', family: 'terminal', mode: 'day' }),
  Object.freeze({ id: 'blueprint-ops', label: 'Blueprint Ops', family: 'blueprint', mode: 'night' }),
  Object.freeze({ id: 'blueprint-ops-day', label: 'Drafting Paper', family: 'blueprint', mode: 'day' }),
  Object.freeze({ id: 'kestrel-neon', label: 'Kestrel Neon', family: 'kestrel', mode: 'night' }),
  Object.freeze({ id: 'kestrel-neon-day', label: 'Kestrel Dawn', family: 'kestrel', mode: 'day' }),
  Object.freeze({ id: 'wizardry', label: 'Wizardry', family: 'wizardry', mode: 'night' }),
  Object.freeze({ id: 'wizardry-day', label: 'Wizardry Parchment', family: 'wizardry', mode: 'day' }),
]);

export const VOICE_TRANSCEIVER_ACTIONS = Object.freeze([
  'minimize',
  'show',
  'hide',
  'mute',
  'unmute',
  'channel',
  'command_palette',
  'sidebar_collapse',
  'sidebar_expand',
  'sidebar_toggle',
]);

const THEME_BY_ID = new Map(VOICE_THEME_CATALOG.map((entry) => [entry.id, entry]));

// Named theme phrases that imply a specific theme (and default mode unless a mode
// word like "day"/"night" explicitly overrides it).
const NAMED_THEME_PHRASES = Object.freeze({
  'classic midnight': { family: 'classic', defaultMode: 'night' },
  midnight: { family: 'classic', defaultMode: 'night' },
  'classic noon': { family: 'classic', defaultMode: 'day' },
  noon: { family: 'classic', defaultMode: 'day' },
  'lumen glass': { family: 'glass', defaultMode: 'night' },
  lumen: { family: 'glass', defaultMode: 'night' },
  arctic: { family: 'glass', defaultMode: 'night' },
  'pastel dawn': { family: 'glass', defaultMode: 'day' },
  'black ice terminal': { family: 'terminal', defaultMode: 'night' },
  'black ice': { family: 'terminal', defaultMode: 'night' },
  phosphor: { family: 'terminal', defaultMode: 'night' },
  synthwave: { family: 'terminal', defaultMode: 'night' },
  'phosphor paper': { family: 'terminal', defaultMode: 'day' },
  'blueprint ops': { family: 'blueprint', defaultMode: 'night' },
  ember: { family: 'blueprint', defaultMode: 'night' },
  'drafting paper': { family: 'blueprint', defaultMode: 'day' },
  drafting: { family: 'blueprint', defaultMode: 'day' },
  'kestrel neon': { family: 'kestrel', defaultMode: 'night' },
  neon: { family: 'kestrel', defaultMode: 'night' },
  'kestrel dawn': { family: 'kestrel', defaultMode: 'day' },
  dawn: { family: 'kestrel', defaultMode: 'day' },
  'wizardry parchment': { family: 'wizardry', defaultMode: 'day' },
  parchment: { family: 'wizardry', defaultMode: 'day' },
  arcane: { family: 'wizardry', defaultMode: 'night' },
  grimoire: { family: 'wizardry', defaultMode: 'night' },
  'fantasy rpg': { family: 'wizardry', defaultMode: 'night' },
});

// Family-only words preserve the current theme's day/night mode when no mode is given.
const FAMILY_ONLY_PHRASES = Object.freeze({
  classic: 'classic',
  glass: 'glass',
  terminal: 'terminal',
  blueprint: 'blueprint',
  kestrel: 'kestrel',
  wizardry: 'wizardry',
  fantasy: 'wizardry',
  rpg: 'wizardry',
});

const DAY_TOKENS = new Set(['day', 'daytime', 'light', 'bright']);
const NIGHT_TOKENS = new Set(['night', 'nighttime', 'dark']);
const TOGGLE_TOKENS = new Set(['toggle', 'flip', 'invert', 'opposite']);
const FILLER_TOKENS = new Set([
  'the', 'my', 'our', 'a', 'an', 'to', 'into', 'in', 'on', 'for', 'me', 'please',
  'portos', 'port', 'os', 'interface', 'app', 'ui', 'color', 'colour',
  'theme', 'palette', 'scheme', 'variant', 'version', 'style', 'mode', 'and', 'or',
]);

const CHANNEL_WORDS = Object.freeze({
  1: 1, one: 1,
  2: 2, two: 2,
  3: 3, three: 3,
  4: 4, four: 4,
  5: 5, five: 5,
  6: 6, six: 6,
});

const normWords = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const stripPoliteFraming = (text) => String(text || '')
  .trim()
  .replace(/^(?:(?:hey|ok|okay|yo)\s*,?\s*)?(?:(?:please|can you|could you|would you|will you|go ahead and)\s+)+/i, '')
  .replace(/(?:\s+please)?[.!?\s]+$/i, '')
  .trim();

const normalizeCurrentTheme = (currentThemeId) => {
  if (typeof currentThemeId === 'string') {
    const direct = THEME_BY_ID.get(currentThemeId) || THEME_BY_ID.get(LEGACY_THEME_ALIASES[currentThemeId]);
    if (direct) return direct;
  }
  return THEME_BY_ID.get(DEFAULT_VOICE_THEME_ID);
};

const findThemeByFamilyAndMode = (family, mode) =>
  VOICE_THEME_CATALOG.find((entry) => entry.family === family && entry.mode === mode) || null;

const normalizeModeInput = (mode) => {
  const token = normWords(mode);
  if (!token) return null;
  if (DAY_TOKENS.has(token)) return 'day';
  if (NIGHT_TOKENS.has(token)) return 'night';
  if (TOGGLE_TOKENS.has(token) || token === 'switch') return 'toggle';
  return null;
};

const parseThemePhrase = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  // Direct canonical ID or legacy alias (e.g. "blueprint-ops-day", "pastel-dawn").
  const directId = THEME_BY_ID.get(trimmed) || THEME_BY_ID.get(LEGACY_THEME_ALIASES[trimmed]);
  if (directId) {
    return { family: directId.family, mode: directId.mode, explicitMode: true };
  }

  const tokens = normWords(trimmed).split(' ').filter(Boolean);
  if (!tokens.length) return null;

  let hasDay = false;
  let hasNight = false;
  let hasToggle = false;
  const remaining = [];

  for (const token of tokens) {
    if (DAY_TOKENS.has(token)) hasDay = true;
    else if (NIGHT_TOKENS.has(token)) hasNight = true;
    else if (TOGGLE_TOKENS.has(token)) hasToggle = true;
    else if (!FILLER_TOKENS.has(token)) remaining.push(token);
  }

  let parsedMode = null;
  if (hasToggle) {
    parsedMode = 'toggle';
  } else if (hasDay && hasNight) {
    return null;
  } else if (hasDay) {
    parsedMode = 'day';
  } else if (hasNight) {
    parsedMode = 'night';
  }

  if (!remaining.length) {
    return parsedMode ? { family: null, mode: parsedMode, explicitMode: true } : null;
  }

  const phrase = remaining.join(' ');
  if (phrase in FAMILY_ONLY_PHRASES) {
    return { family: FAMILY_ONLY_PHRASES[phrase], mode: parsedMode, explicitMode: Boolean(parsedMode) };
  }
  if (phrase in NAMED_THEME_PHRASES) {
    const named = NAMED_THEME_PHRASES[phrase];
    return {
      family: named.family,
      mode: parsedMode || named.defaultMode,
      explicitMode: true,
    };
  }
  return null;
};

/**
 * Resolve a theme switch request (free-text phrase, family, mode, or explicit themeId)
 * against the user's current theme.
 */
export function resolveThemeSelection({ theme, themeId, family, mode, toggle, currentThemeId } = {}) {
  const current = normalizeCurrentTheme(currentThemeId);
  const parsedFromText = parseThemePhrase(themeId || theme);

  if ((themeId || theme) && !parsedFromText) return null;

  const explicitFamily = typeof family === 'string' && family.trim()
    ? (FAMILY_ONLY_PHRASES[normWords(family)] || parseThemePhrase(family)?.family || null)
    : null;
  if (family && !explicitFamily) return null;

  const explicitMode = toggle ? 'toggle' : normalizeModeInput(mode);
  if (mode && !explicitMode) return null;

  const resolvedFamily = explicitFamily || parsedFromText?.family || null;
  const resolvedMode = explicitMode || parsedFromText?.mode || null;

  if (!resolvedFamily && !resolvedMode) return null;

  const targetFamily = resolvedFamily || current.family;
  const targetMode = resolvedMode === 'toggle'
    ? (current.mode === 'day' ? 'night' : 'day')
    : (resolvedMode || current.mode);

  const entry = findThemeByFamilyAndMode(targetFamily, targetMode);
  if (!entry) return null;

  // Build a portable spec so the server can forward relative intents (`mode: 'night'`
  // or `family: 'blueprint'`) and the client resolves them against its live theme state.
  let spec;
  if (resolvedMode === 'toggle' && !resolvedFamily) {
    spec = { toggle: true };
  } else if (resolvedFamily && resolvedMode && resolvedMode !== 'toggle') {
    spec = { themeId: entry.id, family: entry.family, mode: entry.mode };
  } else if (resolvedFamily) {
    spec = { family: resolvedFamily, ...(resolvedMode === 'toggle' && { toggle: true }) };
  } else {
    spec = { mode: resolvedMode };
  }

  return {
    id: entry.id,
    label: entry.label,
    family: entry.family,
    mode: entry.mode,
    changed: entry.id !== current.id,
    spec,
  };
}

// ─── Tier-1 utterance matchers ───────────────────────────────────────────────

const THEME_EXPLICIT_RE = /^(?:change|switch|set|turn|put|flip|make|use)\s+(?:the\s+|my\s+|portos\s+)?(?:(?:interface|app|ui|color|colour)\s+)?(?:theme|appearance|color\s+scheme|palette)\s+(?:to\s+|into\s+)?(.+)$/i;
const THEME_SUFFIX_RE = /^(?:change|switch|set|go|turn|put|flip|make|use)\s+(?:to\s+|into\s+)?(?:the\s+)?(.+?)\s+(?:theme|color\s+scheme|palette)$/i;
const MODE_SWITCH_RE = /^(?:change|switch|set|go|turn|put|flip|make|enable|activate)\s+(?:(?:the\s+)?(?:mode|theme|screen|ui|app|interface|portos)\s+)?(?:to\s+|into\s+|on\s+)?(?:the\s+)?(day|daytime|light|night|nighttime|dark)(?:\s+(?:mode|theme|variant))?$/i;
const BARE_MODE_RE = /^(day|daytime|light|night|nighttime|dark)\s+(?:mode|theme)$/i;
const TOGGLE_THEME_RE = /^(?:toggle|flip|switch|invert)\s+(?:the\s+)?(?:theme(?:\s+mode)?|day\s*(?:and|\/|or)?\s*night(?:\s+mode)?|(?:dark|light|night|day)(?:\s+mode)?)$/i;
const NAMED_THEME_LEAD_RE = /^(?:change|switch|set|use|go)\s+(?:to\s+|into\s+)?(?:the\s+)?((?:(?:day|daytime|light|night|nighttime|dark)\s+)?(?:classic(?:\s+(?:midnight|noon))?|lumen\s+glass|black\s+ice(?:\s+terminal)?|phosphor\s+paper|blueprint(?:\s+ops)?|drafting\s+paper|kestrel(?:\s+(?:neon|dawn))?|wizardry(?:\s+parchment)?|parchment|fantasy(?:\s+rpg)?)(?:\s+(?:day|daytime|light|night|nighttime|dark))?)$/i;

/**
 * Match a spoken/typed utterance that explicitly asks to change the PortOS theme or
 * day/night mode. Returns `{ spec }` or null.
 */
export function resolveThemeUtterance(text) {
  const cleaned = stripPoliteFraming(text);
  if (!cleaned) return null;

  if (TOGGLE_THEME_RE.test(cleaned)) {
    return { spec: { toggle: true } };
  }

  const target = cleaned.match(THEME_EXPLICIT_RE)?.[1]
    ?? cleaned.match(THEME_SUFFIX_RE)?.[1]
    ?? cleaned.match(MODE_SWITCH_RE)?.[1]
    ?? cleaned.match(BARE_MODE_RE)?.[1]
    ?? cleaned.match(NAMED_THEME_LEAD_RE)?.[1];

  if (!target) return null;
  const resolved = resolveThemeSelection({ theme: target });
  if (!resolved) return null;
  return { spec: resolved.spec };
}

/** Parse a 1-based transceiver channel number (1–6, "ch2", "channel three", etc.). */
export function parseChannelNumber(raw) {
  if (Number.isInteger(raw)) return raw >= 1 && raw <= 6 ? raw : null;
  const cleaned = normWords(raw).replace(/^(?:channel|ch)\s*/, '');
  return CHANNEL_WORDS[cleaned] ?? null;
}

const TRANSCEIVER_NOUN = '(?:voice\\s+)?(?:transceiver|handset|voice\\s+widget|voice\\s+overlay|voice\\s+panel|voice\\s+bar)(?:\\s+(?:overlay|panel|handset|bar|widget|window|mode))?';

const MINIMIZE_RE = new RegExp(
  `^(?:(?:minimize|minimise|collapse|shrink|compact|fold|tuck\\s+away|put\\s+away)\\s+(?:the\\s+|my\\s+)?(?:${TRANSCEIVER_NOUN}|voice)`
  + `|(?:switch|change|set|put|go)\\s+(?:(?:the\\s+)?${TRANSCEIVER_NOUN}\\s+)?(?:to|into|in)\\s+compact(?:\\s+(?:mode|bar|view))?`
  + `|compact\\s+(?:mode|transceiver|handset|voice(?:\\s+(?:bar|widget))?))$`,
  'i',
);

const SHOW_RE = new RegExp(
  `^(?:(?:show|open|expand|maximize|maximise|restore|bring\\s+(?:up|back)|unminimize|unminimise|uncollapse|unhide)\\s+(?:the\\s+|my\\s+)?(?:full\\s+)?${TRANSCEIVER_NOUN}`
  + `|(?:switch|change|set|put|go)\\s+(?:(?:the\\s+)?${TRANSCEIVER_NOUN}\\s+)?(?:to|into|in)\\s+full\\s+(?:transceiver|handset|voice|overlay)(?:\\s+(?:mode|view|overlay))?`
  + `|full\\s+(?:transceiver|handset)(?:\\s+(?:mode|overlay))?)$`,
  'i',
);

const HIDE_RE = new RegExp(
  `^(?:hide|close|dismiss)\\s+(?:the\\s+|my\\s+)?(?:${TRANSCEIVER_NOUN}|voice)$`,
  'i',
);

const MUTE_RE = /^(?:(?:mute|silence)(?:\s+(?:the\s+)?(?:transceiver|handset|voice|audio|yourself|speaker|output|sound))?)$/i;
const UNMUTE_RE = /^(?:unmute(?:\s+(?:the\s+)?(?:transceiver|handset|voice|audio|yourself|speaker|output|sound))?)$/i;

const CHANNEL_SWITCH_RE = /^(?:(?:switch|change|tune|go|move|flip|set)\s+(?:(?:the\s+)?(?:transceiver|handset|voice|radio)\s+)?(?:to\s+)?)?(?:channel|ch)\s+(1|2|3|4|5|6|one|two|three|four|five|six)$/i;

const COMMAND_PALETTE_RE = /^(?:open|show|launch|pull\s+up|bring\s+up)\s+(?:the\s+)?(?:command\s+palette|quick\s+search|search\s+palette)$/i;
const SIDEBAR_COLLAPSE_RE = /^(?:collapse|hide|minimize|minimise|close|shrink)\s+(?:the\s+)?(?:left\s+|navigation\s+|nav\s+)?sidebar$/i;
const SIDEBAR_EXPAND_RE = /^(?:expand|show|open|unhide|restore)\s+(?:the\s+)?(?:left\s+|navigation\s+|nav\s+)?sidebar$/i;
const SIDEBAR_TOGGLE_RE = /^toggle\s+(?:the\s+)?(?:left\s+|navigation\s+|nav\s+)?sidebar$/i;

/**
 * Match a spoken/typed utterance for transceiver overlay controls or bottom-nav shell actions.
 * Returns `{ action, channel? }` or null.
 */
export function resolveTransceiverUtterance(text) {
  const cleaned = stripPoliteFraming(text);
  if (!cleaned) return null;

  if (MINIMIZE_RE.test(cleaned)) return { action: 'minimize' };
  if (SHOW_RE.test(cleaned)) return { action: 'show' };
  if (HIDE_RE.test(cleaned)) return { action: 'hide' };
  if (UNMUTE_RE.test(cleaned)) return { action: 'unmute' };
  if (MUTE_RE.test(cleaned)) return { action: 'mute' };

  const channelMatch = cleaned.match(CHANNEL_SWITCH_RE);
  if (channelMatch) {
    const channel = parseChannelNumber(channelMatch[1]);
    if (channel) return { action: 'channel', channel };
  }

  if (COMMAND_PALETTE_RE.test(cleaned)) return { action: 'command_palette' };
  if (SIDEBAR_COLLAPSE_RE.test(cleaned)) return { action: 'sidebar_collapse' };
  if (SIDEBAR_EXPAND_RE.test(cleaned)) return { action: 'sidebar_expand' };
  if (SIDEBAR_TOGGLE_RE.test(cleaned)) return { action: 'sidebar_toggle' };

  return null;
}
