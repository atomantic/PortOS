/**
 * Versioned federated-media status schema/constants plus fail-closed consumer freshness checks (stale
 * and clock-skewed snapshots are never assignable).
 *
 * `FEDERATED_MEDIA_FEATURES` + `federatedMediaSupports(status, feature, capability)` answer "does the
 * peer BUILD speak this wire feature" from the status-root `features` list — the one place the "absent
 * reads as the wire-v1 baseline" rule lives; a published list wins outright, with the `inputAssets`
 * capability block retained as its only legacy overlap tell because it is genuinely per-model.
 * `federatedMediaDeclaresFeatures(status)` and `federatedMediaDeniesFeature(status, feature,
 * capability)` separate "positively denied" from "could not establish" for MESSAGE selection only —
 * both gate identically, and which missing signal indicts the peer’s build is recorded per feature
 * rather than at each call site.
 */

import { createHash } from 'node:crypto';
import { z } from './schema/index.js';
import { isPlainObject } from './objects.js';

export const FEDERATED_MEDIA_WIRE_VERSION = 1;
export const FEDERATED_MEDIA_STALE_AFTER_MS = 60_000;
export const FEDERATED_MEDIA_MAX_CLOCK_SKEW_MS = 30_000;
// The shared API/federation ceiling for one video render. Keep this above the
// largest shipped model contract (LTX-2.5 currently tops out at 1017 frames)
// so provider capability projection never erases a locally-valid request.
export const FEDERATED_MEDIA_MAX_VIDEO_FRAMES = 1024;

const FEDERATED_AUDIO_STYLES = [
  'ambient', 'cinematic', 'classical', 'electronic', 'folk', 'hip-hop',
  'jazz', 'metal', 'orchestral', 'pop', 'rock', 'synthwave',
];
const FEDERATED_AUDIO_MOODS = [
  'bright', 'calm', 'dark', 'dreamy', 'energetic', 'hopeful',
  'melancholic', 'mysterious', 'playful', 'tense', 'triumphant', 'warm',
];
const FEDERATED_AUDIO_INSTRUMENTS = [
  'acoustic-guitar', 'bass', 'brass', 'cello', 'drums', 'electric-guitar',
  'flute', 'piano', 'strings', 'synthesizer', 'violin', 'woodwinds',
];

// Free-form text can contain PII and therefore cannot cross the federation
// boundary. Consumers select only these fixed musical descriptors; the remote
// adapter renders the provider prompt locally from this validated profile.
export const federatedMediaAudioProfileSchema = z.object({
  style: z.enum(FEDERATED_AUDIO_STYLES),
  mood: z.enum(FEDERATED_AUDIO_MOODS),
  tempo: z.enum(['slow', 'moderate', 'fast']).default('moderate'),
  energy: z.enum(['low', 'medium', 'high']).default('medium'),
  instruments: z.array(z.enum(FEDERATED_AUDIO_INSTRUMENTS)).max(6).default([])
    .refine((items) => new Set(items).size === items.length, {
      message: 'instruments must not contain duplicates',
    }),
}).strict();

const words = (value) => value.replaceAll('-', ' ');
const styleByWords = new Map(FEDERATED_AUDIO_STYLES.map((value) => [words(value), value]));
const instrumentByWords = new Map(FEDERATED_AUDIO_INSTRUMENTS.map((value) => [words(value), value]));
const AUDIO_PROMPT_RE = /^Instrumental ([a-z ]+) music with a ([a-z]+) mood, (slow|moderate|fast) tempo, (low|medium|high) energy(?:, featuring ([a-z ]+(?: and [a-z ]+){0,5}))?\. No vocals or spoken words\.$/;

/**
 * Render a validated audio profile into a canonical prompt string.
 * Free-form text cannot cross the federation boundary (PII safety); consumers
 * send validated enum profiles, which this function formats into deterministic prompt prose.
 *
 * @param {object} profile - Audio profile conforming to federatedMediaAudioProfileSchema.
 * @returns {string|null} Canonical prompt string, or null if profile fails validation.
 */
export function renderFederatedMediaAudioPrompt(profile) {
  const parsed = federatedMediaAudioProfileSchema.safeParse(profile);
  if (!parsed.success) return null;
  const { style, mood, tempo, energy, instruments } = parsed.data;
  const instrumentation = instruments.length > 0
    ? `, featuring ${instruments.map(words).join(' and ')}`
    : '';
  return `Instrumental ${words(style)} music with a ${mood} mood, ${tempo} tempo, ${energy} energy${instrumentation}. No vocals or spoken words.`;
}

