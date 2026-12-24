/**
 * Build the sound a Follow shots track plays (#25765): the source's pieces laid along the current shots as one WAV the length
 * of the film, in the music folder under a name taken from the source and the layout, so an unchanged edit reuses its file.
 *
 * The file name is not saved with the draft: rehearsal and the cut both ask here, so neither can play a build of an older edit.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { pcmToWavBuffer } from '../../../lib/chiptuneRender.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { PATHS, ensureDir, renameGuarded, rmGuarded } from '../../../lib/fileUtils.js';
import { filmScript, stableFilmShotIds } from '../../../lib/film/filmScript.js';
import { soundtrackTrackKey } from '../../../lib/film/soundtrack/cues.js';
import { followShotsLayout, followShotsPieces, followShotsTrack } from '../../../lib/film/soundtrack/followShots.js';
import { FOLLOW_SHOTS_FILE_PREFIX, isFollowShotsFile } from '../../../lib/musicFilename.js';
import { createSingleFlight } from '../../../lib/singleFlight.js';
import { getWork, readDraftFile } from '../workManifest.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';

// Part of every name: raise it when the same layout must sound different.
const BUILD_VERSION = 1;
const SAMPLE_RATE = 48_000;
const FRAME_BYTES = 4; // 16-bit stereo
const WAV_HEADER_BYTES = 44;
const WAV_BYTES_MAX = 0xffff_ffff - WAV_HEADER_BYTES;
const FADE_FRAMES = Math.round(0.03 * SAMPLE_RATE);
const COPY_FRAMES = 1 << 18;
const DECODE_TIMEOUT_MS = 10 * 60_000;
const STAGE_PREFIX = '.film-follow-';
const UNUSED_MS = 3 * 24 * 60 * 60_000;

const refuse = (message, code, status = 422) => new ServerError(message, { status, code });
const failed = (track, reason) => refuse(`Could not build the sound that follows the shots from ${track.label || track.filename}: ${reason}`, 'FILM_FOLLOW_SHOTS_BUILD');
const frames = (sec) => Math.round(sec * SAMPLE_RATE);
// One build at a time: each holds a decoder and a film-length file, and a burst of edits asks for many layouts.
const builds = createSingleFlight({ exclusive: true });

// Frames past the end of the file read as silence.
async function readFrames(handle, at, count, headerBytes = 0) {
  const pcm = new Int16Array(count * 2);
  const bytes = Buffer.from(pcm.buffer);
  let read = 0;
  while (read < bytes.length) {
    const { bytesRead } = await handle.read(bytes, read, bytes.length - read, headerBytes + at * FRAME_BYTES + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return pcm;
}

async function writeFrames(handle, at, pcm) {
  const bytes = Buffer.from(pcm.buffer);
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, WAV_HEADER_BYTES + at * FRAME_BYTES + written);
    written += bytesWritten;
  }
}

const faded = (pcm, gain) => {
  const count = pcm.length / 2;
  return pcm.map((sample, index) => Math.round(sample * gain((Math.floor(index / 2) + 0.5) / count)));
};

/**
 * Write the parts into the WAV. Each join is a 30 ms equal-power crossfade that ends exactly at the incoming shot's cut: the sound
 * before the part's start fades in under the outgoing part's last 30 ms, so every part is at full level, unshifted, from its cut on.
 */
async function assemble(source, out, { durationSec, parts }) {
  const total = frames(durationSec);
  const header = pcmToWavBuffer([[], []], { sampleRate: SAMPLE_RATE });
  header.writeUInt32LE(36 + total * FRAME_BYTES, 4);
  header.writeUInt32LE(total * FRAME_BYTES, 40);
  await out.write(header, 0, header.length, 0);
  await out.truncate(WAV_HEADER_BYTES + total * FRAME_BYTES);
  for (const part of parts) {
    const at = frames(part.atSec);
    const from = frames(part.inSec);
    const count = Math.min(frames(part.atSec + part.durationSec), total) - at;
    const lead = Math.min(FADE_FRAMES, from, at);
    if (lead > 0) {
      const incoming = faded(await readFrames(source, from - lead, lead), (t) => Math.sin(t * Math.PI / 2));
      const outgoing = await readFrames(out, at - lead, lead, WAV_HEADER_BYTES);
      await writeFrames(out, at - lead, incoming.map((sample, index) => Math.max(-32_768, Math.min(32_767, sample + outgoing[index]))));
    }
    const tail = Math.min(FADE_FRAMES, count);
    for (let done = 0; done < count - tail; done += COPY_FRAMES) {
      await writeFrames(out, at + done, await readFrames(source, from + done, Math.min(COPY_FRAMES, count - tail - done)));
    }
    if (tail > 0) await writeFrames(out, at + count - tail, faded(await readFrames(source, from + count - tail, tail), (t) => Math.cos(t * Math.PI / 2)));
  }
}

