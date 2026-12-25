/** Initialize each music track's DAW project once, without altering the original track or take. */
import { createHash, randomUUID } from 'node:crypto';
import { DAW_CODE_SOURCE_MAX, DAW_SUPERCOLLIDER_SOURCE_MAX, DAW_SYNTH_SOURCE_MAX } from '../../lib/daw/dawLimits.js';
import { ServerError } from '../../lib/errorHandler.js';
import { listCodeSongs, newestCodeTake } from '../tracks/codeSongs.js';
import { listTracks } from '../tracks/index.js';
import { requireTrack } from '../tracks/requireTrack.js';
import { createDawSessionIfAbsent, patchDawSession, prepareDawSessionsBackend } from './index.js';
import { buildTrackLanes } from './importTrack.js';
import { buildSession } from './logic.js';

function stableProjectId(trackId) {
  const hash = createHash('sha256').update(`daw-library-project\0${trackId}`).digest('hex');
  return `daw-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

const literalBpm = (source) => {
  const match = /\bbpm\s*:\s*(\d+(?:\.\d+)?)/.exec(source ?? '');
  const bpm = match ? Number(match[1]) : NaN;
  return Number.isFinite(bpm) && bpm >= 30 && bpm <= 300 ? bpm : null;
};

const literalBars = (source) => {
  const match = /\bbars\s*:\s*(\d+)/.exec(source ?? '');
  const bars = match ? Number(match[1]) : NaN;
  return Number.isInteger(bars) && bars >= 1 && bars <= 2048 ? bars : null;
};

const normalizeCodeLang = (language) => (language === 'walzer' ? 'synth' : language || '');

export async function listDawProjects() {
  const store = await prepareDawSessionsBackend();
  const [tracks, projects] = await Promise.all([
    listTracks(),
    store.listSummaries({ includeDeleted: true }),
  ]);
  const known = new Set(projects.map(({ id }) => id));
  const sessions = projects.flatMap(({ deleted, ...summary }) => (deleted ? [] : [summary]));
  const codeByTrack = new Map(listCodeSongs(tracks).map(({ trackId, language }) => [trackId, normalizeCodeLang(language)]));
  const library = tracks.flatMap((track) => {
    if (known.has(stableProjectId(track.id))) return [];
    const language = codeByTrack.get(track.id) || undefined;
    return [{
      trackId: track.id,
      title: track.title,
      ...(track.artist ? { artist: track.artist } : {}),
      ...(language ? { language } : {}),
      ...(track.engine ? { engine: track.engine } : {}),
      ...(track.durationSec ? { durationSec: track.durationSec } : {}),
      ...(track.audioFilename ? { audioFilename: track.audioFilename } : {}),
      renderCount: Array.isArray(track.renders) ? track.renders.length : 0,
      updatedAt: track.updatedAt || track.createdAt,
    }];
  });
  return { sessions, library };
}

function live(record) {
  if (!record || record.deleted) {
    throw new ServerError('This DAW project was deleted. The original track is unchanged.', { status: 409, code: 'DAW_PROJECT_DELETED' });
  }
  return record;
}

async function tryAudioLane(input, fallbackName) {
  try {
    const [lane] = await buildTrackLanes(input);
    return lane;
  } catch (err) {
    if (err?.code === 'AUDIO_MISSING') {
      return { id: `lane-${randomUUID()}`, name: fallbackName.slice(0, 200), kind: 'audio', clips: [] };
    }
    throw err;
  }
}

async function upgradeLegacyTrackProject(existing, trackId) {
  if (existing.importedCodeInert || existing.lanes.length !== 1) return existing;
  const [lane] = existing.lanes;
  if (lane.clips.length !== 1 || lane.clips[0].sourceTrackId !== trackId) return existing;
  // Earlier opens stuffed the baked WAV onto a PortOS Synth lane, blocking live multi-track compilation.
  if (lane.kind === 'synth' && lane.synthSource?.trim()) {
    return patchDawSession(existing.id, (current) => ({
      lanes: current.lanes.map((item) => (item.id === lane.id ? { ...item, clips: [] } : item)),
    }));
  }
  // Earlier opens dropped Tone.js and Strudel source code and left a plain audio lane.
  if (lane.kind === 'audio' && !lane.codeSource) {
    const track = await requireTrack(trackId).catch(() => null);
    if (!track) return existing;
    const renderId = lane.clips[0].sourceRenderId;
    const take = (renderId && track.renders.find((render) => render.id === renderId))
      || (track.audioFilename && track.renders.findLast((render) => render.audioFilename === track.audioFilename))
      || newestCodeTake(track);
    const { language, source } = take?.codeProvenance ?? {};
    if ((language === 'tonejs' || language === 'strudel') && source?.trim() && source.length <= DAW_CODE_SOURCE_MAX) {
      return patchDawSession(existing.id, (current) => ({
        lanes: current.lanes.map((item) => (item.id === lane.id ? { ...item, kind: language, codeSource: source } : item)),
      }));
    }
  }
  return existing;
}

export async function openTrackProject(trackId, { renderId } = {}) {
  const store = await prepareDawSessionsBackend();
  const id = stableProjectId(trackId);
  const existing = await store.get(id, { includeDeleted: true });
  if (existing) {
    const record = live(existing);
    return upgradeLegacyTrackProject(record, trackId);
  }

  const track = await requireTrack(trackId);
  const explicit = renderId ? track.renders.find((render) => render.id === renderId) : null;
  if (renderId && !explicit) throw new ServerError('Track take not found', { status: 404, code: 'NOT_FOUND' });
  const active = track.audioFilename && track.renders.findLast((take) => take.audioFilename === track.audioFilename);
  const take = explicit || (active?.codeProvenance?.source ? active : (track.audioFilename ? active : newestCodeTake(track))) || newestCodeTake(track);
  const { language, source, settings } = take?.codeProvenance ?? {};
  const hasAudio = Boolean(take?.audioFilename || track.audioFilename);

  let lanes = [];
  let bpm = Number.isFinite(settings?.tempoBpm) && settings.tempoBpm >= 30 && settings.tempoBpm <= 300 ? settings.tempoBpm : null;
  let bars = null;

  if ((language === 'synth' || language === 'walzer') && source?.trim() && source.length <= DAW_SYNTH_SOURCE_MAX) {
    // PortOS Synth compiles live in the browser sandbox into its full set of tracks; never collapse it to one audio layer.
    lanes = [{ id: `lane-${randomUUID()}`, name: track.title.slice(0, 200), kind: 'synth', clips: [], synthSource: source }];
    bpm = bpm ?? literalBpm(source) ?? 120;
    const durationSec = take?.durationSec ?? track.durationSec ?? 0;
    bars = literalBars(source) ?? (durationSec > 0 ? Math.min(2048, Math.max(1, Math.ceil(durationSec * bpm / 240))) : 8);
  } else if (language === 'supercollider' && source?.trim() && source.length <= DAW_SUPERCOLLIDER_SOURCE_MAX) {
    const lane = hasAudio
      ? await tryAudioLane({ trackId, ...(take?.id && { renderId: take.id }) }, track.title)
      : { id: `lane-${randomUUID()}`, name: track.title.slice(0, 200), kind: 'supercollider', clips: [] };
    Object.assign(lane, { kind: 'supercollider', scSource: source });
    lanes = [lane];
    bpm = bpm ?? 120;
    const durationSec = lane.clips[0]?.durationSec ?? take?.durationSec ?? track.durationSec ?? 0;
    bars = durationSec > 0 ? Math.min(2048, Math.max(1, Math.ceil(durationSec * bpm / 240))) : 8;
  } else if ((language === 'tonejs' || language === 'strudel') && source?.trim() && source.length <= DAW_CODE_SOURCE_MAX) {
    const lane = hasAudio
      ? await tryAudioLane({ trackId, ...(take?.id && { renderId: take.id }) }, track.title)
      : { id: `lane-${randomUUID()}`, name: track.title.slice(0, 200), kind: language, clips: [] };
    Object.assign(lane, { kind: language, codeSource: source });
    lanes = [lane];
    bpm = bpm ?? 120;
    const durationSec = lane.clips[0]?.durationSec ?? take?.durationSec ?? track.durationSec ?? 0;
    bars = durationSec > 0 ? Math.min(2048, Math.max(1, Math.ceil(durationSec * bpm / 240))) : 8;
  } else if (hasAudio) {
    lanes = await buildTrackLanes({ trackId, ...(take?.id && { renderId: take.id }) });
    bpm = bpm ?? 120;
    bars = Math.min(2048, Math.max(1, Math.ceil(lanes[0].clips[0].durationSec * bpm / 240)));
  } else {
    bpm = bpm ?? 120;
    bars = 8;
  }

  const record = buildSession({ title: track.title, trackId, bpm, bars, lanes }, { id, now: new Date().toISOString() });
  return live(await createDawSessionIfAbsent(record));
}