/**
 * The prompt a finished media job actually rendered from.
 *
 * A routed job's top-level `params.prompt` is deliberately blank — that is what
 * makes it unrenderable by a build rolled back past `remoteMedia` (#4683) — so
 * anything recording what was rendered (completion hooks, the public queue
 * projection) must read the marker instead. Audio renders it from the
 * fixed-vocabulary profile, since free-form personal text never reaches an audio
 * provider at all; image and video carry the submitted prompt itself.
 *
 * Returns `null` only when there is no prompt to report, so callers can tell
 * "nothing was recorded" apart from "rendered with an empty prompt".
 *
 * @param {object} job - A media job (or anything with `.params`).
 * @returns {string|null}
 */
export function effectiveJobPrompt(job) {
  const marker = job?.params?.remoteMedia;
  if (marker) {
    const audioPrompt = renderFederatedMediaAudioPrompt(marker.profile);
    if (audioPrompt) return audioPrompt;
    if (typeof marker.request?.prompt === 'string') return marker.request.prompt;
  }
  if (typeof job?.params?.reviewedReferenceRequest?.prompt === 'string') return job.params.reviewedReferenceRequest.prompt;
  return typeof job?.params?.prompt === 'string' ? job.params.prompt : null;
}

/**
 * Validate that a prompt string conforms to the canonical federated audio grammar.
 * Provider-side validation receives only the rendered text (not the local profile)
 * so older wire-v1 providers can accept newer consumers. Parses the canonical grammar
 * back into fixed tokens and requires an exact round trip.
 *
 * @param {any} value - Input string to test.
 * @returns {boolean} True if input is a valid federated audio prompt string.
 */
export function isFederatedMediaAudioPrompt(value) {
  if (typeof value !== 'string') return false;
  const match = AUDIO_PROMPT_RE.exec(value);
  if (!match) return false;
  const style = styleByWords.get(match[1]);
  const instruments = match[5]
    ? match[5].split(' and ').map((item) => instrumentByWords.get(item))
    : [];
  if (!style || instruments.some((item) => !item)) return false;
  return renderFederatedMediaAudioPrompt({
    style,
    mood: match[2],
    tempo: match[3],
    energy: match[4],
    instruments,
  }) === value;
}

// Wire v1 started audio-only; image and video share the same capability/job/
// result projection (duration and lyrics fields simply go null/false for
// kinds they don't apply to) rather than forking a second schema shape.
//
// Backward compatibility for kinds an ALREADY-DEPLOYED older consumer cannot
// parse is handled at the transport layer, not by narrowing this enum: an
// older consumer's own copy of this file still validates `kinds`/`capabilities`
// against a literal('audio') schema and can never be patched retroactively, so
// GET /status only reports non-audio kinds when the caller explicitly opts in
// via `?kinds=` (see normalizeRequestedMediaKinds below). A caller that never
// asks — every already-shipped consumer — gets back the exact audio-only shape
// it has always understood.
export const KNOWN_MEDIA_KINDS = Object.freeze(['audio', 'image', 'video']);
const mediaKindSchema = z.enum(KNOWN_MEDIA_KINDS);

/**
 * Parse a requested-kinds value (a comma-separated query string or an array)
 * down to the known, deduplicated subset, defaulting to `['audio']` when the
 * input is absent, empty, or names nothing this build understands. The
 * default is deliberate: an older consumer never sends this parameter, so it
 * always gets the original audio-only status projection.
 */
export function normalizeRequestedMediaKinds(raw) {
  const list = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : [];
  const kinds = [...new Set(list.map((value) => (typeof value === 'string' ? value.trim() : '')))]
    .filter((value) => KNOWN_MEDIA_KINDS.includes(value));
  return kinds.length ? kinds : ['audio'];
}

// ---------------------------------------------------------------------------
// Input conditioning assets (ADR
// docs/decisions/2026-08-22-federated-media-input-assets.md rule 1)
//
// A conditioning image is what the render is OF, so it crosses under the same
// gate as the prompt — but as bytes rather than JSON, through a dedicated
// authenticated endpoint that verifies the declared digest before storing.
// Model weights (rule 3) and multi-step chain state (rule 4) are NOT
// conditioning and never appear here.
// ---------------------------------------------------------------------------

