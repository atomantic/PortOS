/** Portable, bounded DAW session bundles. Imported source is stored as data, never run. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isUtf8 } from 'node:buffer';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { assertBundleSpace } from '../../lib/projectBundles/bundleSpace.js';
import { copyCheckedFile } from '../../lib/projectBundles/verifiedStagedFile.js';
import { dawPortability, portabilitySchema } from '../../lib/projectBundles/portability.js';
import { assertBundleMedia, sendStagedBundle, withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { localImageFilename } from '../../lib/localImageFilename.js';
import { z } from '../../lib/schema/index.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { createZip } from '../../lib/zipWriter.js';
import { readZipArchive, unsafeZipEntryName } from '../../lib/zipArchive.js';
import { DAW_MAX_SECONDS } from '../../lib/daw/dawLimits.js';
import { dawSessionSchema, isDawAudioFilename } from '../../lib/daw/dawValidation.js';
import { DAW_BUNDLE_MAX_BYTES } from '../../lib/daw/dawLimits.js';
import { sanitizeTrack } from '../tracks/logic.js';
import { createTrack, getTrack, updateTrack } from '../tracks/index.js';
import { afterMusicCommit, musicMutationClient, withMusicMutation } from '../musicMembershipMutation.js';
import { createDawImport, createDawSession, getDawImport, getDawSession, prepareDawSessionsBackend } from './index.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { getArtist } from '../artists/index.js';
import { getAlbum } from '../albums/index.js';
import { ARTIST_ID_RE, sanitizeArtist } from '../artists/logic.js';
import { ALBUM_ID_RE, sanitizeAlbum } from '../albums/logic.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';

export const DAW_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_MAX = DAW_MANIFEST_MAX_BYTES;
const STAGED_MEDIA_MAX = 100 * 1024 ** 3;
const HASH = /^[a-f0-9]{64}$/;
const isMidiFilename = filename => typeof filename === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*\.midi?$/i.test(filename)
  && isSafeFilename(filename, ['.mid', '.midi']) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename);
const isBundleFilename = filename => isDawAudioFilename(filename) || isMidiFilename(filename);
const isImageFilename = filename => typeof filename === 'string' && isSafeFilename(filename, ['.png', '.jpg', '.jpeg', '.webp', '.gif'])
  && !/[\x00-\x1f\x7f:<>"|?*]/.test(filename) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename);
const imageProvenance = z.strictObject({ filename: z.string().max(255), json: z.string().max(1024 * 1024) });
const assetSchema = z.strictObject({ area: z.enum(['music', 'images']).optional(), filename: z.string().max(255), sha256: z.string().regex(HASH),
  size: z.number().int().min(0).max(STAGED_MEDIA_MAX), provenance: z.array(imageProvenance).max(16).optional() });
const manifestSchema = z.strictObject({ format: z.literal('portos.daw.bundle'), version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7)]), session: dawSessionSchema,
  tracks: z.array(z.unknown()).max(129), assets: z.array(assetSchema).max(4096), artists: z.array(z.unknown()).max(258).optional(), albums: z.array(z.unknown()).max(129).optional(), portability: portabilitySchema.optional() });
const bad = (message, status = 400) => new ServerError(message, { status, code: 'DAW_BUNDLE_INVALID' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const assetKey = (area, filename) => `${area}\u0000${filename}`;
const sidecarNames = filename => [`${filename.slice(0, -extname(filename).length)}.metadata.json`, `${filename}.metadata.json`];
function artworkFilename(url) {
  if (!url) return null;
  const filename = localImageFilename(url);
  const path = url.split(/[?#]/, 1)[0];
  if (!isImageFilename(filename) || (path !== filename && path !== `/data/images/${filename}`)) throw bad('Artist portrait or album cover is an unsupported external dependency', 422);
  return filename;
}
const namesOf = session => [...session.lanes.flatMap(lane => [...lane.clips.map(clip => clip.audioFilename), ...(lane.midiFilename ? [lane.midiFilename] : [])]),
  ...session.ingredients.map(item => item.audioFilename), ...session.bounces.flatMap(bounce => [bounce.audioFilename, ...bounce.stems.map(stem => stem.audioFilename)])];
/** What in the project needs a file, as the refusal of an export names it. */
function mediaUse(filename, { session, tracks, artists, albums }) {
  const lane = session.lanes.find(item => item.midiFilename === filename || item.clips.some(clip => clip.audioFilename === filename));
  if (lane) return `lane ${lane.name}`;
  if (session.bounces.some(bounce => bounce.audioFilename === filename || bounce.stems.some(stem => stem.audioFilename === filename))) return 'bounce';
  const track = tracks.find(item => trackNames(item).includes(filename));
  if (track) return `track ${track.title}`;
  const artist = artists.find(item => artworkFilename(item.portraitImageUrl) === filename);
  if (artist) return `portrait of ${artist.name}`;
  const album = albums.find(item => artworkFilename(item.coverImageUrl) === filename);
  return album && `cover of ${album.title}`;
}
const trackIdsOf = session => [...new Set([session.trackId, ...session.lanes.flatMap(lane => lane.clips.map(clip => clip.sourceTrackId)), ...session.bounces.map(bounce => bounce.trackId)].filter(Boolean))];
const trackNames = track => [track.audioFilename, ...track.renders.map(render => render.audioFilename)].filter(Boolean);
const jsonEqual = (a, b) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

