/**
 * Music Video audio layers: extra audio files placed on the editor timeline over the song and mixed into the preview and renders.
 *
 * Music Video audio layers: extra audio files (a spoken line, a sound effect,
 * a riser) placed on the editor timeline over the song and mixed into the
 * preview and every render that mixes the song's sound bed.
 *
 * A layer is `{ id, filename, label, startSec, durationSec, volume, muted,
 * inSec?, outSec? }`. `filename` names an uploaded file under data/music/ (the
 * same place a vocal stem or an uploaded master lands, so it federates
 * through the project's `music` asset manifest). `durationSec` is the whole
 * file's length. `startSec` is song time. A layer plays its file from `inSec`
 * (default 0) to `outSec` (default: the file's end), starting at `startSec`,
 * and never past the song's end: the shared bed chain
 * (videoTimeline/audioBedMix.js) keeps the master's length. A trim only cuts
 * what is heard; the whole file stays, so a trimmed edge can be dragged back out.
 *
 * `originalFilename` / `originalDurationSec` are set while the layer plays an
 * isolated-voice stem (audioLayerEdits/): `filename` is then the stem and the
 * pair names the file it was separated from, so "Use original" can switch back.
 * Several layers may share one file (split, duplicate): the file is a reference
 * counted resource (layerFileReferences), never one layer's private copy.
 *
 * Only the upload route and the split/duplicate edits create a layer. A PATCH may move, re-level, mute,
 * rename, reorder or drop the layers the project already has, by id; it
 * cannot name a new file, so a client cannot point the render at an arbitrary
 * library file through a forged filename.
 *
 * Peer sync: `audioLayers` is an additive field on the whole-record LWW
 * project body. An older peer stores it verbatim and renders without it.
 */

import { randomUUID } from 'crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { isSafeMusicFilename } from '../pipeline/musicLibrary.js';
import {
  MUSIC_VIDEO_AUDIO_LAYER_LIMIT as AUDIO_LAYER_LIMIT,
  MUSIC_VIDEO_AUDIO_LAYER_MAX_START_SEC as AUDIO_LAYER_MAX_START_SEC,
  MUSIC_VIDEO_AUDIO_LAYER_MAX_VOLUME as AUDIO_LAYER_MAX_VOLUME,
} from '../../lib/musicVideo/musicVideoLimits.js';
import { AUDIO_LAYER_MIN_SPAN_SEC, audioLayerSpanSec, audioLayerTrim } from '../../lib/musicVideo/musicVideoAudioLayerTrim.js';
import { round3 } from '../../lib/primitives/roundNumber.js';

export { AUDIO_LAYER_LIMIT };
const LABEL_MAX = 120;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

const clampStart = (v) => (finite(v) ? round3(Math.min(AUDIO_LAYER_MAX_START_SEC, Math.max(0, v))) : 0);
const clampVolume = (v) => (finite(v) ? Math.round(Math.min(AUDIO_LAYER_MAX_VOLUME, Math.max(0, v)) * 100) / 100 : 1);
const cleanLabel = (v, fallback) => (isNonBlankStr(v) ? v.trim().slice(0, LABEL_MAX) : fallback);
/** One stored layer, or null when it names no usable file. */
export function normalizeAudioLayer(raw) {
  if (!raw || typeof raw !== 'object' || !isNonBlankStr(raw.id) || !isSafeMusicFilename(raw.filename)) return null;
  const durationSec = finite(raw.durationSec) && raw.durationSec > 0 ? round3(raw.durationSec) : null;
  const { inSec, outSec } = audioLayerTrim(raw, durationSec);
  return {
    id: raw.id.trim().slice(0, 64),
    filename: raw.filename,
    label: cleanLabel(raw.label, 'Audio'),
    startSec: clampStart(raw.startSec),
    durationSec,
    volume: clampVolume(raw.volume),
    muted: raw.muted === true,
    ...(isSafeMusicFilename(raw.originalFilename) && finite(raw.originalDurationSec) && raw.originalDurationSec > 0
      ? { originalFilename: raw.originalFilename, originalDurationSec: round3(raw.originalDurationSec) } : {}),
    // Stored only when set, so an untrimmed layer keeps its earlier shape.
    ...(inSec > 0 ? { inSec } : {}),
    ...(outSec != null ? { outSec } : {}),
  };
}

