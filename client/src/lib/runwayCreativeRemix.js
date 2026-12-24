/**
 * Hands a Runway Creative result back to Runway Creative for a variation: the remix URL, its parser and the form values a stored record carries.
 */
import { normalizeImage } from '../components/media/normalize.js';

// Runway Creative saves clips with `modelId: runway-creative:<model>` and stamps
// the same id on its images (beside `model`), so one prefix marks both kinds.
const MODEL_PREFIX = 'runway-creative:';
export const RUNWAY_CREATIVE_PATH = '/media/video?backend=runway';
const REMIX_KINDS = new Set(['video', 'image']);

/** The Runway Creative model id a media item was made with, or null for any other item. */
export function runwayCreativeModelOf(item) {
  const id = item?.modelId ?? item?.raw?.modelId;
  return typeof id === 'string' && id.startsWith(MODEL_PREFIX) && id.length > MODEL_PREFIX.length ? id.slice(MODEL_PREFIX.length) : null;
}

/** `/media/video?backend=runway&remix=<kind>:<ref>` for a Runway Creative video (by history id) or image (by filename); null otherwise. */
export function runwayCreativeRemixPath(item) {
  if (!runwayCreativeModelOf(item) || !REMIX_KINDS.has(item.kind)) return null;
  const ref = item.kind === 'video' ? item.id : item.filename;
  return ref ? `${RUNWAY_CREATIVE_PATH}&remix=${item.kind}:${encodeURIComponent(ref)}` : null;
}

/** Parses a `remix` param into `{ kind, ref }`, or null when it is absent or malformed. */
export function parseRunwayCreativeRemix(value) {
  const split = typeof value === 'string' ? value.indexOf(':') : -1;
  if (split < 1) return null;
  const kind = value.slice(0, split);
  const ref = value.slice(split + 1);
  return REMIX_KINDS.has(kind) && ref ? { kind, ref } : null;
}

const frameOf = (filename) => (typeof filename === 'string' && filename
  ? { filename, thumbnailUrl: normalizeImage({ filename }).thumbnailUrl }
  : null);

/**
 * The Runway Creative form values a stored record carries. Every field is
 * returned (empty when the record lacks it) so a remix replaces, never merges
 * with, whatever the form held. The page re-validates each value against the
 * selected model's catalog entry, so a stale ratio or duration is never sent.
 * `model` is the record's model only while the catalog still offers it for the
 * record's kind; otherwise it is '' and `modelGone` is set.
 */
export function runwayCreativeRemixForm(kind, record, models) {
  const recorded = runwayCreativeModelOf(record) ?? (typeof record?.model === 'string' ? record.model : '');
  const offered = (models?.[kind] ?? []).some(({ id }) => id === recorded);
  const prompt = [record?.prompt, record?.sentPrompt].find(text => typeof text === 'string' && text && text !== '(no prompt)') ?? '';
  const aspectRatio = typeof record?.aspectRatio === 'string' ? record.aspectRatio : '';
  const stills = kind === 'image' && Array.isArray(record?.referenceImageFilenames)
    ? record.referenceImageFilenames.map(frameOf).filter(Boolean) : [];
  return {
    kind,
    model: offered ? recorded : '',
    modelGone: !offered,
    prompt,
    ratio: kind === 'image' ? aspectRatio : '',
    videoRatio: kind === 'video' ? aspectRatio : '',
    resolution: kind === 'video' && typeof record?.resolution === 'string' ? record.resolution : '',
    duration: kind === 'video' && Number.isFinite(record?.duration) ? String(record.duration) : '',
    audio: kind === 'video' && record?.generatedAudio === true,
    startFrame: kind === 'video' ? frameOf(record?.sourceImageFile) : null,
    endFrame: kind === 'video' ? frameOf(record?.lastImageFile) : null,
    stills,
  };
}