async function readLocalMedia(path, maximum) {
  const filename = path.split('/').at(-1);
  const before = await lstat(path).catch(error => { if (error.code === 'ENOENT') throw bad(`Missing audio: ${filename}`, 409); throw error; });
  if (!before.isFile()) throw bad(`Unsafe audio: ${filename}`, 409);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev) throw bad(`Unsafe audio: ${filename}`, 409);
    if (info.size > maximum) throw bad('Bundle audio exceeds the size limit', 413);
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw bad('Audio changed during export', 409);
    return buffer.subarray(0, offset);
  } finally { await file.close(); }
}

function validateTrack(raw) {
  const track = sanitizeTrack(raw);
  if (!track || track.deleted || !jsonEqual(track, raw) || !track.renders.every(render => isDawAudioFilename(render.audioFilename))
      || (track.audioFilename && !isDawAudioFilename(track.audioFilename))) throw bad('Invalid track record in bundle');
  return track;
}
/**
 * A copy of the session without references to deleted tracks and takes, for export only.
 * Those references are history; the audio files stay named by the clips and bounces.
 */
function withoutDeadReferences(session, byId) {
  const prune = (item, trackKey, renderKey) => {
    const { [trackKey]: trackId, [renderKey]: renderId, ...rest } = item;
    const track = byId.get(trackId);
    if (track) rest[trackKey] = trackId;
    if (track?.renders.some(render => render.id === renderId)) rest[renderKey] = renderId;
    return rest;
  };
  return {
    ...session,
    ...(session.trackId && !byId.has(session.trackId) ? { trackId: null } : {}),
    lanes: session.lanes.map(lane => ({ ...lane, clips: lane.clips.map(clip => prune(clip, 'sourceTrackId', 'sourceRenderId')) })),
    bounces: session.bounces.map(bounce => prune(bounce, 'trackId', 'renderId')),
  };
}
function validateReferences(session, tracks, assets, albums = [], version = 3, artists = []) {
  const byId = new Map(tracks.map(track => [track.id, track]));
  const trackIds = trackIdsOf(session);
  const allowed = new Set(trackIds);
  if (version >= 4) {
    const linkedAlbums = new Set(trackIds.map(id => byId.get(id)?.albumId).filter(Boolean));
    if (albums.some(album => !linkedAlbums.has(album.id))) throw bad('Bundle contains an unrelated album');
    for (const album of albums) for (const id of album.trackIds) {
      if (!byId.has(id)) throw bad(`Album has tracks outside this bundle: ${album.id}`, 422);
      allowed.add(id);
    }
  }
  if (byId.size !== tracks.length || byId.size !== allowed.size || [...allowed].some(id => !byId.has(id))) throw bad('Missing, extra or duplicate source track');
  for (const lane of session.lanes) for (const clip of lane.clips) {
    if (clip.sourceRenderId && (!clip.sourceTrackId || !byId.get(clip.sourceTrackId)?.renders.some(render => render.id === clip.sourceRenderId))) {
      throw bad('A clip references a missing source take');
    }
  }
  for (const bounce of session.bounces) {
    if (bounce.renderId && (!bounce.trackId || !byId.get(bounce.trackId)?.renders.some(render => render.id === bounce.renderId))) {
      throw bad('A bounce references a missing output take');
    }
  }
  const required = new Set([...namesOf(session), ...tracks.flatMap(trackNames)].map(filename => assetKey('music', filename)));
  if (version >= 5) for (const url of [...artists.map(artist => artist.portraitImageUrl), ...albums.map(album => album.coverImageUrl)]) {
    const filename = artworkFilename(url);
    if (filename) required.add(assetKey('images', filename));
  }
  const declared = new Set(assets.map(asset => assetKey(asset.area ?? 'music', asset.filename)));
  if (declared.size !== assets.length || required.size !== declared.size || [...required].some(name => !declared.has(name))) throw bad('Bundle media references do not match its assets');
}