// { mimeType -> extension }. One source, so the upload endpoint, the on-disk
// staging name, and the provider's path resolver cannot drift on what an
// acceptable conditioning image is.
export const FEDERATED_MEDIA_ASSET_EXTENSION = Object.freeze({
  'audio/wav': 'wav',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
});
export const FEDERATED_MEDIA_ASSET_MIME_TYPES = Object.freeze(Object.keys(FEDERATED_MEDIA_ASSET_EXTENSION));

// 32 MiB is generous for a conditioning image (a 4096² PNG lands well under it)
// and small enough that an accidental video upload is refused by size before
// it is refused by MIME.
export const FEDERATED_MEDIA_ASSET_MAX_BYTES = 32 * 1024 * 1024;
// How many assets one submission may reference. Bounded so a reference-image
// array cannot become a bulk upload channel.
export const FEDERATED_MEDIA_ASSET_MAX_COUNT = 8;
// Staged bytes live long enough to survive a provider restart and a queue
// backlog, and no longer. A reconcile past this simply re-uploads — the upload
// is content-addressed and idempotent, so that costs one transfer, not a
// duplicated render.
export const FEDERATED_MEDIA_ASSET_TTL_MS = 6 * 60 * 60 * 1000;

// Which conditioning slot an asset fills. Named for the submission field it
// lands in so a capability's `roles` list reads as the set of fields a consumer
// may send, with no second mapping to keep in sync.
export const FEDERATED_MEDIA_INPUT_ROLES = Object.freeze([
  'initImage', 'referenceImages', 'sourceImage', 'lastImage', 'sourceAudio',
]);

// Which of those roles hold a LIST rather than a single slot. One home, because
// both sides read it for opposite halves of the same fact: the consumer decides
// whether to append or assign when building the body, the provider decides
// whether to hand the runner an array or a scalar path. Disagreeing produces a
// shape mismatch that surfaces only as a wrong render.
export const FEDERATED_MEDIA_MULTI_INPUT_ROLES = Object.freeze(['referenceImages']);
export const isMultiInputRole = (role) => FEDERATED_MEDIA_MULTI_INPUT_ROLES.includes(role);

// `<callerHash>-<sha256>`. The caller half is derived from the AUTHENTICATED
// caller id and re-checked provider-side on every reference, so an asset id is
// unusable across callers even if it leaks.
export const federatedMediaAssetIdSchema = z.string().trim().regex(
  /^[a-f0-9]{16}-[a-f0-9]{64}$/,
  'assetId must be a <callerHash>-<sha256> pair',
);

/**
 * The caller half of an asset id.
 *
 * Lives in the WIRE module, not in the provider's store, because both sides need
 * it and they must agree exactly: the provider derives it from the authenticated
 * caller to scope what a peer may reference, and the consumer derives it from
 * its own instance id so it can name an asset it already uploaded — which is
 * what lets it check-then-skip instead of re-sending megabytes on every replay.
 *
 * @param {string} instanceId - the consumer's PortOS instance id
 */
export const federatedMediaAssetOwner = (instanceId) =>
  createHash('sha256').update(String(instanceId)).digest('hex').slice(0, 16);

/**
 * The full, fully-derivable asset id for a caller's copy of some bytes. Content
 * addressing is only useful if BOTH sides can compute the address; otherwise the
 * consumer has to upload just to learn the name of what it uploaded.
 *
 * @param {string} instanceId
 * @param {string} sha256 - hex digest of the asset bytes
 */
export const federatedMediaAssetId = (instanceId, sha256) =>
  `${federatedMediaAssetOwner(instanceId)}-${sha256}`;

// What a submission carries in place of the bytes. Deliberately just the id:
// the id embeds the digest the provider verified at upload, so a second copy on
// the wire would be a second source of truth for the same fact.
export const federatedSourceAudioSchema = z.object({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  clipSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sampleRate: z.literal(48000),
  channels: z.literal(2),
  startSample: z.number().int().min(0).max(48000 * 36000),
  endSample: z.number().int().positive().max(48000 * 36000),
  sampleCount: z.number().int().positive().max(48000 * 60),
}).strict().refine((v) => v.endSample - v.startSample === v.sampleCount, {
  message: 'Audio window must match its exact sample count',
});

