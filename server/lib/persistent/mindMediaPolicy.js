/** Operator choices for text-only research drafts. A new provider is never
 * eligible merely because it appears in Media Gen's catalog. */
import { z } from '../schema/index.js';
import { QUEUEABLE_IMAGE_MODES, VIDEO_GEN_MODES, GENERATION_MODE_LABELS, MEDIA_BACKEND_BILLING } from '../generationModes.js';

export const MIND_MEDIA_KINDS = ['image', 'video'];
export const MIND_MEDIA_BACKENDS = [...new Set([...QUEUEABLE_IMAGE_MODES, ...VIDEO_GEN_MODES])];
const modesByKind = { image: QUEUEABLE_IMAGE_MODES, video: VIDEO_GEN_MODES };
const rule = z.enum(['off', 'allow', 'quota']);
const rules = z.object(Object.fromEntries(MIND_MEDIA_BACKENDS.map(id => [id, rule.optional()]))).strict();
export const mindMediaPolicySchema = z.object({
  standalone: z.boolean().optional(),
  image: rules.optional(),
  video: rules.optional(),
}).strict();

// Only direct/qualified routes are enabled. In particular, Grok's ordinary
// Media Gen availability is not evidence that unattended execution is safe.
export const mindMediaAdapter = (kind, backend) => {
  if (!modesByKind[kind]?.includes(backend)) return null;
  if (backend === 'local' || backend === 'fal') return { quota: false };
  return null;
};

export function describeMindMediaBackends() {
  return MIND_MEDIA_KINDS.flatMap(kind => modesByKind[kind].map(backend => ({
    kind, backend, label: GENERATION_MODE_LABELS[backend],
    available: Boolean(mindMediaAdapter(kind, backend)),
    quota: mindMediaAdapter(kind, backend)?.quota === true,
    metered: MEDIA_BACKEND_BILLING.find(entry => entry.id === backend)?.metered === true,
  })));
}

export function normalizeMindMediaPolicy(raw) {
  const parsed = mindMediaPolicySchema.safeParse(raw ?? {});
  const value = parsed.success ? parsed.data : null;
  // Missing preserves the old per-account local-only path. Malformed stored
  // policy fails closed, including Local.
  return { standalone: value?.standalone === true,
    image: { local: value ? 'allow' : 'off', ...value?.image },
    video: { local: value ? 'allow' : 'off', ...value?.video } };
}

export function mergeMindMediaPolicy(prior, patch) {
  const current = normalizeMindMediaPolicy(prior);
  return normalizeMindMediaPolicy({
    standalone: patch?.standalone ?? current.standalone,
    image: { ...current.image, ...patch?.image },
    video: { ...current.video, ...patch?.video },
  });
}
