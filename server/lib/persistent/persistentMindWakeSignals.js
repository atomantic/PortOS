/**
 * Settings for the Persistent Mind's wake signals: data PortOS gathers on its
 * own and hands the mind on a wake. Pure.
 *
 * `x-saved` is a queue of items waiting for the mind (newly saved X posts).
 * `creative-play` is an offer for a wake with nothing waiting, and is off until
 * the user turns it on. Each signal can be switched off or capped per install;
 * switching one off only stops it reaching the prompt, it never deletes the
 * queued items. Saving these settings never starts inference.
 */

import { z } from '../schema/index.js';
import { mindMediaPolicySchema, mergeMindMediaPolicy, normalizeMindMediaPolicy } from './mindMediaPolicy.js';

export const PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION = 1;

export const PERSISTENT_MIND_WAKE_SIGNAL_LIMITS = Object.freeze({
  minItems: 1,
  maxItems: 30,
  defaultItems: 10,
});

// Each signal has a switch and one number: how many items a wake shows, or how often a day it may happen.
const SIGNALS = Object.freeze({
  'x-saved': {
    enabled: true, number: 'maxItems', min: PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.minItems,
    max: PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.maxItems, fallback: PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.defaultItems,
  },
  'creative-play': { enabled: false, number: 'timesPerDay', min: 1, max: 6, fallback: 2 },
});

/** Every signal the wake can carry, in prompt order. */
export const PERSISTENT_MIND_WAKE_SIGNAL_IDS = Object.freeze(Object.keys(SIGNALS));

const signalSettingsSchema = ({ number, min, max }) => z.object({
  enabled: z.boolean().optional(),
  [number]: z.number().int().min(min).max(max).optional(),
}).strict();

const percent = z.number().int().min(1).max(100);
const grokVideoRuleSchema = z.object({
  normalAbove: percent.max(99).optional(),
  nearResetAtLeast: percent.optional(),
  withinHours: z.number().int().min(0).max(168).optional(),
}).strict();
const DEFAULT_GROK_VIDEO_RULE = Object.freeze({ normalAbove: 50, nearResetAtLeast: 5, withinHours: 24 });

export const persistentMindWakeSignalsSchema = z.object({
  schemaVersion: z.literal(PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION).optional(),
  includeProviderUsage: z.boolean().optional(),
  mediaPolicy: mindMediaPolicySchema.optional(),
  grokVideoRule: grokVideoRuleSchema.optional(),
  signals: z.object(Object.fromEntries(Object.entries(SIGNALS).map(([id, signal]) => [id, signalSettingsSchema(signal).optional()]))).strict().optional(),
}).strict();

export function createDefaultPersistentMindWakeSignals() {
  return {
    schemaVersion: PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION,
    includeProviderUsage: false,
    mediaPolicy: normalizeMindMediaPolicy(),
    grokVideoRule: { ...DEFAULT_GROK_VIDEO_RULE },
    signals: normalizeSignals({}),
  };
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function normalizeSignals(raw) {
  return Object.fromEntries(Object.entries(SIGNALS).map(([id, { enabled, number, min, max, fallback }]) => {
    const source = isRecord(raw[id]) ? raw[id] : {};
    return [id, {
      enabled: typeof source.enabled === 'boolean' ? source.enabled : enabled,
      [number]: Number.isInteger(source[number]) ? Math.min(max, Math.max(min, source[number])) : fallback,
    }];
  }));
}

export function normalizePersistentMindWakeSignals(raw) {
  const rule = grokVideoRuleSchema.safeParse(raw?.grokVideoRule || {});
  return {
    schemaVersion: PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION,
    grokVideoRule: { ...DEFAULT_GROK_VIDEO_RULE, ...(rule.success ? rule.data : {}) },
    includeProviderUsage: raw?.includeProviderUsage === true,
    mediaPolicy: normalizeMindMediaPolicy(raw?.mediaPolicy),
    signals: normalizeSignals(isRecord(raw?.signals) ? raw.signals : {}),
  };
}

/** A PATCH names one signal (or one field of one): merge it over the rest. */
export function mergePersistentMindWakeSignals(previous, update) {
  const prior = normalizePersistentMindWakeSignals(previous);
  const patch = isRecord(update) && isRecord(update.signals) ? update.signals : {};
  const signals = { ...prior.signals };
  for (const id of PERSISTENT_MIND_WAKE_SIGNAL_IDS) {
    if (isRecord(patch[id])) signals[id] = { ...prior.signals[id], ...patch[id] };
  }
  return normalizePersistentMindWakeSignals({
    signals, mediaPolicy: mergeMindMediaPolicy(prior.mediaPolicy, update?.mediaPolicy), grokVideoRule: { ...prior.grokVideoRule, ...update?.grokVideoRule }, includeProviderUsage: update?.includeProviderUsage ?? prior.includeProviderUsage,
  });
}