export const federatedMediaInputAssetRefSchema = z.object({
  assetId: federatedMediaAssetIdSchema,
}).strict();

// The provider's answer to "may I send conditioning, and of what shape?".
// Optional and nullable, and **absent must read as unsupported** — a provider
// predating this ADR omits the block entirely, and treating that as permission
// would submit assets it refuses. Limits only: no filename, no digest, no
// prompt (ADR 2026-08-20 rule 3 still governs the status payload).
export const federatedMediaInputAssetsSchema = z.object({
  maxBytes: z.number().int().positive().max(1_073_741_824),
  maxCount: z.number().int().positive().max(64),
  mimeTypes: z.array(z.enum(FEDERATED_MEDIA_ASSET_MIME_TYPES)).min(1).max(10),
  roles: z.array(z.enum(FEDERATED_MEDIA_INPUT_ROLES)).min(1).max(FEDERATED_MEDIA_INPUT_ROLES.length),
  // True for a model that cannot render text-only at all (an edit-only image
  // model, a video model with no `text` mode). Such a model is federatable ONLY
  // with conditioning, which is why it was unadvertised before this ADR.
  required: z.boolean(),
}).nullable().optional();

// What the upload endpoint answers with, validated by the consumer before it
// records the id on a job marker.
export const federatedMediaAssetSchema = z.object({
  wireVersion: z.literal(FEDERATED_MEDIA_WIRE_VERSION),
  assetId: federatedMediaAssetIdSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().positive().max(FEDERATED_MEDIA_ASSET_MAX_BYTES),
  mimeType: z.enum(FEDERATED_MEDIA_ASSET_MIME_TYPES),
  expiresAt: z.string().datetime(),
});

// { mimeType -> file extension } for the result Content-Disposition header
// and any provider-side filename validation. One source so a new result kind
// can't drift the two.
export const FEDERATED_MEDIA_RESULT_EXTENSION = Object.freeze({
  'audio/wav': 'wav',
  'image/png': 'png',
  'video/mp4': 'mp4',
});

const FEDERATED_MEDIA_RESULT_MIME = Object.freeze({
  audio: 'audio/wav',
  image: 'image/png',
  video: 'video/mp4',
});

export const federatedMediaCapabilitySchema = z.object({
  kind: mediaKindSchema,
  engine: z.string().trim().min(1).max(80),
  engineName: z.string().trim().min(1).max(256),
  modelId: z.string().trim().min(1).max(256),
  modelName: z.string().trim().min(1).max(256),
  ready: z.boolean(),
  unavailableReason: z.string().max(120).nullable(),
  runtimeReady: z.boolean(),
  platformSupported: z.boolean(),
  cudaRequired: z.boolean(),
  cudaState: z.enum(['available', 'absent', 'unknown']),
  minDurationSec: z.number().finite().positive().nullable(),
  maxDurationSec: z.number().finite().positive().nullable(),
  defaultDurationSec: z.number().finite().positive().nullable(),
  // Does the MODEL sing? A property of the engine, and true on providers that
  // predate lyrical federation entirely — which is why it cannot double as the
  // consumer's permission to send words.
  lyrics: z.boolean(),
  autoDuration: z.boolean(),
  frameStride: z.number().int().min(1).max(64).nullable().optional(),
  maxNumFrames: z.number().int().min(1).max(FEDERATED_MEDIA_MAX_VIDEO_FRAMES).nullable().optional(),
  frameOptions: z.array(z.number().int().min(1).max(FEDERATED_MEDIA_MAX_VIDEO_FRAMES)).max(100).nullable().optional(),
  fpsOptions: z.array(z.number().int().min(1).max(60)).max(20).nullable().optional(),
  resolutionOptions: z.array(z.object({
    w: z.number().int().min(64).max(2048),
    h: z.number().int().min(64).max(2048),
    label: z.string().trim().max(120).optional(),
  })).max(100).nullable().optional(),
  inputAssets: federatedMediaInputAssetsSchema,
  supportedModes: z.array(z.enum(['text', 'image', 'fflf', 'a2v'])).max(4).optional(),
  // Supplied audio drives motion; it does not establish verified lip-sync.
  sourceAudio: z.object({ requiresImage: z.boolean() }).strict().optional(),
  hardwareEligible: z.boolean().optional(),
  memory: z.object({
    requiredGb: z.number().nonnegative().nullable(),
    totalGb: z.number().positive(),
    freeGb: z.number().nonnegative(),
  }).optional(),
});

