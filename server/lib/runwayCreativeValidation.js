/** Operator inputs for the separately billed Runway Creative MCP lane. */
import { z } from './schema/index.js';

export const RUNWAY_SEED_AUDIO_MODELS = ['seed-audio-1.0', 'seed-audio-1.5'];
export const RUNWAY_VIDEO_REFERENCE_MAX_BYTES = 128 * 1024 * 1024;
export const RUNWAY_VIDEO_AUDIO_SECONDS = { min: 4, max: 360 };
// Runway's image reference inputs accept PNG, JPEG and WebP stills up to 16 MiB.
export const RUNWAY_IMAGE_REFERENCE_MAX_BYTES = 16 * 1024 * 1024;
export const RUNWAY_IMAGE_REFERENCE_MAX_COUNT = 16;
export const RUNWAY_IMAGE_REFERENCE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const id = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);
const kind = z.enum(['image', 'video', 'audio']);
export const runwayCreativeModelIdSchema = z.string().max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const runwayCreativeRatioSchema = z.string().regex(/^[1-9]\d{0,4}:[1-9]\d{0,4}$/);
const text = max => z.string().trim().min(1).max(max).refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid prompt text');
const prompt = text(1000);
const audioPrompt = text(8000);
const origin = z.string().max(253).url();
// A bare gallery filename (`/data/images/<name>`), never a path or URL.
const galleryImage = z.string().max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i);
const referenceImages = z.array(galleryImage).min(1).max(RUNWAY_IMAGE_REFERENCE_MAX_COUNT)
  .refine(names => new Set(names).size === names.length, 'Choose each reference image once');
const stillSettings = { ratio: runwayCreativeRatioSchema.optional(), referenceImages: referenceImages.optional() };
// Video settings are all optional: a request with none keeps the fixed five-second 16:9 text take.
const videoSettings = {
  ratio: runwayCreativeRatioSchema.optional(),
  duration: z.number().int().min(1).max(30).optional(),
  resolution: z.string().regex(/^[1-9]\d{2,3}p$/).optional(),
  audio: z.boolean().optional(),
  startFrame: galleryImage.optional(),
  endFrame: galleryImage.optional(),
};
const framesInOrder = value => !value.endFrame || (!!value.startFrame && value.endFrame !== value.startFrame);
const FRAME_ORDER_MESSAGE = 'Choose a start frame before an end frame, and use two different stills';
export const runwayCreativeStartSchema = z.object({ origin }).strict();
export const runwayCreativeCallbackSchema = z.object({ origin, state: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().min(1).max(4096) }).strict();
export const runwayCreativeGenerateSchema = z.union([
  z.object({ kind: z.literal('image'), model: runwayCreativeModelIdSchema, prompt, ...stillSettings }).strict(),
  z.object({ kind: z.literal('video'), model: runwayCreativeModelIdSchema, prompt, ...videoSettings }).strict().refine(framesInOrder, FRAME_ORDER_MESSAGE),
  z.object({ kind: z.literal('audio'), model: z.enum(RUNWAY_SEED_AUDIO_MODELS), prompt: audioPrompt, referenceTaskId: id.optional() }).strict(),
]);
/** The same body as a generate request (plus an uploaded-reference flag for audio), checked against the live Creative catalog without starting a generation. */
export const runwayCreativePreviewSchema = z.union([
  z.object({ kind: z.literal('image'), model: runwayCreativeModelIdSchema, prompt, ...stillSettings }).strict(),
  z.object({ kind: z.literal('video'), model: runwayCreativeModelIdSchema, prompt, ...videoSettings }).strict().refine(framesInOrder, FRAME_ORDER_MESSAGE),
  z.object({
    kind: z.literal('audio'), model: z.enum(RUNWAY_SEED_AUDIO_MODELS), prompt: audioPrompt,
    referenceTaskId: id.optional(), uploadedReference: z.boolean().optional(),
  }).strict().refine(value => !(value.referenceTaskId && value.uploadedReference), 'Choose either a video upload or a Runway video task ID'),
]);
const previewBase = { credits: z.number().min(0).nullable(), creditsReason: z.string().optional(), model: runwayCreativeModelIdSchema, prompt: z.string() };
export const runwayCreativePreviewResponseSchema = z.union([
  z.object({
    ...previewBase,
    kind: z.literal('image'),
    settings: z.object({ count: z.number().int().min(1), ratio: runwayCreativeRatioSchema.optional() }).strict(),
    referenceImages: z.array(galleryImage),
  }).strict(),
  z.object({
    ...previewBase,
    kind: z.literal('video'),
    settings: z.object({
      duration: z.number().int().min(1).max(30),
      ratio: runwayCreativeRatioSchema,
      resolution: z.string().regex(/^[1-9]\d{2,3}p$/).optional(),
      audio: z.boolean(),
    }).strict(),
    frames: z.array(z.object({ role: z.enum(['start', 'end']), filename: galleryImage }).strict()),
  }).strict(),
  z.object({
    ...previewBase,
    kind: z.literal('audio'),
    settings: z.object({
      mode: z.enum(['voice', 'soundtrack']),
      referenceTaskId: id.optional(),
      uploadedReference: z.literal(true).optional(),
      note: z.string().optional(),
    }).strict(),
  }).strict(),
]);
export const runwayCreativeUploadGenerateSchema = z.object({
  kind: z.literal('audio'), model: z.literal('seed-audio-1.5'), prompt: audioPrompt,
}).strict();
const task = { kind, id };
export const runwayCreativeTaskSchema = z.object(task).strict();
export const runwayCreativeImportSchema = z.union([
  z.object({ kind: z.literal('image'), id, prompt: prompt.optional(), model: runwayCreativeModelIdSchema.optional(), ...stillSettings }).strict(),
  z.object({ kind: z.literal('video'), id, prompt: prompt.optional(), model: runwayCreativeModelIdSchema.optional(), ...videoSettings }).strict().refine(framesInOrder, FRAME_ORDER_MESSAGE),
  z.object({
    kind: z.literal('audio'), id, model: z.enum(RUNWAY_SEED_AUDIO_MODELS), prompt: audioPrompt.optional(),
    referenceTaskId: id.optional(), uploadedReference: z.boolean().optional(), outputIndex: z.number().int().min(0).max(31).default(0),
  }).strict(),
]);
/** Generic names Runway sees for staged files; never the operator's gallery filename or path. */
export const RUNWAY_CREATIVE_UPLOAD_FILENAMES = Object.freeze({
  'video/mp4': 'portos-reference.mp4', 'image/png': 'portos-reference.png',
  'image/jpeg': 'portos-reference.jpg', 'image/webp': 'portos-reference.webp',
});
