/**
 * Durable provider profile for the persistent CoS mind.
 *
 * Versioned, default-off persistent-mind provider profile (`enabled`, provider/model/effort, text
 * interface, maximum quiet interval), its strict API schema, duration resolver, and safe
 * partial-update merge that clears model/effort on a provider switch.
 *
 * This is deliberately separate from persistentMind.js: that module owns
 * runtime wake state, while this one owns the user's stable, default-off
 * provider choice. A profile never implies that a mind is running.
 */

import { z } from '../schema/index.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { isAuthoringOneShotProvider, isToolFreeOneShotProvider } from '../provider/providerVendors.js';
import { isMoaProvider } from '../provider/providerTypes.js';
import { trimTo } from '../textUtils.js';

export const PERSISTENT_MIND_PROFILE_SETUP_ERRORS = Object.freeze({
  provider: 'Select an AI provider for the Persistent Mind profile.',
  model: 'Select a model for the Persistent Mind provider.',
});

export const PERSISTENT_MIND_PROFILE_SCHEMA_VERSION = 1;

export const PERSISTENT_MIND_THINKING_INTERFACE = 'text';

export const PERSISTENT_MIND_PROFILE_LIMITS = Object.freeze({
  PROVIDER_ID_MAX: 100,
  MODEL_MAX: 200,
  WAKE_INTERVAL_MINUTES_MIN: 0,
  WAKE_INTERVAL_MINUTES_MAX: 10_080,
});

export const DEFAULT_PERSISTENT_MIND_WAKE_INTERVAL_MINUTES = 30;

export const persistentMindProfileSchema = z.object({
  schemaVersion: z.literal(PERSISTENT_MIND_PROFILE_SCHEMA_VERSION).optional(),
  enabled: z.boolean().optional(),
  allowSandboxedProviderTools: z.boolean().optional(),
  providerId: z.string().max(PERSISTENT_MIND_PROFILE_LIMITS.PROVIDER_ID_MAX).optional(),
  model: z.string().max(PERSISTENT_MIND_PROFILE_LIMITS.MODEL_MAX).optional(),
  // Empty is the UI's explicit "provider default" sentinel. It is stored as
  // empty rather than null because config is a mergeable settings object.
  effort: z.union([z.literal(''), z.enum(EFFORT_LEVELS)]).optional(),
  thinkingInterface: z.literal(PERSISTENT_MIND_THINKING_INTERFACE).optional(),
  // Zero makes the next self-wake eligible as soon as a turn finishes.
  wakeIntervalMinutes: z.number()
    .int()
    .min(PERSISTENT_MIND_PROFILE_LIMITS.WAKE_INTERVAL_MINUTES_MIN)
    .max(PERSISTENT_MIND_PROFILE_LIMITS.WAKE_INTERVAL_MINUTES_MAX)
    .optional(),
}).strict();

export function createDefaultPersistentMindProfile() {
  return {
    schemaVersion: PERSISTENT_MIND_PROFILE_SCHEMA_VERSION,
    enabled: false,
    allowSandboxedProviderTools: false,
    providerId: '',
    model: '',
    effort: '',
    thinkingInterface: PERSISTENT_MIND_THINKING_INTERFACE,
    wakeIntervalMinutes: DEFAULT_PERSISTENT_MIND_WAKE_INTERVAL_MINUTES,
  };
}

const wakeIntervalMinutes = (value) => (
  Number.isInteger(value)
    && value >= PERSISTENT_MIND_PROFILE_LIMITS.WAKE_INTERVAL_MINUTES_MIN
    && value <= PERSISTENT_MIND_PROFILE_LIMITS.WAKE_INTERVAL_MINUTES_MAX
    ? value
    : DEFAULT_PERSISTENT_MIND_WAKE_INTERVAL_MINUTES
);

/** Normalize legacy or hand-edited config without turning an invalid effort into a pin. */
export function normalizePersistentMindProfile(raw) {
  const defaults = createDefaultPersistentMindProfile();
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const effort = trimTo(source.effort, 20);
  return {
    ...defaults,
    enabled: source.enabled === true,
    allowSandboxedProviderTools: source.allowSandboxedProviderTools === true,
    providerId: trimTo(source.providerId, PERSISTENT_MIND_PROFILE_LIMITS.PROVIDER_ID_MAX),
    model: trimTo(source.model, PERSISTENT_MIND_PROFILE_LIMITS.MODEL_MAX),
    effort: EFFORT_LEVELS.includes(effort) ? effort : '',
    thinkingInterface: source.thinkingInterface === PERSISTENT_MIND_THINKING_INTERFACE
      ? source.thinkingInterface
      : PERSISTENT_MIND_THINKING_INTERFACE,
    wakeIntervalMinutes: wakeIntervalMinutes(source.wakeIntervalMinutes),
  };
}

/** An existing route choice should not be replaced by the setup guide, even if paused or incomplete. */
export function hasPersistentMindRoute(profile) {
  const { providerId, model } = normalizePersistentMindProfile(profile);
  return Boolean(providerId || model);
}

/** Resolve the user's maximum quiet period to scheduler milliseconds. */
export function persistentMindWakeIntervalMs(raw) {
  return normalizePersistentMindProfile(raw).wakeIntervalMinutes * 60_000;
}

/**
 * Merge a partial update without carrying a model/effort chosen for another
 * provider. Changing providers always clears dependent selections unless the
 * caller supplies replacements in the same request.
 */
export function mergePersistentMindProfile(previous, update) {
  const prior = normalizePersistentMindProfile(previous);
  const patch = update && typeof update === 'object' && !Array.isArray(update) ? update : {};
  const providerChanged = patch.providerId !== undefined && patch.providerId !== prior.providerId;
  return normalizePersistentMindProfile({
    ...prior,
    ...patch,
    ...(providerChanged && patch.model === undefined ? { model: '' } : {}),
    ...(providerChanged && patch.effort === undefined ? { effort: '' } : {}),
  });
}

/**
 * Headless text reaches only a tool-free or explicitly allowed read-only harness.
 * An interactive TUI is the owner's deliberate choice of a supervised harness: it
 * runs with its own tools and permission settings in a terminal the conversation
 * shows live, so the operator can watch and steer it.
 */
export function persistentMindToolFreeRefusal(provider, allowSandboxedProviderTools = false) {
  // Mixture of Agents presets validate their API members on every run.
  if (!provider || provider.type === 'tui' || isToolFreeOneShotProvider(provider) || isMoaProvider(provider)) return null;
  const label = provider.id || provider.command || 'unknown';
  if (isAuthoringOneShotProvider(provider)) {
    if (allowSandboxedProviderTools === true) return null;
    return `Persistent Mind cannot use provider "${label}": it cannot run without host shell and file tools. Enable Allow read-only provider tools in the AI profile to use its sandbox.`;
  }
  return `Persistent Mind cannot use provider "${label}": it cannot run without host shell and file tools and has no supported read-only CLI sandbox. Choose a compatible headless CLI or API provider.`;
}