// Per-kind occupancy of the provider's own generation lanes. Counts only —
// never a job id, an owner, or anything derived from a prompt (ADR
// docs/decisions/2026-08-20-federated-visual-prompts.md rule 3).
const federatedMediaKindOccupancySchema = z.object({
  running: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
});

const federatedMediaQueueStatusSchema = z.object({
  totalActive: z.number().int().nonnegative(),
  providerActive: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  maxQueuedJobs: z.number().int().positive(),
  accepting: z.boolean(),
  maintenanceHeld: z.boolean().optional(),
  // Both added after wire v1 shipped, so both are optional: an older provider
  // omits them, and absent must read as UNKNOWN rather than zero. See "Drain
  // rate and per-kind occupancy" in docs/FEDERATED_MEDIA_PROVIDERS.md for what
  // they mean and why queue depth alone could not answer it.
  //
  // Bounded well above any lane width this build configures, so a provider with
  // more or wider lanes than ours still validates.
  concurrency: z.number().int().positive().max(64).nullable().optional(),
  // Only the kinds actually holding a lane: with the block present, an absent
  // kind is idle. `partialRecord`, not `record` — a Zod 4 record over an enum
  // key is exhaustive, so the day a fourth kind joins KNOWN_MEDIA_KINDS every
  // older provider's payload would fail validation on a newer consumer.
  byKind: z.partialRecord(mediaKindSchema, federatedMediaKindOccupancySchema).optional(),
});

// What THIS BUILD speaks on the wire, beyond the wire-v1 baseline (#4826).
//
// A build-version probe, not a model capability: "does the sender carry lyrics
// on the wire" is a property of the payload's sender, which is why it sits at
// the status root rather than being stamped onto every capability. Emitted
// verbatim by the provider — a feature is listed because the code that handles
// it shipped, not because some allowlisted model happens to use it. Per-model
// facts stay per-capability (`lyrics`, `inputAssets.roles`), and a consumer
// must satisfy BOTH before it sends the field.
//
// Additive and optional in both directions, so no SCHEMA_VERSIONS bump: a
// newer feature reaches an older consumer as an unmatched string, and an
// absent list reads as the wire-v1 baseline (see federatedMediaSupports).
export const FEDERATED_MEDIA_FEATURES = Object.freeze(['lyrics', 'inputAssets', 'sourceAudio']);

// A feature name is a short identifier token. Underscores and hyphens are in
// the alphabet even though this build's own vocabulary is camelCase: the point
// is to bound the shape so the field cannot smuggle free-form text (and
// therefore PII) across the boundary, not to force a naming style on a peer
// that may be several versions ahead of us.
const FEDERATED_MEDIA_FEATURE_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// FILTERS rather than validates, and deliberately NOT a z.enum over
// FEDERATED_MEDIA_FEATURES. Either a strict enum or a strict element schema
// would reject the WHOLE status payload over one string the consumer merely
// does not recognize, so the day a provider ships a feature named outside our
// expectations every older consumer would go from "ignores one feature" to
// "cannot read this peer at all" — the same trap `byKind` avoids with
// partialRecord, and the exact failure this list was introduced to prevent.
//
// Dropping an out-of-shape member is also what keeps the PII bound meaningful:
// prose never reaches storage, instead of a prose-carrying payload being
// rejected wholesale after we have already read it.
const federatedMediaFeaturesSchema = z.array(z.unknown()).max(256)
  .transform((features) => features.filter((feature) => typeof feature === 'string'
    && FEDERATED_MEDIA_FEATURE_RE.test(feature)))
  // `z.array(z.unknown())`, not `z.array(z.string())`: a strict element type
  // fails before the transform runs, so ONE non-string member would collapse the
  // whole list to absent — a peer reading as supporting nothing rather than
  // losing one entry, which is the same cliff a strict schema creates at the
  // payload level. Filtering keeps every well-formed feature its neighbours
  // published.
  //
  // A `features` value that is not even a bounded array degrades to ABSENT — the
  // undecidable wire-v1 baseline — rather than invalidating the status. Not
  // `[]`: an empty list is a peer positively denying every feature, a stronger
  // claim than a malformed field has earned.
  .catch(() => undefined);

