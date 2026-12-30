import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';
// Direct file-upload + voice-memo attachment for catalog ingredients.
//
// The existing `catalogIngestSources.ingestFromVoice` runs audio through the
// scrap → LLM-extraction → review flow (it MINTS new ingredients). This module
// is the other seam: take a file the user dropped/picked, or a memo they just
// recorded, and attach it DIRECTLY to an ingredient that already exists.
//
// Bytes land in a peer-federating library dir (images/audio/videos/models) so the
// `media_key` reference federates through catalogSync while the file itself
// federates through peerMediaLibrarySync — the same two-layer path gallery
// attachments already use. Nothing here calls hashImageForManifest; the library
// replica hashes the file when it federates.
//
// Storage: `asset-file-db-indexed` — `catalog_ingredient_media` rows federate via
// catalogSync, bytes via the private media-library channel. GLB models
// (`data/models/*.glb`, `kind: model`) go only to receivers that opt in with
// `models=1`; uploads hold the backup asset-publication lease.

import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureDir, PATHS, atomicWrite, resolveImageInputPath } from '../../lib/fileUtils.js';
import { extractPngGenerationMetadata, normalizeGenerationMetadata } from '../../lib/pngMetadata.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { withoutStoredLocation } from '../../lib/ffmpeg.js';
import { getIngredient, attachMedia } from './catalogDB.js';
import { readImageSidecar, saveUploadedGalleryImage } from '../imageGen/local.js';
import { transcribe } from '../voice/stt.js';

// media_key caption cap mirrors catalogMediaAttachSchema.caption (2 000 chars).
const MAX_CAPTION = 2_000;

// MIME → file extension for the non-image library dirs (images always normalize
// to .png in saveUploadedGalleryImage). Unknown-but-recognized-category MIMEs
// fall back to a sane container extension.
const AUDIO_EXT = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
};
const VIDEO_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv',
};

const hasMetadata = (value) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;

const mediaAttachOptions = ({ role = null, caption = null, metadata = {} } = {}) => {
  const options = { role, caption };
  const normalized = normalizeGenerationMetadata(metadata);
  if (hasMetadata(normalized)) options.metadata = normalized;
  return options;
};

/**
 * Classify a browser-reported MIME into the media library it belongs in. Pure —
 * unit-tested. Strips any `;codecs=…` parameter first. Returns
 * `{ category, kind, ext }` or `null` for a MIME we don't federate (documents
 * have no library dir yet, so attaching one would break references on peers).
 */
export function classifyUploadMime(mimeType, filename = null) {
  const mime = (mimeType || '').toLowerCase().split(';')[0].trim();
  if (mime === 'model/gltf-binary' || ((!mime || mime === 'application/octet-stream') && /\.glb$/i.test(filename || ''))) return { category: 'model', kind: 'model', ext: 'glb' };
  if (mime.startsWith('image/')) return { category: 'image', kind: 'reference', ext: 'png' };
  if (mime.startsWith('audio/')) return { category: 'audio', kind: 'audio', ext: AUDIO_EXT[mime] || 'webm' };
  if (mime.startsWith('video/')) return { category: 'video', kind: 'video', ext: VIDEO_EXT[mime] || 'mp4' };
  return null;
}

/**
 * Read the generation provenance for an existing gallery image. Sidecars are
 * authoritative for normalized/generated assets; the PNG fallback covers a
 * gallery key that arrived before its sidecar or was created by an older build.
 * Metadata is best-effort: a corrupt sidecar must not make an otherwise valid
 * image impossible to attach.
 */
export async function readImageGenerationMetadata(
  mediaKey,
  {
    readSidecarFn = readImageSidecar,
    readFileFn = readFile,
    resolveImagePathFn = resolveImageInputPath,
  } = {},
) {
  const sidecar = await Promise.resolve(readSidecarFn(mediaKey)).catch(() => null);
  const fromSidecar = normalizeGenerationMetadata(sidecar?.metadata);
  if (hasMetadata(fromSidecar)) return fromSidecar;

  const imagePath = resolveImagePathFn(mediaKey);
  if (!imagePath) return {};
  const bytes = await Promise.resolve(readFileFn(imagePath)).catch(() => null);
  return bytes ? extractPngGenerationMetadata(bytes) : {};
}

// Write raw bytes into a federating library dir under a collision-free
// `upload-<uuid8>.<ext>` key. Returns the bare filename (the media_key).
async function persistLibraryFile(buffer, dir, ext) {
  const filename = `upload-${randomUUID().slice(0, 8)}.${ext}`;
  await ensureDir(dir);
  await atomicWrite(join(dir, filename), buffer);
  return filename;
}

