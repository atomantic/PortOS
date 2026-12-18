/** Initialize each music track's DAW project once, without altering the original track or take. */
import { createHash } from 'node:crypto';
import { DAW_SUPERCOLLIDER_SOURCE_MAX, DAW_SYNTH_SOURCE_MAX } from '../../lib/daw/dawLimits.js';
import { ServerError } from '../../lib/errorHandler.js';
import { listCodeSongs, newestCodeTake } from '../tracks/codeSongs.js';
import { listTracks } from '../tracks/index.js';
import { requireTrack } from '../tracks/requireTrack.js';
import { prepareDawSessionsBackend } from './index.js';
import { buildTrackLanes } from './importTrack.js';
import { buildSession, sessionSummary } from './logic.js';

function stableProjectId(trackId) {
  const hash = createHash('sha256').update(`daw-library-project\0${trackId}`).digest('hex');
  return `daw-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

export async function listDawProjects() {
  const store = await prepareDawSessionsBackend();
  const [tracks, projects] = await Promise.all([listTracks(), store.list({ includeDeleted: true })]);
  const known = new Set(projects.map(({ id }) => id));
  const sessions = projects.filter(({ deleted }) => !deleted).map(sessionSummary);
  const codeByTrack = new Map(listCodeSongs(tracks).map(({ trackId, language }) => [trackId, language]));
  const library = tracks.flatMap(({ id: trackId, title, audioFilename }) => {
    const language = codeByTrack.get(trackId);
    return (!audioFilename && !language) || known.has(stableProjectId(trackId)) ? [] : [{ trackId, title, language }];
  });
  return { sessions, library };
}

function live(record) {
  if (!record || record.deleted) {
    throw new ServerError('This DAW project was deleted. The original track is unchanged.', { status: 409, code: 'DAW_PROJECT_DELETED' });
  }
  return record;
}

export async function openTrackProject(trackId) {
  const store = await prepareDawSessionsBackend();
  const id = stableProjectId(trackId);
  const existing = await store.get(id, { includeDeleted: true });
  if (existing) return live(existing);

  const track = await requireTrack(trackId);
  const active = track.audioFilename && track.renders.findLast((take) => take.audioFilename === track.audioFilename);
  const take = track.audioFilename ? active : newestCodeTake(track);
  const { language, source, settings } = take?.codeProvenance ?? {};
  // Keep the original render on the timeline. Opening a project must not run its source.
  const [lane] = await buildTrackLanes({ trackId, ...(take?.id && { renderId: take.id }) });
  if ((language === 'synth' || language === 'walzer') && source?.length <= DAW_SYNTH_SOURCE_MAX) {
    Object.assign(lane, { kind: 'synth', synthSource: source });
  } else if (language === 'supercollider' && source?.length <= DAW_SUPERCOLLIDER_SOURCE_MAX) {
    Object.assign(lane, { kind: 'supercollider', scSource: source });
  }
  const bpm = Number.isFinite(settings?.tempoBpm) && settings.tempoBpm >= 30 && settings.tempoBpm <= 300 ? settings.tempoBpm : 120;
  const bars = Math.min(2048, Math.max(1, Math.ceil(lane.clips[0].durationSec * bpm / 240)));
  const record = buildSession({ title: track.title, trackId, bpm, bars, lanes: [lane] }, { id, now: new Date().toISOString() });
  return live(await store.createIfAbsent(record));
}