/** The project's layers as stored: invalid entries and repeated ids dropped, at most AUDIO_LAYER_LIMIT. */
export function normalizeAudioLayers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const layer = normalizeAudioLayer(raw);
    if (!layer || seen.has(layer.id)) continue;
    seen.add(layer.id);
    out.push(layer);
    if (out.length >= AUDIO_LAYER_LIMIT) break;
  }
  return out;
}

export const projectAudioLayers = (project) => normalizeAudioLayers(project?.audioLayers);

/**
 * A PATCH's `audioLayers` applied to the stored ones. Each entry names a
 * stored layer by id and may change its startSec, volume, muted, label or
 * trim (`inSec`, `outSec`; null clears one back to the file's edge); a
 * stored layer the patch leaves out is removed, and the patch's order is kept.
 * An id the project does not have is ignored (it cannot add a file).
 */
export function applyAudioLayersPatch(stored, patch) {
  const byId = new Map(normalizeAudioLayers(stored).map((layer) => [layer.id, layer]));
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(patch) ? patch : []) {
    const current = entry && byId.get(entry.id);
    if (!current || seen.has(current.id)) continue;
    seen.add(current.id);
    out.push(normalizeAudioLayer({
      ...current,
      ...('startSec' in entry ? { startSec: entry.startSec } : {}),
      ...('volume' in entry ? { volume: entry.volume } : {}),
      ...('muted' in entry ? { muted: entry.muted } : {}),
      ...('label' in entry ? { label: entry.label } : {}),
      ...('inSec' in entry ? { inSec: entry.inSec } : {}),
      ...('outSec' in entry ? { outSec: entry.outSec } : {}),
    }));
  }
  return out;
}