// An uploaded clip or song can name where it was recorded. Strip in a private
// (0700) directory so those bytes never reach a federating library dir.
async function withoutLocationBytes(buffer, kind, ext) {
  const staging = await mkdtemp(join(tmpdir(), 'portos-catalog-upload-'));
  try {
    const source = join(staging, `source.${ext}`);
    await atomicWrite(source, buffer);
    const stored = await withoutStoredLocation(source, join(staging, `clean.${ext}`), { kind });
    return { bytes: stored.path === source ? buffer : await readFile(stored.path), checked: stored.checked };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// The media row first names bytes written just before it, so it commits under
// the backup lease (#9982): a cut copies files before it dumps rows, and a row
// that waits out the cut can only name a file the copy already took.
const attachUnderLease = (attachMediaFn, ...args) => withBackupAssetPublication(() => attachMediaFn(...args));

async function requireIngredient(getIngredientFn, ingredientId) {
  const ingredient = await getIngredientFn(ingredientId);
  if (!ingredient) throw new ServerError('Ingredient not found', { status: 404 });
  return ingredient;
}

/**
 * Persist an uploaded file into the media library and attach it to an
 * ingredient. Images route through `saveUploadedGalleryImage` (magic-byte
 * sniffed, re-encoded to PNG, EXIF-baked); audio/video lose any filming location; models require a binary glTF 2 header.
 * Returns the attached media row, with `importWarnings` when location data could not be checked. `deps` lets tests run without DB/disk.
 */
export async function uploadIngredientMediaFile(
  { ingredientId, dataBase64, mimeType, filename = null, role = null, caption = null, library = null } = {},
  {
    getIngredientFn = getIngredient,
    assertWritableFn = assertCatalogIdentityWritable,
    attachMediaFn = attachMedia,
    saveImageFn = saveUploadedGalleryImage,
    persistFileFn = persistLibraryFile,
  } = {},
) {
  await assertWritableFn(ingredientId);
  await requireIngredient(getIngredientFn, ingredientId);
  const classified = classifyUploadMime(mimeType, filename);
  if (!classified) {
    throw new ServerError(`Unsupported file type "${mimeType}" — attach an image, audio, video, or GLB model file.`, {
      status: 422, code: 'UNSUPPORTED_MEDIA',
    });
  }
  const meta = { role, caption };

  if (classified.category === 'image') {
    // saveUploadedGalleryImage validates size + format and 400s on a non-image.
    const sourceMetadata = extractPngGenerationMetadata(Buffer.from(dataBase64, 'base64'));
    const saved = await saveImageFn(dataBase64);
    const metadata = hasMetadata(saved?.metadata) ? saved.metadata : sourceMetadata;
    const mediaKey = saved.filename;
    console.log(`📎 Catalog media upload: image ${mediaKey} → ingredient ${ingredientId}`);
    return attachUnderLease(attachMediaFn, ingredientId, mediaKey, classified.kind, mediaAttachOptions({ ...meta, metadata }));
  }

  const buffer = Buffer.from(dataBase64, 'base64');
  if (buffer.length === 0) throw new ServerError('Empty file upload', { status: 400, code: 'VALIDATION_ERROR' });
  if (classified.category === 'model' && (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'glTF' || buffer.readUInt32LE(4) !== 2 || buffer.readUInt32LE(8) !== buffer.length)) {
    throw new ServerError('The file is not a valid binary glTF 2 model', { status: 422, code: 'UNSUPPORTED_MEDIA' });
  }
  const dir = { audio: PATHS.audio, video: PATHS.videos, model: PATHS.models }[classified.category];
  const { bytes, checked } = classified.category === 'model'
    ? { bytes: buffer, checked: true }
    : await withoutLocationBytes(buffer, classified.category, classified.ext);
  const mediaKey = await persistFileFn(bytes, dir, classified.ext);
  console.log(`📎 Catalog media upload: ${classified.kind} ${mediaKey} → ingredient ${ingredientId} (${(bytes.length / 1024).toFixed(0)}KB${checked ? '' : ', location data unchecked'})`);
  // `library` is server-set (a built model's builtFrom); the upload route never passes it.
  const options = library ? { ...mediaAttachOptions(meta), library } : mediaAttachOptions(meta);
  const media = await attachUnderLease(attachMediaFn, ingredientId, mediaKey, classified.kind, options);
  // A media row has no warning column, so the upload response carries it.
  return checked ? media : { ...media, importWarnings: ['Location data could not be checked or removed (ffmpeg/ffprobe unavailable or unreadable media).'] };
}

/**
 * Attach a recorded voice memo: transcribe the WAV via Whisper, persist the
 * audio into data/audio, and attach a `kind:'audio'` media row with the
 * transcript in `caption`. Persist happens AFTER transcription so a failed
 * transcript doesn't orphan a file (mirrors ingestFromVoice). An empty
 * transcript still attaches the audio (the recording is the primary artifact;
 * the client already guards against a silent mic). Returns `{ media, transcript }`.
 */
export async function recordIngredientVoiceMemo(
  { ingredientId, audioBase64, mimeType = 'audio/wav', role = 'voice-memo' } = {},
  {
    getIngredientFn = getIngredient,
    assertWritableFn = assertCatalogIdentityWritable,
    attachMediaFn = attachMedia,
    transcribeFn = transcribe,
    persistFileFn = persistLibraryFile,
  } = {},
) {
  await assertWritableFn(ingredientId);
  await requireIngredient(getIngredientFn, ingredientId);
  const buffer = Buffer.from(audioBase64, 'base64');
  if (buffer.length === 0) throw new ServerError('Voice memo audio was empty', { status: 400, code: 'VALIDATION_ERROR' });

  const { text } = await transcribeFn(buffer, { mimeType });
  const transcript = (text || '').trim().slice(0, MAX_CAPTION);

  const ext = AUDIO_EXT[(mimeType || '').toLowerCase().split(';')[0].trim()] || 'wav';
  const mediaKey = await persistFileFn(buffer, PATHS.audio, ext);
  console.log(`🎙️ Catalog voice memo: ${mediaKey} → ingredient ${ingredientId} (${transcript.length} chars)`);
  const media = await attachUnderLease(attachMediaFn, ingredientId, mediaKey, 'audio', mediaAttachOptions({ role, caption: transcript || null }));
  return { media, transcript };
}
