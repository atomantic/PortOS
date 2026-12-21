/** Operator choices for text-only research drafts. A new provider is never
 * eligible merely because it appears in Media Gen's catalog. */
import { z } from '../schema/index.js';
import { QUEUEABLE_IMAGE_MODES, VIDEO_GEN_MODES, mediaBackendDefinition } from '../generationModes.js';

export const MIND_MEDIA_KINDS = ['image', 'video'];
export const MIND_MEDIA_BACKENDS = [...new Set([...QUEUEABLE_IMAGE_MODES, ...VIDEO_GEN_MODES])];
const modesByKind = { image: QUEUEABLE_IMAGE_MODES, video: VIDEO_GEN_MODES };
const rule = z.enum(['off', 'suggest', 'review', 'allow', 'quota']);
const rules = z.object(Object.fromEntries(MIND_MEDIA_BACKENDS.map(id => [id, rule.optional()]))).strict();
export const mindMediaPolicySchema = z.object({
  standalone: z.boolean().optional(),
  quietWakeImage: z.boolean().optional(),
  image: rules.optional(),
  video: rules.optional(),
}).strict();

export function mindMediaBackend(kind, backend) {
  return Object.hasOwn(modesByKind, kind) && modesByKind[kind].includes(backend) ? mediaBackendDefinition(backend) : null;
}

export const canDispatchMindMedia = (kind, definition) => definition?.mindDirectDraftKinds?.includes(kind) === true;

export function mindMediaRule(policy, kind, backend) {
  return policy[kind]?.[backend] ?? mindMediaBackend(kind, backend)?.mindDefaultRule ?? 'suggest';
}

export function describeMindMediaBackends() {
  return MIND_MEDIA_KINDS.flatMap(kind => modesByKind[kind].map(backend => {
    const def = mindMediaBackend(kind, backend);
    return {
      kind, backend, label: def.label,
      available: canDispatchMindMedia(kind, def),
      defaultRule: def.mindDefaultRule ?? 'suggest',
      metered: def.metered === true,
    };
  }));
}

export function normalizeMindMediaPolicy(raw) {
  const parsed = mindMediaPolicySchema.safeParse(raw ?? {});
  // Missing preserves the old per-account local-only dispatch path. Malformed
  // stored policy fails closed for every route, including review proposals.
  if (!parsed.success) {
    const off = kind => Object.fromEntries(modesByKind[kind].map(id => [id, 'off']));
    return { standalone: false, image: off('image'), video: off('video') };
  }
  const value = parsed.data;
  return { standalone: value.standalone === true,
    ...(value.quietWakeImage === true && { quietWakeImage: true }),
    image: { local: 'allow', ...value.image },
    video: { local: 'allow', ...value.video } };
}

export function mergeMindMediaPolicy(prior, patch) {
  const current = normalizeMindMediaPolicy(prior);
  return normalizeMindMediaPolicy({
    standalone: patch?.standalone ?? current.standalone,
    quietWakeImage: patch?.quietWakeImage ?? current.quietWakeImage,
    image: { ...current.image, ...patch?.image },
    video: { ...current.video, ...patch?.video },
  });
}
