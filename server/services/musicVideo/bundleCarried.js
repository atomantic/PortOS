/**
 * Files a Music Video bundle carries beside takes and the song.
 *
 * Audio layers, an uploaded vocal stem, the sound-design and cold-open library tracks, the publish kit's cover,
 * development artifacts and the code behind the shots. The exporter, manifest validator and importer all read them through here.
 */
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { keepSongTimingPatch, songAudioChange } from '../../lib/musicVideo/musicVideoSongAudio.js';
import { normalizeAudioLayers } from './audioLayers.js';
import { DEV_ARTIFACT_TYPES } from './devArtifacts.js';
import { normalizeSoundBed } from './soundBed.js';

const bad = message => new ServerError(message, { status: 400, code: 'MUSIC_VIDEO_BUNDLE_INVALID' });
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;
export const DEV_FILE_PATH = /^[A-Za-z0-9_-]{1,100}\/v[1-9]\d{0,5}\.(?:html|md|mp4|png|jpg)$/;
const devRoot = projectId => `music-video/${projectId}/dev/`;

/** Library tracks the render mixes by id beside the song. The exporter has already cleared a bed naming the song. */
export function musicVideoSoundTrackIds(project) {
  const ids = new Set();
  if (project.soundBed?.trackId) ids.add(project.soundBed.trackId);
  for (const scene of project.scenes) for (const layer of Array.isArray(scene?.preMusic?.layers) ? scene.preMusic.layers : []) if (layer?.trackId) ids.add(layer.trackId);
  return [...ids];
}

/** Audio layer, vocal stem and cover files, by media area. */
export function carriedMediaRefs(project) {
  const refs = [];
  for (const layer of Array.isArray(project.audioLayers) ? project.audioLayers : []) {
    refs.push({ area: 'music', filename: layer.filename });
    if (layer.originalFilename) refs.push({ area: 'music', filename: layer.originalFilename });
  }
  if (project.vocalStemFilename) refs.push({ area: 'music', filename: project.vocalStemFilename });
  if (project.publishKit?.coverArt?.filename) refs.push({ area: 'videoThumbnails', filename: project.publishKit.coverArt.filename });
  return refs;
}

/** The bundle path of one stored version file, or null when its pointer is not a development file of that version. */
export function devFilePath(artifact, version) {
  if (!record(artifact) || !record(version) || !SEGMENT.test(artifact.id ?? '') || !Number.isInteger(version.version) || typeof version.file !== 'string') return null;
  const match = /^music-video\/[A-Za-z0-9_-]{1,100}\/dev\/([^/]+\/v\d+\.([a-z0-9]+))$/.exec(version.file);
  if (!match || !DEV_FILE_PATH.test(match[1]) || match[1] !== `${artifact.id}/v${version.version}.${match[2]}` || version.mimeType !== DEV_ARTIFACT_TYPES[match[2]]) return null;
  return match[1];
}

/** Point every development artifact version (and its newest-version mirror) at `projectId`'s folder. */
export function rehomeDevArtifacts(artifacts, projectId) {
  const move = entry => ({ ...entry, file: `${devRoot(projectId)}${entry.file.split('/').slice(-2).join('/')}` });
  return artifacts.map(artifact => ({ ...move(artifact), versions: artifact.versions.map(move) }));
}

/**
 * Check an untrusted manifest's carried entries and return the files they need. Every pointer must be
 * in the exact form the exporter writes, so nothing can name a file outside the package.
 */