// The ONE place the "absent reads as false" reasoning lives (#4826). Every
// consumer gate — server route, consumer service, client panel — asks through
// here rather than restating it.
//
// A provider built before a feature shipped omits it and then rejects the field
// outright at submission, so treating an absent signal as consent would turn
// every such render into a hard 400 the user cannot act on. Fail closed and the
// consumer degrades to something it can explain instead.
//
// `capability` is the overlap path for `inputAssets`: a provider on the
// previous build advertises that genuinely per-model fact in the capability
// block. A published list WINS over it outright rather than being OR'd with it
// — a peer that told us its whole vocabulary and left this feature out has
// positively denied it. The input-assets block cannot prove that the peer's
// build is old because a healthy peer may simply have a text-only model
// configured.
//
// Both gate identically; only a message that blames the BUILD may distinguish
// them. See federatedMediaDeniesFeature.
// `Object.create(null)`, not a bare literal: the lookup is keyed by a feature
// name off the wire, and on a normal object `'constructor'` / `'toString'`
// resolve to inherited values — truthy enough to defeat `?.` and then blow up
// on `.tell`. A null prototype makes an unknown name simply absent, which is
// also what keeps this end and the client mirror answering alike.
const FEDERATED_MEDIA_LEGACY_FEATURE_TELL = Object.freeze(Object.assign(Object.create(null), {
  // A build that predates conditioning omits the block entirely; one that
  // speaks it advertises the block (possibly with no roles for this model).
  // `isPlainObject`, not a bare `typeof === 'object'`: the client mirror uses
  // its own array-excluding record guard, and a malformed `inputAssets: []`
  // reading true here and false there is exactly the provider/consumer
  // disagreement this helper exists to prevent.
  inputAssets: { tell: (capability) => isPlainObject(capability?.inputAssets) },
}));

/**
 * Does the build that sent this status speak `feature`?
 *
 * @param {object|null} status - a validated provider status payload
 * @param {string} feature - a FEDERATED_MEDIA_FEATURES member
 * @param {object|null} [capability] - the capability being acted on, for the
 *   input-assets overlap fallback against a provider that has not migrated yet
 * @returns {boolean} false whenever the answer cannot be established
 */
export function federatedMediaSupports(status, feature, capability = null) {
  if (federatedMediaDeclaresFeatures(status)) return status.features.includes(feature);
  return FEDERATED_MEDIA_LEGACY_FEATURE_TELL[feature]?.tell(capability) === true;
}

/**
 * Did this provider publish its feature vocabulary at all?
 *
 * @param {object|null} status - a validated provider status payload
 * @returns {boolean}
 */
export function federatedMediaDeclaresFeatures(status) {
  return Array.isArray(status?.features);
}

/**
 * Is this a denial we can attribute to the peer's BUILD, rather than merely an
 * answer we could not establish?
 *
 * `federatedMediaSupports` flattens two different "no"s, because both must gate
 * the same way: a peer that published a list and left the feature out has
 * POSITIVELY denied it, while a peer that published no list may simply predate
 * the list. A present status with no list proves that a peer predates the
 * status-root feature vocabulary for `lyrics`; an absent status does not.
 *
 * @param {object|null} status - a validated provider status payload
 * @param {string} feature - a FEDERATED_MEDIA_FEATURES member
 * @param {object|null} [capability] - the capability being acted on, for the
 *   input-assets overlap fallback
 * @returns {boolean} true only when the peer's build is provably the reason
 */
export function federatedMediaDeniesFeature(status, feature, capability = null) {
  if (federatedMediaSupports(status, feature, capability)) return false;
  return federatedMediaDeclaresFeatures(status)
    || (feature === 'lyrics' && isPlainObject(status));
}

// Strip unknown fields from peer responses before persisting or exposing them
// locally. Mixed-version compatibility lives in the versioned route and the
// known-field schema; an older consumer must not relay an unreviewed future
// status field (especially creative metadata) into its own client payload.
const gpuReservationStatusSchema = z.object({
  reserved: z.literal(true),
  source: z.enum(['manual', 'schedule']),
  until: z.string().datetime(),
  nextEligibleAt: z.string().datetime(),
});

