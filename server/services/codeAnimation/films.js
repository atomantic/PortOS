/**
 * Machine-local Production film adapter. Explicit actions only; no provider calls.
 *
 * Storage: `db-primary` (`kind: 'film'` rows in `code_animation_projects`) — machine-local, never
 * federated; absent `kind` reads as `package`, so no rewrite or seed. Row locks serialize film updates.
 * Storage: `file-primary` (`data/code-animation/films/<projectId>/src/`) — operator-authored source,
 * backed up; `manifest.json`/`song.json` are derived, and the anchored `renders/` backup filter excludes
 * regenerable frames, videos, cuts and logs (accepted finals are copied into `data/videos/`).
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PATHS } from '../../lib/paths.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { makePathResolver } from '../../lib/pathSafety.js';
import { UPLOAD_AUDIO_EXTENSIONS } from '../../lib/mimeTypes.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { createFilmSchema, patchFilmSchema, filmAudioSchema } from '../../lib/codeAnimation/films.js';
import { blenderRefusal, assertInsideWithoutSymlinks } from '../film/workspace.js';
import { emitCodeAnimationChanged, emitCodeAnimationFilm } from './events.js';
import * as store from './projectStore.js';
import { codeAnimationAudioUrl } from './audioUrl.js';

const audioIn = (source, filename) => makePathResolver(() => source === 'upload' ? PATHS.uploads : PATHS.music,
  { extensions: UPLOAD_AUDIO_EXTENSIONS })(filename);
const queueAudio = createKeyCachedQueue();

export async function requireFilmProject(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw blenderRefusal('Invalid project id', 'VALIDATION_ERROR');
  const project = await store.getProjectRecord(id);
  if (!project || project.kind !== 'film') throw blenderRefusal('Film project not found', 'NOT_FOUND', 404);
  return project;
}

export async function createFilmProject(input) {
  const { title, timeline } = validateRequest(createFilmSchema, input);
  const project = await store.createProjectRecord(randomUUID(), { kind: 'film', title,
    film: { ...normalizeBlenderRecord({ settings: { fps: timeline.fps } }), timeline, audio: { filename: null } } });
  emitCodeAnimationChanged(project.id);
  return project;
}

export async function patchFilmProject(id, input) {
  const patch = validateRequest(patchFilmSchema, input);
  const mutate = patch.timeline ? mutateFilmWithSong : store.mutateFilmProject;
  const project = await mutate(id, current => {
    if (patch.timeline && current.film.audio?.filename) throw blenderRefusal('Remove the soundtrack before changing the timeline; audio sets its length', 'FILM_AUDIO_TIMELINE', 409);
    return { ...(patch.title ? { title: patch.title } : {}), film: { ...current.film,
      ...(patch.timeline ? { timeline: patch.timeline, settings: { ...current.film.settings, fps: patch.timeline.fps } } : {}) } };
  });
  emitCodeAnimationChanged(id);
  emitCodeAnimationFilm(id, { kind: 'state' });
  return project;
}


/** Playback entries explicitly owned by this Production Film, newest first. */
export async function listFilmVideoHistory(id) {
  await requireFilmProject(id);
  const [{ readHistorySnapshot }, { isFilmBundleAssetName }] = await Promise.all([
    import('../videoGen/history.js'), import('../writersRoom/filmBundleArchive.js'),
  ]);
  return (await readHistorySnapshot()).filter(row => row?.codeAnimation?.kind === 'film' && row.codeAnimation.projectId === id
    && isFilmBundleAssetName('videos', row.filename)).map(row => ({ id: row.id, filename: row.filename,
    path: `/data/videos/${encodeURIComponent(row.filename)}`, createdAt: row.createdAt || null, prompt: typeof row.prompt === 'string' ? row.prompt : '' }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Explicit user trust changes only the local execution boundary; it starts no job. */
export async function trustImportedFilmSource(id) {
  const project = await store.mutateFilmProject(id, current => {
    if (current.film?.importedCodeInert !== true || !current.bundleImport?.archiveSha256) {
      throw blenderRefusal('This film has no inert imported source to trust', 'FILM_SOURCE_NOT_INERT', 409);
    }
    const { importedCodeInert: _inert, ...film } = current.film;
    return { film, bundleImport: { ...current.bundleImport, trustedAt: new Date().toISOString() } };
  });
  emitCodeAnimationChanged(id);
  emitCodeAnimationFilm(id, { kind: 'state' });
  return project;
}

/** Attaching a track explicitly analyzes it locally before committing the new timeline. */
export async function attachFilmAudio(id, input) {
  const attachment = validateRequest(filmAudioSchema, input);
  return queueAudio(id, async () => {
    await requireFilmProject(id);
    let audio = { filename: null };
    let analysis = null;
    if (attachment.source !== 'none') {
      let filename = attachment.filename;
      if (attachment.source === 'track') {
        const { getTrack } = await import('../tracks/index.js');
        const track = await getTrack(attachment.trackId);
        if (!track || track.deletedAt) throw blenderRefusal('Track not found', 'NOT_FOUND', 404);
        filename = track.audioFilename;
      }
      const absolute = filename && audioIn(attachment.source, filename);
      if (!absolute) throw blenderRefusal('Audio file not found', 'AUDIO_MISSING', 404);
      const { analyzeAudioFile } = await import('../musicVideo/audioAnalysis.js');
      analysis = await analyzeAudioFile(absolute);
      if (!analysis || !Number.isFinite(analysis.durationSec) || analysis.durationSec < 1 || analysis.durationSec > 3600) {
        throw blenderRefusal('Audio analysis must produce a duration between 1 and 3,600 seconds', 'ANALYZE_FAILED', 422);
      }
      audio = { filename, source: attachment.source };
    }
    const project = await mutateFilmWithSong(id, current => ({ film: { ...current.film, audio, analysis,
      timeline: { ...current.film.timeline, ...(analysis ? { durationSec: analysis.durationSec } : {}) } } }));
    emitCodeAnimationChanged(id);
    emitCodeAnimationFilm(id, { kind: 'state' });
    return project;
  });
}

export async function codeAnimationFilmOwner(id) {
  await requireFilmProject(id);
  return {
    kind: 'code-animation', id,
    workspaceDir: join(PATHS.data, 'code-animation', 'films', id),
    workspaceLabel: `data/code-animation/films/${id}`,
    async timeline() {
      const { film } = await requireFilmProject(id);
      return { ...film.timeline, fps: normalizeBlenderRecord(film).settings.fps };
    },
    async readRecord() { return (await requireFilmProject(id)).film; },
    async writeRecord(change) {
      const project = await store.mutateFilmProject(id, current => {
        const film = { ...current.film, ...change(normalizeBlenderRecord(current.film)) };
        film.timeline = { ...film.timeline, fps: film.settings.fps };
        return { film };
      });
      emitCodeAnimationChanged(id);
      return project.film;
    },
    async song() { return filmSong(await requireFilmProject(id)); },
    emit(event) { emitCodeAnimationFilm(id, event); },
  };
}

/** Public film state and accepted-output freshness share the same render snapshot. */
export async function getFilmState(owner) {
  const { getBlenderState } = await import('../film/state.js');
  const { blenderFinalsSignature } = await import('../film/renderIndex.js');
  const project = await requireFilmProject(owner.id);
  const state = await getBlenderState(owner);
  const audio = project.film.audio;
  const shots = state.manifest?.shots || [];
  const finalStale = project.acceptedOutput ? !shots.length || !!state.manifest?.problems.length
    || shots.some(shot => !state.renders[shot.id]?.final?.complete || state.renders[shot.id].final.stale)
    || project.acceptedOutput.signature !== blenderFinalsSignature(shots, state.renders) : null;
  return { ...state, finalStale, timeline: project.film.timeline, audio,
    audioUrl: codeAnimationAudioUrl(audio?.source, audio?.filename),
    acceptedOutput: project.acceptedOutput || null };
}

function filmSong(project) {
  const { film } = project;
  if (!film.audio?.filename) return null;
  const master = audioIn(film.audio.source, film.audio.filename);
  if (!master) throw blenderRefusal('Attached audio file is missing; attach it again or remove the soundtrack', 'AUDIO_MISSING', 404);
  return { projectId: project.id, title: project.title, durationSec: film.timeline.durationSec, fps: film.settings.fps,
    audio: { master, vocalStem: null }, analysis: film.analysis, lyrics: { cues: [], markers: [] } };
}

/** Bind all readers to one persisted revision for assembly and final publication checks. */
export function filmSnapshotOwner(owner, project) {
  return { ...owner, readRecord: async () => project.film,
    timeline: async () => ({ ...project.film.timeline, fps: project.film.settings.fps }),
    song: async () => filmSong(project) };
}

/** Write derived Python context before committing a timeline or soundtrack change. */
async function mutateFilmWithSong(id, change) {
  const owner = await codeAnimationFilmOwner(id);
  const { writeBlenderSong } = await import('../film/song.js');
  await assertInsideWithoutSymlinks(owner.workspaceDir, join(owner.workspaceDir, 'song.json'));
  let wroteSong = false;
  try {
    return await store.mutateFilmProject(id, async current => {
      const patch = await change(current);
      const candidate = { ...current, ...patch };
      await writeBlenderSong(filmSnapshotOwner(owner, candidate), candidate.film.settings);
      wroteSong = true;
      return patch;
    });
  } catch (error) {
    // song.json is derived context; restore it if the database could not commit.
    if (wroteSong) {
      try {
        await writeBlenderSong(owner, (await requireFilmProject(id)).film.settings);
      } catch (rollbackError) {
        console.error(`❌ Film ${id.slice(0, 8)} song.json rollback failed: ${rollbackError?.message || rollbackError}`);
      }
    }
    throw error;
  }
}