/** Validate records and references independently of the archive transport. */
export function parseDawBundleManifest(raw) {
  const pending = [{ value: raw, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const { value, depth } = pending.pop();
    if (++count > 100_000 || depth > 64) throw bad('DAW manifest nesting exceeds its limits');
    if (!value || typeof value !== 'object') continue;
    const keys = Object.keys(value);
    if (count + pending.length + keys.length > 100_000 || keys.includes('__proto__')) throw bad('Invalid DAW manifest structure');
    for (const key of keys) pending.push({ value: value[key], depth: depth + 1 });
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw bad('Invalid or unsupported bundle manifest');
  const { session, assets, version } = parsed.data;
  if ((version >= 6) !== !!parsed.data.portability) throw bad('DAW bundle portability report is missing or incompatible');
  const tracks = parsed.data.tracks.map(validateTrack);
  const artists = parsed.data.artists ?? [];
  const albums = parsed.data.albums ?? [];
  for (const [values, sanitize, label] of [[artists, sanitizeArtist, 'artist'], [albums, sanitizeAlbum, 'album']]) {
    const ids = new Set();
    for (const item of values) {
      const normalized = sanitize(item);
      if (!normalized || normalized.deleted || ids.has(normalized.id) || !jsonEqual(normalized, item)) throw bad(`Invalid or duplicate ${label} record`);
      ids.add(normalized.id);
    }
  }
  if (artists.some(item => !ARTIST_ID_RE.test(item.id))) throw bad('Invalid artist identity');
  if (albums.some(item => !ALBUM_ID_RE.test(item.id))) throw bad('Invalid album identity');
  if (version < 5 && (artists.some(item => item.portraitImageUrl) || albums.some(item => item.coverImageUrl))) throw bad('Artist portraits or album covers are not included in this bundle version', 422);
  if (assets.some(asset => version >= 5 ? (!asset.area || !(asset.area === 'images' ? isImageFilename(asset.filename) : isBundleFilename(asset.filename)))
    : (asset.area !== undefined || !isBundleFilename(asset.filename)))) throw bad('Invalid DAW media reference');
  for (const asset of assets) for (const item of asset.provenance ?? []) {
    if (version < 5 || asset.area !== 'images' || !sidecarNames(asset.filename).includes(item.filename) || !item.json.isWellFormed()
      || Buffer.byteLength(item.json) > 1024 * 1024) throw bad('Invalid artwork provenance');
    try { JSON.parse(item.json); } catch { throw bad('Invalid artwork provenance JSON'); }
  }
  if (version >= 3) {
    const artistIds = new Set(artists.map(item => item.id));
    const albumIds = new Set(albums.map(item => item.id));
    if (tracks.some(track => (track.artistId && !artistIds.has(track.artistId)) || (track.albumId && !albumIds.has(track.albumId)))
      || albums.some(album => album.artistId && !artistIds.has(album.artistId))) throw bad('Missing linked artist or album record');
  }
  validateReferences(session, tracks, assets, albums, version, artists);
  const total = assets.reduce((sum, asset) => sum + asset.size, 0);
  if (!Number.isSafeInteger(total) || total > STAGED_MEDIA_MAX) throw bad('Bundle audio exceeds the staged archive limit', 413);
  return { session, tracks, assets, artists, albums, portability: parsed.data.portability ?? null };
}

async function collectDawBundle(id, readMedia, maxMediaBytes, missingStatus) {
  const {
    id: _id, createdAt: _created, updatedAt: _updated, deleted: _deleted,
    bundleImport: _bundleImport, revision: _revision, lastExternalEdit: _lastExternalEdit, ...fields
  } = await getDawSession(id);
  const stored = validateRequest(dawSessionSchema, fields);
  const tracks = [];
  for (const trackId of trackIdsOf(stored)) {
    const track = await getTrack(trackId);
    if (!track || track.deleted) continue;
    if (tracks.length >= 129) throw bad('Bundle has too many referenced tracks', 413);
    tracks.push(validateTrack(track));
  }
  const session = withoutDeadReferences(stored, new Map(tracks.map(track => [track.id, track])));
  const trackIds = trackIdsOf(session);
  const albums = [];
  for (const id of new Set(tracks.map(track => track.albumId).filter(Boolean))) {
    const album = await getAlbum(id);
    if (!album || album.deleted) throw bad('A linked album is missing', 409);
    albums.push(album);
  }
  const knownTracks = new Set(trackIds);
  for (const album of albums) for (const trackId of album.trackIds) {
    if (knownTracks.has(trackId)) continue;
    if (knownTracks.size >= 129) throw bad('Bundle has too many referenced tracks', 413);
    const track = await getTrack(trackId);
    if (!track || track.deleted) throw bad(`A linked album track is missing: ${trackId}`, 409);
    const clean = validateTrack(track);
    if (clean.albumId && !albums.some(value => value.id === clean.albumId)) throw bad(`Album track belongs to another album: ${trackId}`, 422);
    tracks.push(clean);
    knownTracks.add(trackId);
  }
  const artists = [];
  for (const id of new Set([...tracks.map(track => track.artistId), ...albums.map(album => album.artistId)].filter(Boolean))) {
    const artist = await getArtist(id);
    if (!artist || artist.deleted) throw bad('A linked artist is missing', 409);
    artists.push(artist);
  }
  const media = new Map();
  for (const filename of [...namesOf(session), ...tracks.flatMap(trackNames)]) media.set(assetKey('music', filename), { area: 'music', filename });
  for (const url of [...artists.map(artist => artist.portraitImageUrl), ...albums.map(album => album.coverImageUrl)]) {
    const filename = artworkFilename(url);
    if (filename) media.set(assetKey('images', filename), { area: 'images', filename });
  }
  if (media.size > 4096) throw bad('Bundle has too many media files', 413);
  for (const { area, filename } of media.values()) {
    if (!(area === 'images' ? isImageFilename(filename) : isBundleFilename(filename))) throw bad('Invalid media filename');
  }
  await assertBundleMedia([...media.values()].map(({ area, filename }) => ({
    path: join(PATHS[area], filename), filename, use: mediaUse(filename, { session, tracks, artists, albums }),
  })), { status: missingStatus });
  const assets = [], contents = new Map();
  let total = 0;
  for (const { area, filename } of media.values()) {
    const staged = await readMedia(join(PATHS[area], filename), filename, maxMediaBytes - total);
    total += staged.size;
    const { sha256 } = staged;
    const asset = { area, filename, sha256, size: staged.size };
    if (area === 'images') {
      const provenance = [...(_bundleImport?.artworkProvenance?.find(item => item.filename === filename)?.provenance ?? [])];
      for (const sidecar of sidecarNames(filename)) {
        const path = join(PATHS.images, sidecar);
        const exists = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!exists) continue;
        const bytes = await readLocalMedia(path, 1024 * 1024);
        if (!isUtf8(bytes)) throw bad('Artwork provenance is not UTF-8', 422);
        const item = { filename: sidecar, json: bytes.toString('utf8') };
        try { JSON.parse(item.json); } catch { throw bad('Artwork provenance is invalid JSON', 422); }
        if (!provenance.some(value => value.filename === item.filename && value.json === item.json)) provenance.push(item);
      }
      if (provenance.length) asset.provenance = provenance;
    }
    assets.push(asset);
    contents.set(sha256, staged.value);
  }
  validateReferences(session, tracks, assets, albums, 5, artists);
  const { returns, ...legacyFields } = session;
  const hasReturnData = returns.length > 0
    || session.bounces.some((bounce) => bounce.range.endSec > DAW_MAX_SECONDS || bounce.stems.some((stem) => stem.kind === 'return'));
  // V6 readers use a strict schema, so omit even empty send maps from a legacy export.
  const withoutSends = ({ sends: _sends, ...strip }) => strip;
  const arrangement = hasReturnData ? session : {
    ...legacyFields, lanes: session.lanes.map(withoutSends), groups: session.groups.map(withoutSends),
  };
  return {
    manifest: { format: 'portos.daw.bundle', version: hasReturnData ? 7 : 6,
      portability: dawPortability(), session: arrangement, tracks, assets, artists, albums },
    contents,
  };
}

export async function exportDawBundle(id) {
  const { manifest: payload, contents } = await collectDawBundle(id, async (path, _filename, limit) => {
    const value = await readLocalMedia(path, limit);
    return { value, size: value.length, sha256: hash(value) };
  }, DAW_BUNDLE_MAX_BYTES - MANIFEST_MAX, 409);
  parseDawBundleManifest(payload);
  const manifest = JSON.stringify(payload);
  if (Buffer.byteLength(manifest) > MANIFEST_MAX) throw bad('Bundle manifest exceeds 4 MiB', 413);
  const zip = createZip([{ name: 'manifest.json', data: manifest }, ...[...contents].map(([digest, data]) => ({ name: `assets/${digest}`, data }))]);
  if (zip.length > DAW_BUNDLE_MAX_BYTES) throw bad('Bundle exceeds 64 MiB', 413);
  return zip;
}

/** Stage immutable source audio before streaming an uncompressed ZIP64. */
export async function streamDawBundle(id, res, { signal } = {}) {
  return withStagedBundleExport(async ({ snapshot }) => {
    const { manifest, contents } = await collectDawBundle(id, async path => {
      const staged = await snapshot(path);
      return { value: staged.path, size: staged.size, sha256: staged.sha256 };
    }, STAGED_MEDIA_MAX);
    parseDawBundleManifest(manifest);
    await sendStagedBundle(res, { manifest, contents, filename: 'portos-daw.zip', signal });
  }, { signal });
}

function parseBundle(bytes) {
  if (bytes.length > DAW_BUNDLE_MAX_BYTES) throw bad('Bundle exceeds 64 MiB', 413);
  let entries;
  try { entries = readZipArchive(bytes, { maxEntries: 4097 }); } catch { throw bad('Malformed or unsupported ZIP'); }
  const members = new Map();
  let total = 0;
  for (const entry of entries) {
    if (unsafeZipEntryName(entry.name) || entry.isDirectory || entry.isSymlink || members.has(entry.name)
      || !/^(manifest\.json|assets\/[a-f0-9]{64})$/.test(entry.name) || (total += entry.size) > DAW_BUNDLE_MAX_BYTES
      || (entry.name === 'manifest.json' && entry.size > MANIFEST_MAX)) throw bad('Invalid ZIP member');
    members.set(entry.name, entry);
  }
  let raw;
  try { raw = JSON.parse(members.get('manifest.json').read().toString('utf8')); } catch { throw bad('Invalid bundle manifest'); }
  const { session, tracks, assets, artists, albums, portability } = parseDawBundleManifest(raw);
  const digests = new Set(assets.map(asset => asset.sha256));
  if (members.size !== digests.size + 1 || [...digests].some(digest => !members.has(`assets/${digest}`))) throw bad('Missing or unexpected bundle media');
  const contents = new Map();
  for (const digest of digests) {
    let data;
    try { data = members.get(`assets/${digest}`).read(); } catch { throw bad('Corrupt bundle media'); }
    if (hash(data) !== digest || assets.some(asset => asset.sha256 === digest && asset.size !== data.length)) throw bad('Bundle media checksum or size mismatch');
    contents.set(digest, data);
  }
  return { session, tracks, assets, artists, albums, portability, contents };
}

export async function importDawBundle(bytes) {
  return importDawBundlePlan(parseBundle(bytes), hash(bytes));
}

/** `plan` and the archive digest must have been fully verified before calling. */
export async function importDawBundlePlan({ session, tracks, assets, artists = [], albums = [], portability = null, contents }, archiveHash) {
  if (!HASH.test(archiveHash ?? '')) throw bad('DAW archive identity is missing');
  const fileBackend = isFileBackend();
  const artworkProvenance = assets.filter(asset => asset.area === 'images' && asset.provenance?.length)
    .map(asset => ({ filename: asset.filename, provenance: asset.provenance }));
  if (fileBackend && artworkProvenance.length) throw bad('Artwork provenance import requires PostgreSQL', 422);
  const instanceId = fileBackend ? null : await getInstanceId();
  if (!fileBackend && (!instanceId || instanceId === UNKNOWN_INSTANCE_ID)) throw bad('This installation needs an identity before importing a DAW bundle', 422);
  const rawId = createHash('sha256').update(JSON.stringify(['portos-daw-import-v1', instanceId, archiveHash])).digest('hex').slice(0, 32);
  const importId = `daw-${rawId.slice(0, 8)}-${rawId.slice(8, 12)}-${rawId.slice(12, 16)}-${rawId.slice(16, 20)}-${rawId.slice(20)}`;
  const checkedImport = record => {
    if (!record) return null;
    if (record.bundleImport?.archiveSha256 !== archiveHash || record.bundleImport?.instanceId !== instanceId) {
      throw new ServerError('DAW import identity conflicts with an existing session', { status: 409, code: 'DAW_BUNDLE_CONFLICT' });
    }
    // A deleted import is imported again.
    return record.deleted ? null : record;
  };
  await prepareDawSessionsBackend();
  // Bundle track id to the local copy a since-deleted import of this archive restored it as.
  let restoredBefore = {};
  if (!fileBackend) {
    const record = await getDawImport(importId);
    const previous = checkedImport(record);
    if (previous) return previous;
    restoredBefore = record?.bundleImport.trackIds ?? {};
  }
  const existing = new Map();
  const reused = new Set();
  const missingArtists = new Set();
  const missingAlbums = new Set();
  const trackIds = new Set(tracks.map(track => track.id));
  const checkLinked = async (client, restore = false) => {
    for (const [records, getter, label] of [[artists, getArtist, 'artist'], [albums, getAlbum, 'album']]) {
      for (const source of [...records].sort((a, b) => a.id.localeCompare(b.id))) {
        let local = await getter(source.id, { client, includeDeleted: true });
        if (!local && label === 'artist' && !fileBackend) {
          if (!restore) { missingArtists.add(source.id); continue; }
          if (!missingArtists.has(source.id)) throw new ServerError(`Artist disappeared during import: ${source.id}`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
          const { insertBundleArtist } = await import('../artists/db.js');
          const inserted = await insertBundleArtist(client, source);
          local = await getter(source.id, { client, includeDeleted: true });
          if (inserted) afterMusicCommit(() => emitRecordInvalidated('artist', source.id));
        }
        if (!local && label === 'album' && !fileBackend) {
          if (restore && !missingAlbums.has(source.id)) throw new ServerError(`Album disappeared during import: ${source.id}`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
          if (source.trackIds.some(id => !trackIds.has(id))) throw bad(`Album has tracks outside this bundle: ${source.id}`, 422);
          missingAlbums.add(source.id);
          continue;
        }
        if (local && label === 'album' && restore && missingAlbums.has(source.id)) {
          throw new ServerError(`Album appeared during import: ${source.id}`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        }
        if (!local) throw bad(`Linked ${label} is not present on this installation: ${source.id}`, 422);
        const expected = label === 'album' ? { ...source, trackIds: source.trackIds.map(id => restoredBefore[id] ?? id) } : source;
        if (!jsonEqual(local, expected)) throw new ServerError(`Linked ${label} conflict: ${source.id}`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
      }
    }
  };
  await checkLinked();
  const byFilename = new Map(assets.filter(asset => (asset.area ?? 'music') === 'music').map(asset => [asset.filename, asset]));
  for (const track of tracks) {
    const local = await getTrack(track.id);
    if (!local && restoredBefore[track.id] && await getTrack(restoredBefore[track.id])) {
      existing.set(track.id, restoredBefore[track.id]);
      reused.add(track.id);
      continue;
    }
    if (local && !jsonEqual(local, track)) throw new ServerError(`Track conflict: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
    if (!local && track.albumId && !missingAlbums.has(track.albumId)) throw bad(`Cannot restore ${track.title}: its existing album membership cannot be changed safely`, 422);
    if (!local && track.artistId && !artists.some(artist => artist.id === track.artistId)) throw bad(`Cannot restore ${track.title}: linked artist record is not included`, 422);
    if (local) {
      for (const filename of trackNames(track)) {
        const expected = byFilename.get(filename);
        const conflict = () => new ServerError(`Track audio conflict: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        if (!await copyCheckedFile(join(PATHS.music, filename), expected.sha256, expected.size, undefined, { error: conflict })) throw conflict();
      }
      existing.set(track.id, local.id);
    }
  }
  const filenameMap = new Map(assets.filter(asset => (asset.area ?? 'music') === 'music').map(asset => [asset.filename, `bundle-${asset.sha256}${extname(asset.filename).toLowerCase()}`]));
  const remap = filename => filenameMap.get(filename) ?? filename;
  for (const asset of assets) {
    const source = contents.get(asset.sha256);
    if (Buffer.isBuffer(source)) {
      if (source.length !== asset.size || hash(source) !== asset.sha256) throw bad('Bundle media checksum or size mismatch');
    } else if (typeof source !== 'string' || !await copyCheckedFile(source, asset.sha256, asset.size, undefined, { error: bad })) throw bad('Bundle media checksum or size mismatch');
  }
  return withBackupAssetPublication(async () => {
    const scratch = new Map();
    try {
      for (const [index, asset] of assets.entries()) {
        const area = asset.area ?? 'music';
        const directory = PATHS[area];
        await mkdir(directory, { recursive: true });
        const path = join(directory, area === 'music' ? remap(asset.filename) : asset.filename);
        if (await copyCheckedFile(path, asset.sha256, asset.size, undefined, { error: message => bad(message, 409) })) continue;
        await assertBundleSpace(directory, asset.size, 'Insufficient space to stage DAW media');
        if (!scratch.has(area)) scratch.set(area, await mkdtemp(join(directory, '.daw-bundle-')));
        const staged = join(scratch.get(area), String(index));
        const file = await open(staged, 'wx');
        try {
          const source = contents.get(asset.sha256);
          if (Buffer.isBuffer(source)) await file.writeFile(source);
          else if (!await copyCheckedFile(source, asset.sha256, asset.size, file, { error: bad })) throw bad('DAW media source disappeared');
          await file.sync();
        } finally { await file.close(); }
        try { await link(staged, path); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (!await copyCheckedFile(path, asset.sha256, asset.size, undefined, { error: message => bad(message, 409) })) throw bad('Conflicting destination media', 409);
        }
      }
      for (const area of new Set(assets.map(asset => asset.area ?? 'music'))) await syncDirectory(PATHS[area]);
    } finally { await Promise.all([...scratch.values()].map(path => rm(path, { recursive: true, force: true }))); }
    // Resolve the backend before the music transaction checks out a client.
    // A cold backend may need pool connections for schema/health initialization.
    let committedSession;
    let restored;
    await withMusicMutation(async () => {
      const client = musicMutationClient();
      if (client) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`portos:daw-import:${importId}`]);
        const previous = checkedImport(await getDawImport(importId, { client }));
        if (previous) { committedSession = previous; return; }
      }
      await checkLinked(client, true);
      for (const track of tracks) {
        if (reused.has(track.id)) {
          if (await getTrack(existing.get(track.id))) continue;
          throw new ServerError(`Track disappeared during import: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        }
        const current = await getTrack(track.id);
        if (current && !jsonEqual(current, track)) throw new ServerError(`Track conflict: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        if (current && existing.has(track.id)) continue;
        if (current) throw new ServerError(`Track appeared during import: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        if (existing.has(track.id)) throw new ServerError(`Track disappeared during import: ${track.title} (${track.id})`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        const input = { ...track, audioFilename: remap(track.audioFilename), renders: track.renders.map(render => ({ ...render, audioFilename: remap(render.audioFilename) })) };
        const created = await createTrack(input, { localOnly: true });
        await updateTrack(created.id, { chiptuneScore: track.chiptuneScore, chiptunePrompt: track.chiptunePrompt, waveSketch: track.waveSketch, waveSketchPrompt: track.waveSketchPrompt }, { localOnly: true });
        existing.set(track.id, created.id);
      }
      for (const source of albums.filter(album => missingAlbums.has(album.id))) {
        const album = { ...source, trackIds: source.trackIds.map(id => existing.get(id)) };
        const { insertBundleAlbum } = await import('../albums/db.js');
        if (!await insertBundleAlbum(client, album)) throw new ServerError(`Album appeared during import: ${source.id}`, { status: 409, code: 'DAW_BUNDLE_TRACK_CONFLICT' });
        afterMusicCommit(() => emitRecordInvalidated('album', source.id));
      }
      restored = { ...session, importedCodeInert: true, trackId: session.trackId ? existing.get(session.trackId) : session.trackId,
      lanes: session.lanes.map(lane => ({ ...lane, ...(lane.midiFilename ? { midiFilename: remap(lane.midiFilename) } : {}), clips: lane.clips.map(clip => ({ ...clip, audioFilename: remap(clip.audioFilename),
        ...(clip.sourceTrackId ? { sourceTrackId: existing.get(clip.sourceTrackId) } : {}) })) })),
      ingredients: session.ingredients.map(item => ({ ...item, audioFilename: remap(item.audioFilename) })),
      bounces: session.bounces.map(bounce => ({ ...bounce, audioFilename: remap(bounce.audioFilename),
        ...(bounce.trackId ? { trackId: existing.get(bounce.trackId) } : {}),
        stems: bounce.stems.map(stem => ({ ...stem, audioFilename: remap(stem.audioFilename) })) })) };
      if (client) committedSession = await createDawImport(restored, { client, id: importId, archiveSha256: archiveHash, instanceId,
        trackIds: Object.fromEntries([...existing].filter(([source, local]) => source !== local)), artworkProvenance, portability });
    });
    // The unsupported file backend has no shared crash-atomic transaction.
    return committedSession ?? createDawSession(restored);
  });
}