export function validateCarried(manifest) {
  const { project, version } = manifest;
  const layers = project.audioLayers ?? [], artifacts = project.devArtifacts ?? [];
  const soundTracks = manifest.soundTracks ?? [], devFiles = manifest.devFiles ?? [], codeFiles = manifest.codeFiles ?? [];
  // Two names that differ only in case are one file on most machines.
  if ((version === 4) !== codeFiles.length > 0 || new Set(codeFiles.map(file => file.path.normalize('NFC').toLowerCase())).size !== codeFiles.length) throw bad('Invalid Music Video code files');
  if (version < 3) {
    const carries = value => value != null && !(Array.isArray(value) && !value.length);
    if (manifest.omitted || manifest.soundTracks || manifest.devFiles || [project.audioLayers, project.vocalStemFilename, project.excerpts, project.devArtifacts, project.soundBed, project.publishKit?.coverArt].some(carries)) throw bad('Music Video bundle version is invalid');
    return { media: [], devFiles, codeFiles };
  }
  if (!Array.isArray(layers) || !isDeepStrictEqual(layers, normalizeAudioLayers(layers))) throw bad('Invalid Music Video audio layers');
  if (project.soundBed != null && !isDeepStrictEqual(project.soundBed, normalizeSoundBed(project.soundBed))) throw bad('Invalid Music Video sound bed');
  const trackIds = new Set(soundTracks.map(track => track.trackId));
  const needed = musicVideoSoundTrackIds(project);
  if (trackIds.size !== soundTracks.length || needed.length !== trackIds.size || needed.some(id => !trackIds.has(id))) throw bad('A Music Video sound track is missing');
  if (!Array.isArray(artifacts) || artifacts.length > 500 || new Set(artifacts.map(artifact => artifact?.id)).size !== artifacts.length) throw bad('Invalid Music Video development artifacts');
  const paths = new Set(devFiles.map(file => file.path)), used = new Set();
  for (const artifact of artifacts) {
    if (!record(artifact) || !Array.isArray(artifact.versions) || !artifact.versions.length || artifact.versions.length > 500) throw bad('Invalid Music Video development artifacts');
    for (const entry of artifact.versions) {
      const path = devFilePath(artifact, entry);
      if (!path || entry.file !== `${devRoot(project.id)}${path}` || !paths.has(path)) throw bad('A Music Video development file is missing or unsafe');
      used.add(path);
    }
    if (!artifact.versions.some(entry => entry.file === artifact.file && entry.mimeType === artifact.mimeType)) throw bad('Invalid Music Video development artifacts');
  }
  if (paths.size !== devFiles.length || used.size !== paths.size) throw bad('Music Video bundle contains unreferenced development files');
  return { media: [...carriedMediaRefs(project), ...soundTracks.map(track => ({ area: 'music', filename: track.filename }))], devFiles, codeFiles };
}

/**
 * The song's file has another name after import. Tie the beat grid, lyric timing and stem made from it to
 * that name, and leave what was already made from an older song out of date.
 */
export function rebindSong(project, from, to) {
  const change = songAudioChange(project, from), timing = keepSongTimingPatch(project, to);
  if (change?.analysisStale) delete timing.audioAnalysis;
  if (change?.lyricsStale) delete timing.lyricTimingMasterFilename;
  return { ...timing, ...(project.vocalStemMasterFilename === from ? { vocalStemMasterFilename: to } : {}) };
}

/** Rewrite the carried pointers of an imported project. `localName(area, filename)` names the published file. */
export function remapCarried(project, { projectId, localName, trackIds }) {
  const next = { ...project };
  if (Array.isArray(next.audioLayers)) next.audioLayers = next.audioLayers.map(layer => ({ ...layer, filename: localName('music', layer.filename),
    ...(layer.originalFilename ? { originalFilename: localName('music', layer.originalFilename) } : {}) }));
  if (next.vocalStemFilename) next.vocalStemFilename = localName('music', next.vocalStemFilename);
  if (next.publishKit?.coverArt?.filename) next.publishKit = { ...next.publishKit,
    coverArt: { ...next.publishKit.coverArt, filename: localName('videoThumbnails', next.publishKit.coverArt.filename) } };
  if (next.soundBed && trackIds.has(next.soundBed.trackId)) next.soundBed = { ...next.soundBed, trackId: trackIds.get(next.soundBed.trackId) };
  next.scenes = next.scenes.map(scene => (Array.isArray(scene.preMusic?.layers) ? { ...scene, preMusic: { ...scene.preMusic,
    layers: scene.preMusic.layers.map(layer => (trackIds.has(layer?.trackId) ? { ...layer, trackId: trackIds.get(layer.trackId) } : layer)) } } : scene));
  if (Array.isArray(next.devArtifacts)) next.devArtifacts = rehomeDevArtifacts(next.devArtifacts, projectId);
  return next;
}
