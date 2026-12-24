/** Lay a library take or a supplied set of library stems onto aligned DAW lanes. */
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { MUSIC_AUDIO_DEMUXERS } from '../../lib/musicFilename.js';
import { DAW_MAX_SECONDS } from '../../lib/daw/dawLimits.js';
import { isDawAudioFilename } from '../../lib/daw/dawValidation.js';
import { probeFirstAudioStream, probeVideoDuration } from '../../lib/ffmpeg/probe.js';
import { listTracks } from '../tracks/index.js';
import { withLibraryNames } from '../tracks/libraryNames.js';
import { requireTrack } from '../tracks/requireTrack.js';
import { patchDawSession } from './index.js';

export function dawAudioInputOptions(filename) {
  if (!isDawAudioFilename(filename)) {
    throw new ServerError('Expected a supported music-library audio filename', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return ['-protocol_whitelist', 'file', '-f', MUSIC_AUDIO_DEMUXERS[extname(filename).toLowerCase()]];
}

export async function resolveDawAudio(filename) {
  const path = isDawAudioFilename(filename) ? join(PATHS.music, filename) : null;
  const info = path && await lstat(path).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!info?.isFile()) throw new ServerError('DAW source audio is missing from the music library', { status: 404, code: 'AUDIO_MISSING' });
  return path;
}

export async function buildTrackLanes({ trackId, renderId, stems, libraryFilename }) {
  if (libraryFilename) {
    const [{ title }] = await withLibraryNames([{ filename: libraryFilename }], listTracks);
    const label = (title || 'Audio').slice(0, 200);
    return [await buildAudioLane({ audioFilename: libraryFilename, label })];
  }
  const track = await requireTrack(trackId);
  const take = renderId ? track.renders.find((render) => render.id === renderId)
    : track.renders.findLast((render) => render.audioFilename === track.audioFilename);
  if (renderId && !take) throw new ServerError('Track take not found', { status: 404, code: 'NOT_FOUND' });
  const sources = stems ?? [{ audioFilename: take?.audioFilename ?? track.audioFilename, sourceRenderId: take?.id }];
  const lanes = [];
  for (const { audioFilename, stemRole, sourceRenderId } of sources) {
    if (sourceRenderId && !track.renders.some((render) => render.id === sourceRenderId)) {
      throw new ServerError('Track take not found', { status: 404, code: 'NOT_FOUND' });
    }
    const label = stemRole ? `${track.title} — ${stemRole}`.slice(0, 200) : track.title;
    lanes.push(await buildAudioLane({ audioFilename, label, sourceTrackId: trackId, sourceRenderId, stemRole }));
  }
  return lanes;
}

async function buildAudioLane({ audioFilename, label, sourceTrackId, sourceRenderId, stemRole }) {
  const path = await resolveDawAudio(audioFilename);
  const inputOptions = dawAudioInputOptions(audioFilename);
  const stream = await probeFirstAudioStream(path, { inputOptions });
  const durationSec = stream.present && (stream.endSec ?? await probeVideoDuration(path, { inputOptions }));
  if (!(durationSec > 0 && durationSec <= DAW_MAX_SECONDS)) {
    throw new ServerError('Cannot read a supported duration from the DAW source', { status: 422, code: 'AUDIO_DURATION' });
  }
  return {
    id: `lane-${randomUUID()}`, name: label, kind: 'audio',
    clips: [{ id: `clip-${randomUUID()}`, label, audioFilename, sourceTrackId,
      sourceRenderId, stemRole, startSec: 0, durationSec, outSec: durationSec }],
  };
}

export async function importDawTrack(id, { laneId, ...input }) {
  const lanes = await buildTrackLanes(input);
  if (!laneId) return patchDawSession(id, (session) => ({ lanes: [...session.lanes, ...lanes] }));
  return patchDawSession(id, (session) => {
    if (!session.lanes.some((lane) => lane.id === laneId)) {
      throw new ServerError('DAW lane not found', { status: 404, code: 'NOT_FOUND' });
    }
    return { lanes: session.lanes.map((lane) => (lane.id === laneId ? { ...lane, clips: lanes[0].clips } : lane)) };
  });
}
