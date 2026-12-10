/**
 * Settings for the Persistent Mind's queued wake signals: data PortOS gathers
 * on its own and hands the mind on every wake. Pure.
 *
 * A wake signal is a queue of items waiting for the mind (for example newly
 * saved X posts). Each signal can be switched off or capped per install;
 * switching one off only stops it reaching the prompt, it never deletes the
 * queued items. Saving these settings never starts inference.
 */

import { z } from '../schema/index.js';

export const PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION = 1;

/** Every signal the wake can carry, in prompt order. */
export const PERSISTENT_MIND_WAKE_SIGNAL_IDS = Object.freeze(['x-saved']);

export const PERSISTENT_MIND_WAKE_SIGNAL_LIMITS = Object.freeze({
  minItems: 1,
  maxItems: 30,
  defaultItems: 10,
});

const signalSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  maxItems: z.number().int().min(PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.minItems).max(PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.maxItems).optional(),
}).strict();

export const persistentMindWakeSignalsSchema = z.object({
  schemaVersion: z.literal(PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION).optional(),
  includeProviderUsage: z.boolean().optional(),
  signals: z.object(Object.fromEntries(PERSISTENT_MIND_WAKE_SIGNAL_IDS.map((id) => [id, signalSettingsSchema.optional()]))).strict().optional(),
}).strict();

const defaultSignal = () => ({ enabled: true, maxItems: PERSISTENT_MIND_WAKE_SIGNAL_LIMITS.defaultItems });

export function createDefaultPersistentMindWakeSignals() {
  return {
    schemaVersion: PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION,
    includeProviderUsage: false,
    signals: Object.fromEntries(PERSISTENT_MIND_WAKE_SIGNAL_IDS.map((id) => [id, defaultSignal()])),
  };
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function normalizeSignal(raw) {
  const fallback = defaultSignal();
  const source = isRecord(raw) ? raw : {};
  const { minItems, maxItems } = PERSISTENT_MIND_WAKE_SIGNAL_LIMITS;
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : fallback.enabled,
    maxItems: Number.isInteger(source.maxItems) ? Math.min(maxItems, Math.max(minItems, source.maxItems)) : fallback.maxItems,
  };
}

export function normalizePersistentMindWakeSignals(raw) {
  const signals = isRecord(raw) && isRecord(raw.signals) ? raw.signals : {};
  return {
    schemaVersion: PERSISTENT_MIND_WAKE_SIGNALS_SCHEMA_VERSION,
    includeProviderUsage: raw?.includeProviderUsage === true,
    signals: Object.fromEntries(PERSISTENT_MIND_WAKE_SIGNAL_IDS.map((id) => [id, normalizeSignal(signals[id])])),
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
    signals, includeProviderUsage: update?.includeProviderUsage ?? prior.includeProviderUsage,
  });
}