/** A label from an uploaded file's name: its base name without the extension. */
export function audioLayerLabel(originalName) {
  const base = String(originalName || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  return cleanLabel(base, 'Audio');
}

/** A new layer for an uploaded file, appended after the stored ones. */
export function appendAudioLayer(stored, { filename, originalName, durationSec, startSec }) {
  const layers = normalizeAudioLayers(stored);
  const layer = normalizeAudioLayer({ id: randomUUID(), filename, label: audioLayerLabel(originalName), startSec, durationSec, volume: 1, muted: false });
  return { layers: [...layers, layer], layer };
}

const layerError = (message, status, code) => new ServerError(message, { status, code });

// The layer `layerId` names and the room for one more, or the refusal the edit answers with.
function layerForEdit(stored, layerId, { adds = false } = {}) {
  const layers = normalizeAudioLayers(stored);
  const index = layers.findIndex((layer) => layer.id === layerId);
  if (index < 0) throw layerError('Audio layer not found', 404, 'NOT_FOUND');
  if (adds && layers.length >= AUDIO_LAYER_LIMIT) throw layerError(`A video holds at most ${AUDIO_LAYER_LIMIT} audio layers. Remove one first.`, 422, 'AUDIO_LAYER_LIMIT');
  return { layers, index, layer: layers[index] };
}

const insertAfter = (layers, index, layer) => [...layers.slice(0, index + 1), layer, ...layers.slice(index + 1)];

/**
 * Split a layer in two at song time `atSec`. Both halves keep the same file
 * and carry complementary trims (the first ends where the second begins), so
 * they play back to back exactly as the whole did; nothing is copied. The cut
 * must leave at least AUDIO_LAYER_MIN_SPAN_SEC on each side.
 */
export function splitAudioLayer(stored, layerId, atSec) {
  const { layers, index, layer } = layerForEdit(stored, layerId, { adds: true });
  const span = audioLayerSpanSec(layer);
  const cut = finite(atSec) ? round3(atSec - layer.startSec) : NaN;
  if (span == null || !(cut >= AUDIO_LAYER_MIN_SPAN_SEC && cut <= span - AUDIO_LAYER_MIN_SPAN_SEC)) {
    throw layerError(`Split inside the layer, at least ${AUDIO_LAYER_MIN_SPAN_SEC}s from either edge.`, 422, 'AUDIO_LAYER_SPLIT_RANGE');
  }
  const { inSec } = audioLayerTrim(layer);
  const fileCut = round3(inSec + cut);
  const first = normalizeAudioLayer({ ...layer, outSec: fileCut });
  const second = normalizeAudioLayer({ ...layer, id: randomUUID(), startSec: round3(layer.startSec + cut), inSec: fileCut });
  return { layers: insertAfter(layers.map((item, i) => (i === index ? first : item)), index, second), layer: first, added: second };
}

/** A second layer on the same file and trim, starting at song time `atSec` (for a line that repeats). */
export function duplicateAudioLayer(stored, layerId, atSec) {
  const { layers, index, layer } = layerForEdit(stored, layerId, { adds: true });
  const copy = normalizeAudioLayer({ ...layer, id: randomUUID(), startSec: finite(atSec) ? atSec : layer.startSec });
  return { layers: insertAfter(layers, index, copy), layer: copy, added: copy };
}

/**
 * Point a layer at its isolated-voice stem, remembering the file it played.
 * `stemSec` is the stem's length. Refused when the layer already plays a stem.
 */
export function isolateAudioLayerFile(stored, layerId, { stemFilename, stemSec }) {
  const { layers, index, layer } = layerForEdit(stored, layerId);
  if (layer.originalFilename) throw layerError('This layer already plays the isolated voice. Use the original first to isolate again.', 409, 'AUDIO_LAYER_ALREADY_ISOLATED');
  const next = normalizeAudioLayer({ ...layer, filename: stemFilename, durationSec: stemSec, originalFilename: layer.filename, originalDurationSec: layer.durationSec });
  return { layers: layers.map((item, i) => (i === index ? next : item)), layer: next };
}

/** Switch a layer back to the file it was isolated from. */
export function useOriginalAudioLayerFile(stored, layerId) {
  const { layers, index, layer } = layerForEdit(stored, layerId);
  if (!layer.originalFilename) throw layerError('This layer plays its original file.', 409, 'AUDIO_LAYER_NOT_ISOLATED');
  const { originalFilename, originalDurationSec, ...rest } = layer;
  const next = normalizeAudioLayer({ ...rest, filename: originalFilename, durationSec: originalDurationSec });
  return { layers: layers.map((item, i) => (i === index ? next : item)), layer: next };
}

/** Every stored file the layers name (the played file and the pre-isolation original), as a set. */
export function layerFileReferences(layers) {
  const names = new Set();
  for (const layer of Array.isArray(layers) ? layers : []) {
    if (isSafeMusicFilename(layer?.filename)) names.add(layer.filename);
    if (isSafeMusicFilename(layer?.originalFilename)) names.add(layer.originalFilename);
  }
  return names;
}

/** The uploaded file a layer owns: its pre-isolation original, else its file (a stem is cache-owned and never the layer's to delete). */
export const layerOwnedFilename = (layer) => layer.originalFilename || layer.filename;

/**
 * The layers a render mixes, as bed-chain entries on song time: muted layers
 * and layers starting at or after the song's end drop out, each plays its
 * trim of its file, and each is cut at the song's end. `resolvePath(filename)` answers the verified absolute
 * path; `durationOf(layer, path)` answers its length in seconds (or null).
 */
export async function audioLayerBeds(project, { songSec = null, resolvePath, durationOf }) {
  const beds = [];
  for (const layer of projectAudioLayers(project)) {
    if (layer.muted || layer.volume <= 0) continue;
    if (songSec != null && layer.startSec >= songSec) continue;
    const assetPath = await resolvePath(layer.filename);
    const probed = await durationOf(layer, assetPath);
    const fileSec = finite(probed) && probed > 0 ? probed : layer.durationSec;
    const { inSec } = audioLayerTrim(layer, fileSec);
    const length = audioLayerSpanSec(layer, fileSec);
    if (!(length > 0)) continue;
    const durationSec = songSec != null ? Math.min(length, songSec - layer.startSec) : length;
    if (!(durationSec > 0)) continue;
    beds.push({ layerId: layer.id, assetPath, offsetSec: inSec, startSec: layer.startSec, durationSec: round3(durationSec), volume: layer.volume });
  }
  return beds;
}