async function build(track, layout, filename) {
  const bin = requireFfmpeg(await findFfmpeg());
  await ensureDir(PATHS.music);
  const stage = await mkdtemp(join(PATHS.music, STAGE_PREFIX));
  const handles = [];
  try {
    const decoded = join(stage, 'source.pcm');
    const result = await runFfmpegProcess({ bin, timeoutMs: DECODE_TIMEOUT_MS, args: [
      '-v', 'error', '-i', join(PATHS.music, track.filename), '-map', '0:a:0', '-t', String(Math.max(0.001, ...layout.parts.map((part) => part.inSec + part.durationSec))),
      '-ac', '2', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-y', decoded,
    ] });
    if (!result.ok) {
      console.warn(`⚠️ Film: ${track.filename} did not decode for Follow shots: ${result.reason}`);
      throw failed(track, 'FFmpeg could not read its audio. Upload it again or choose another file.');
    }
    const staged = join(stage, filename);
    handles.push(await open(decoded, 'r'), await open(staged, 'wx+'));
    await assemble(handles[0], handles[1], layout);
    await Promise.all(handles.splice(0).map((handle) => handle.close()));
    // The rename publishes the file; a backup cut must not capture the folder halfway through it.
    await withBackupAssetPublication(() => renameGuarded(staged, join(PATHS.music, filename)));
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
    await rmGuarded(stage, { recursive: true, force: true });
  }
  console.log(`🎬 Film: built ${filename} from ${layout.parts.length} parts`);
  pruneFollowShotsFiles(filename).catch((error) => console.warn(`⚠️ Film: unused Follow shots files not removed: ${error.message}`));
}

/** Remove built files that no Video Timeline uses and nothing has asked for in three days, and the leftovers of a stopped build. */
export async function pruneFollowShotsFiles(keep, now = Date.now()) {
  const [{ listProjects }, { deleteMusicTrack }] = await Promise.all([import('../../videoTimeline/local.js'), import('../../pipeline/musicLibrary.js')]);
  const old = async (name) => (await stat(join(PATHS.music, name)).catch(() => null))?.mtimeMs < now - UNUSED_MS;
  const names = await readdir(PATHS.music);
  for (const name of names.filter((item) => item.startsWith(STAGE_PREFIX))) {
    if (await old(name)) await rmGuarded(join(PATHS.music, name), { recursive: true, force: true });
  }
  const used = new Set((await listProjects()).flatMap((project) => project.audio?.tracks ?? []).map((track) => track.assetFile));
  for (const name of names.filter((item) => isFollowShotsFile(item) && item !== keep && !used.has(item))) {
    // Checked again right before the delete: a rehearsal or cut may have asked for the file meanwhile.
    if (await old(name)) await deleteMusicTrack(name);
  }
}

/** The built file for one track's layout, building it when this source and layout have none yet. */
async function builtFile(track, layout) {
  const source = await stat(join(PATHS.music, track.filename)).catch(() => null);
  if (!source?.isFile()) throw failed(track, 'the audio file is not on this machine. Replace or remove it.');
  if (frames(layout.durationSec) * FRAME_BYTES > WAV_BYTES_MAX) throw failed(track, 'the film is too long for one sound file.');
  const key = JSON.stringify([BUILD_VERSION, track.filename, source.size, source.mtimeMs, layout.durationSec, layout.parts]);
  const filename = `${FOLLOW_SHOTS_FILE_PREFIX}${createHash('sha256').update(key).digest('hex').slice(0, 32)}.wav`;
  await builds.run(filename, async () => {
    const path = join(PATHS.music, filename);
    // A fresh time keeps a file in use from being pruned.
    if ((await stat(path).catch(() => null))?.isFile()) await utimes(path, new Date(), new Date());
    else await build(track, layout, filename);
  });
  return filename;
}

