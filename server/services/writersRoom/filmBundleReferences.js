/** References used by both Film export and import validation. */
import { ServerError } from '../../lib/errorHandler.js';
import { safeJSONParse } from '../../lib/jsonIo.js';

export const filmBundleMediaAreas = Object.freeze({ portrait: 'images', reference: 'images', video: 'videos', audio: 'audio', model: 'models' });

/** Only transfer ratings for assets in the bundle, using the published filename on import. */
export function filmBundleRatings(ratings, media) {
  if (!ratings) return undefined;
  const entries = media
    .filter(({ area, filename }) => (area === 'images' || area === 'videos') && ratings[filename])
    .map(({ filename, localFilename }) => [localFilename ?? filename, ratings[filename]]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Visit and optionally remap Bible gallery, prop, identity-pack and sheet images. */
export function filmBibleMedia(value, map, key = '') {
  const invalid = () => new ServerError('Unsupported Film bible media reference', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
  if (key === 'imageRefs') {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item)) throw invalid();
    return value.map(map);
  }
  if (['imageRef', 'primaryImageRef', 'referenceSheetImageRef'].includes(key)) {
    if (value === null || value === undefined || value === '') return value;
    if (typeof value !== 'string') throw invalid();
    return map(value);
  }
  if (key === 'referenceSheets') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    return Object.fromEntries(Object.entries(value).map(([variant, filename]) => {
      if (typeof filename !== 'string' || !filename) throw invalid();
      return [variant, map(filename)];
    }));
  }
  if (/(?:imageRefs?|videoRefs?|audioRefs?|mediaKey|sheet(?:Id|Filename|Ref))$/i.test(key) && value !== null && value !== undefined && value !== '') {
    if (!Array.isArray(value) || value.length) throw invalid();
  }
  if (Array.isArray(value)) return value.map(item => filmBibleMedia(item, map));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, filmBibleMedia(item, map, name)]));
  return value;
}

// Shot settings name a picture without its folder; renders look in the gallery first, then the reference store.
export const FILM_PICTURE_AREAS = Object.freeze(['images', 'imageRefs']);

/** The pictures a draft's shot settings name: picked frame and clip references and the end frame. */
export function filmFinishingPictures(finishing) {
  return Object.entries(finishing?.shots ?? {}).flatMap(([shotId, shot]) => [
    ...[...(shot.frameReferences ?? []), ...(shot.clipReferences ?? [])].map(reference => ({ shotId, filename: reference.filename })),
    ...(shot.endFrame ? [{ shotId, filename: shot.endFrame }] : []),
  ]);
}

// A kept start is the start-check signature (`filmStartSignature`), whose first two values name the clip and still.
function renameKeptStart(keptStart, rename) {
  const values = safeJSONParse(keptStart, null);
  if (!Array.isArray(values) || values.length < 2) return keptStart;
  return JSON.stringify(values.map((value, index) => (index < 2 && typeof value === 'string' ? rename(value) : value)));
}

/** `finishing` with each named picture renamed by `rename`, and kept starts by `renameTake`; everything else is unchanged. */
export function renameFilmFinishingPictures(finishing, rename, renameTake = rename) {
  if (!finishing?.shots) return finishing;
  const list = references => references.map(reference => ({ ...reference, filename: rename(reference.filename) }));
  return { ...finishing, shots: Object.fromEntries(Object.entries(finishing.shots).map(([id, shot]) => [id, { ...shot,
    ...(shot.frameReferences ? { frameReferences: list(shot.frameReferences) } : {}),
    ...(shot.clipReferences ? { clipReferences: list(shot.clipReferences) } : {}),
    ...(shot.endFrame ? { endFrame: rename(shot.endFrame) } : {}),
    ...(shot.keptStart ? { keptStart: renameKeptStart(shot.keptStart, renameTake) } : {}),
  }])) };
}

export function filmTakeReferences(body) {
  const refs = [];
  for (const line of body.split('\n')) {
    const match = line.trim().match(/^\[\[TAKE\s+([\w-][\w.-]*\.(png|webp|jpe?g|mp4|mov|m4v|webm))(?:\s*\|\s*(.+?))?\]\]$/i);
    if (match) refs.push({ area: /^(mp4|mov|m4v|webm)$/i.test(match[2]) ? 'videos' : 'images', filename: match[1] });
  }
  return refs;
}

/** Only already-validated TAKE directives are rewritten; ordinary prose stays intact. */
export function remapFilmTakeReferences(body, assets) {
  return body.split('\n').map(line => {
    const refs = filmTakeReferences(line);
    if (!refs.length) return line;
    const { area, filename } = refs[0];
    const replacement = assets.get(`${area}\u0000${filename}`)?.filename;
    if (!replacement) throw new Error('Film take mapping is missing');
    return line.replace(/^(\s*\[\[TAKE\s+)([^\s\]|]+)/i, (_match, prefix) => `${prefix}${replacement}`);
  }).join('\n');
}