export const federatedMediaProviderStatusSchema = z.object({
  wireVersion: z.literal(FEDERATED_MEDIA_WIRE_VERSION),
  generatedAt: z.string().datetime(),
  staleAfterMs: z.number().int().positive().max(300_000),
  status: z.enum(['ready', 'busy', 'unavailable']),
  // Optional and additive; **absent reads as the wire-v1 baseline** (no lyrics,
  // no conditioning). Bounded well above this build's own vocabulary so a
  // provider that speaks more than we do still validates.
  features: federatedMediaFeaturesSchema.optional(),
  kinds: z.array(mediaKindSchema).max(KNOWN_MEDIA_KINDS.length),
  queue: federatedMediaQueueStatusSchema,
  gpuReservation: gpuReservationStatusSchema.optional(),
  capabilities: z.array(federatedMediaCapabilitySchema).max(300),
}).superRefine((value, ctx) => {
  if (value.gpuReservation && value.queue.accepting) {
    ctx.addIssue({ code: 'custom', path: ['queue', 'accepting'], message: 'A reserved GPU cannot accept work' });
  }
  const kinds = new Set(value.kinds);
  if (kinds.size !== value.kinds.length) {
    ctx.addIssue({ code: 'custom', path: ['kinds'], message: 'kinds must not contain duplicates' });
  }
  value.capabilities.forEach((capability, index) => {
    if (!kinds.has(capability.kind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['capabilities', index, 'kind'],
        message: 'capability kind must be listed in kinds',
      });
    }
  });
});

const federatedMediaResultSchema = z.object({
  available: z.literal(true),
  mimeType: z.enum(Object.keys(FEDERATED_MEDIA_RESULT_EXTENSION)),
  sizeBytes: z.number().int().positive().max(4_294_967_296),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  downloadUrl: z.string().trim().min(1).max(500),
  engine: z.string().trim().min(1).max(80).nullable(),
  modelId: z.string().trim().min(1).max(256).nullable(),
  durationSec: z.number().finite().positive().max(3600).nullable(),
});

// Consumer-side job reconciliation validates every provider response against
// this projection before acting on status, progress, or result metadata. The
// result URL is still advisory: consumers derive the fixed v1 result endpoint
// from the validated job id rather than following provider-supplied URLs.
export const federatedMediaProviderJobSchema = z.object({
  wireVersion: z.literal(FEDERATED_MEDIA_WIRE_VERSION),
  id: z.string().uuid(),
  kind: mediaKindSchema,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'canceled']),
  queuedAt: z.string().datetime(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  position: z.number().int().positive().nullable(),
  progress: z.number().finite().min(0).max(1).nullable(),
  etaMs: z.number().finite().nonnegative().nullable(),
  failure: z.object({
    code: z.string().trim().min(1).max(120),
    message: z.string().trim().min(1).max(500),
  }).optional(),
  result: federatedMediaResultSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.result && value.result.mimeType !== FEDERATED_MEDIA_RESULT_MIME[value.kind]) {
    ctx.addIssue({
      code: 'custom',
      path: ['result', 'mimeType'],
      message: 'result mimeType must match the job kind',
    });
  }
});

/**
 * Check a validated provider snapshot against the consumer's clock.
 * A timestamp too far in the future is unknown rather than fresh: accepting it
 * would extend capacity indefinitely on a peer with a broken clock.
 */
export function inspectFederatedMediaStatusFreshness(status, now = Date.now()) {
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  const generatedAtMs = Date.parse(status?.generatedAt);
  const staleAfterMs = status?.staleAfterMs;
  if (!Number.isFinite(nowMs) || !Number.isFinite(generatedAtMs)
    || !Number.isInteger(staleAfterMs) || staleAfterMs <= 0) {
    return { fresh: false, reason: 'invalid-timestamp', freshUntil: null };
  }
  if (generatedAtMs - nowMs > FEDERATED_MEDIA_MAX_CLOCK_SKEW_MS) {
    return { fresh: false, reason: 'clock-skew', freshUntil: null };
  }
  const freshUntilMs = generatedAtMs + staleAfterMs;
  return {
    fresh: nowMs <= freshUntilMs,
    reason: nowMs <= freshUntilMs ? null : 'stale',
    freshUntil: new Date(freshUntilMs).toISOString(),
  };
}