const layoutOf = (draft, plan, track) => followShotsLayout(plan, draft.finishing, track.followShots);

/** The draft's tracks as the cut plays them: a followed track is its built file. A failed build throws, so an older layout never plays. */
export async function playedSoundtrack(draft, body) {
  const plan = filmScript(body);
  const tracks = [];
  for (const track of draft.soundtrack?.tracks ?? []) {
    // A silent track needs no file, and must not stop a cut it is not heard in.
    const heard = track.followShots && !track.muted && track.gain > 0;
    tracks.push(heard ? followShotsTrack(track, await builtFile(track, layoutOf(draft, plan, track))) : track);
  }
  return tracks;
}

/**
 * Build what rehearsal plays for one saved version: `{ tracks: [{ key, source, layout, filename | error }] }`. The source
 * and layout come back so the editor can tell a build of what is on screen from one of an earlier save.
 */
export async function buildFollowShots(workId, draftId) {
  const draft = (await getWork(workId)).drafts.find((item) => item.id === draftId);
  if (!draft) throw refuse('Draft version not found', 'NOT_FOUND', 404);
  const followed = (draft.soundtrack?.tracks ?? []).filter((track) => track.followShots);
  if (!followed.length) return { tracks: [] };
  const plan = filmScript(await readDraftFile(workId, draftId));
  const tracks = [];
  for (const track of followed) {
    const layout = layoutOf(draft, plan, track);
    const outcome = await builtFile(track, layout).then((filename) => ({ filename }), (error) => {
      // An expected refusal is that track's message; anything else is a fault.
      if (!(error instanceof ServerError)) throw error;
      return { error: error.message };
    });
    tracks.push({ key: soundtrackTrackKey(track), source: track.filename, layout, ...outcome });
  }
  return { tracks };
}

/** Start building after a save. Rehearsal and the cut ask again and report a failure; here it is only logged. */
export function rebuildFollowShots(workId, draftId) {
  buildFollowShots(workId, draftId).then(({ tracks }) => {
    for (const { key, error } of tracks) if (error) console.log(`⏭️ Film: ${key} track not built after a save: ${error}`);
  }).catch((error) => console.warn(`⚠️ Film: Follow shots build failed after a save: ${error.message}`));
}

/** Read the pieces of every track whose Follow shots was just turned on from the version's saved shots. */
export async function readFollowPieces(workId, draft, tracks) {
  const starting = (audio) => audio.followShots && !audio.followShots.pieces;
  if (!tracks.some((track) => [track, ...(track.takes ?? [])].some(starting))) return tracks;
  const plan = filmScript(await readDraftFile(workId, draft.id));
  if (plan.issues.length) throw refuse(plan.issues[0], 'FILM_FOLLOW_SHOTS');
  const stable = stableFilmShotIds(plan.scenes);
  // An unmarked shot is known only by its position, so its piece would follow whatever shot takes that position.
  const unmarked = plan.scenes.filter((shot) => !stable.has(shot.sceneId)).length;
  if (!plan.scenes.length || unmarked) {
    throw refuse(unmarked ? `Give every shot a [[SHOT]] note before a track can follow them (${unmarked} without one).` : 'Add timed shots before a track can follow them.', 'FILM_FOLLOW_SHOTS');
  }
  const read = async (audio, { offsetSec, endSec }) => {
    if (!starting(audio)) return audio;
    const length = await probeVideoDuration(join(PATHS.music, audio.filename));
    return { ...audio, followShots: { pieces: followShotsPieces(plan, draft.finishing, { offsetSec, sourceSec: Math.min(length ?? Infinity, endSec ?? Infinity) }) } };
  };
  return Promise.all(tracks.map(async (track) => ({
    ...await read(track, track), ...(track.takes ? { takes: await Promise.all(track.takes.map((take) => read(take, track))) } : {}),
  })));
}
