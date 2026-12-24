/**
 * Names for the shared music library's files. A file carries only a random id,
 * so its name is read from the records that use it and never stored again. The
 * first source that knows the file wins: the track that plays it, another take
 * of a track, a Film soundtrack track or take, a music video audio layer.
 */

import { trackFilenames } from '../../lib/film/soundtrack/takes.js';

// The names PortOS generates for stored audio. A record that picked such a file can hold one as its label,
// also on a different file (a voice stem keeps its source's label, an imported copy its original's).
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GENERATED_NAME_RE = new RegExp(`^(?:(?:music|music-gen|daw)-${UUID}(?:-mix|-part-\\d+|-\\d+)?|${UUID}-[a-z]+`
  + `|film-(?:read-|dialogue-)?[0-9a-f]{32,}(?:-[0-9a-f]+)?)(?:\\.\\w+)?$`, 'i');
// What an audio layer is labelled when nothing named it (musicVideo/audioLayers.js).
const UNNAMED_LAYER_LABEL = 'Audio';

const nameOf = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return GENERATED_NAME_RE.test(text) ? '' : text;
};

// A record's label that only echoes its file's own name says nothing. Track and take titles are typed
// by the user, so they are not held to this.
const labelOf = (value, filename) => {
  const text = nameOf(value);
  return text === filename || text === filename?.replace(/\.[^.]+$/, '') ? '' : text;
};

/** Every `{ filename, title, artist?, durationSec? }` the sources offer, best source first. */
function* candidates({ tracks, soundtracks, projects }) {
  for (const { audioFilename, title, artist, durationSec } of tracks) {
    yield { filename: audioFilename, title: nameOf(title), artist, durationSec };
  }
  for (const { title, artist, renders } of tracks) {
    const trackName = nameOf(title);
    if (!trackName) continue;
    for (const take of renders ?? []) {
      yield { filename: take.audioFilename, title: [trackName, nameOf(take.title)].filter(Boolean).join(' · '), artist, durationSec: take.durationSec };
    }
  }
  for (const track of soundtracks) {
    const takes = [track, ...(track.takes ?? [])];
    for (const [index, filename] of trackFilenames(track).entries()) {
      yield { filename, title: labelOf(takes[index].label, filename), durationSec: takes[index].durationSec };
    }
  }
  const layers = projects.flatMap((project) => project.layers).map((layer) => (
    layer.label === UNNAMED_LAYER_LABEL ? { ...layer, label: '' } : layer));
  for (const { filename, label, durationSec } of layers) yield { filename, title: labelOf(label, filename), durationSec };
  // The file a voice isolation replaced still belongs to its layer.
  for (const { originalFilename, label, originalDurationSec } of layers) {
    yield { filename: originalFilename, title: labelOf(label, originalFilename), durationSec: originalDurationSec };
  }
}

/** `files` with `title`, `artist` and `durationSec` from the first source that names each one. */
export function nameLibraryFiles(files, sources) {
  const named = new Map();
  for (const candidate of candidates(sources)) {
    if (candidate.filename && candidate.title && !named.has(candidate.filename)) named.set(candidate.filename, candidate);
  }
  return files.map((file) => {
    const source = named.get(file.filename);
    if (!source) return file;
    return {
      ...file,
      title: source.title,
      ...(source.artist && { artist: source.artist }),
      ...(file.durationSec == null && source.durationSec != null && { durationSec: source.durationSec }),
    };
  });
}

/** `files` named from one read per source for the whole list. */
export async function withLibraryNames(files, listTracks) {
  const [{ writersRoomStore }, { listProjectFields }] = await Promise.all([
    import('../writersRoom/store.js'),
    import('../musicVideo/projects/projects.js'),
  ]);
  const [tracks, soundtracks, projects] = await Promise.all([
    listTracks(), writersRoomStore().listSoundtrackAudioNames(), listProjectFields('audioLayerNames'),
  ]);
  return nameLibraryFiles(files, { tracks, soundtracks, projects });
}
