/** Render and publish queued DAW mixes, group and return stems and library takes. */
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { findFfmpeg, findFfmpegWithLimiterLatency } from '../../lib/ffmpeg/discovery.js';
import { planLoudnessMaster, reportMasteredLoudness } from '../../lib/ffmpeg/loudness.js';
import { FFMPEG_SCAN_TIMEOUT_MS, runFfmpegProcess } from '../../lib/ffmpeg/process.js';
import { filterGraphViaFile } from '../../lib/ffmpegFilterGraph.js';
import { ServerError } from '../../lib/errorHandler.js';
import { dawBounceJobSchema } from '../../lib/daw/dawValidation.js';
import { dawReverbImpulse } from '../../lib/daw/dawReturnEffects.js';
import { DAW_SAMPLE_RATE } from '../../lib/daw/dawLimits.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { planDawLaneGraph, planDawMixGraph } from '../../lib/daw/dawMixGraph.js';
import { renderDawSynthScore } from '../../lib/songSynth/songSynthLocalRenderer.js';
import { audioGenEvents } from '../audioGen/events.js';
import { dawAudioInputOptions, resolveDawAudio } from './importTrack.js';
import { buildRenderAppend, createTrack, getTrack, mutateTrackRenders } from '../tracks/index.js';
import { requireTrack } from '../tracks/requireTrack.js';
import { resolveDawBounceLanes } from './synthScores.js';
import { patchDawSession, prepareDawSessionsBackend } from './index.js';
import { musicMutationClient, withMusicMutation } from '../musicMembershipMutation.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

const active = new Map();
const floatWav = ['-c:a', 'pcm_f32le', '-rf64', 'auto'];
const formatArgs = {
  wav: ['-c:a', 'pcm_s24le', '-rf64', 'auto'],
  // Loudnorm can output frames larger than a FLAC block can hold.
  flac: ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-frame_size', '4096'],
  mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'],
};

function progress(jobId, value, message) {
  audioGenEvents.emit('progress', { generationId: jobId, progress: value, message });
}

async function syncAudio(path) {
  const file = await open(path, 'r+');
  try { await file.sync(); } finally { await file.close(); }
}

async function stageReverbInputs({ impulses, scratch, bin, signal }) {
  if (!impulses.length) return { args: [], afirOptions: undefined };
  let help = '';
  const probe = await runFfmpegProcess({
    bin, signal, args: ['-hide_banner', '-h', 'filter=afir'], timeoutMs: 5000,
    onStdout: (chunk) => { help += chunk.toString(); },
  });
  signal.throwIfAborted();
  if (!probe.ok || !/^\s+(irnorm|gtype)\s/m.test(help)) {
    throw new Error('DAW reverb bounce needs an FFmpeg build with the afir convolution filter');
  }
  const afirOptions = /^\s+irnorm\s/m.test(help) ? 'irnorm=-1' : 'gtype=none';
  const args = [];
  for (const [index, effect] of impulses.entries()) {
    signal.throwIfAborted();
    const [left, right] = dawReverbImpulse(effect, DAW_SAMPLE_RATE);
    const bytes = Buffer.alloc(left.length * 8);
    for (let frame = 0; frame < left.length; frame += 1) {
      bytes.writeFloatLE(left[frame], frame * 8);
      bytes.writeFloatLE(right[frame], frame * 8 + 4);
    }
    const filename = `return${index}.f32`;
    await writeFile(join(scratch, filename), bytes, { signal });
    args.push('-f', 'f32le', '-ar', String(DAW_SAMPLE_RATE), '-ac', '2', '-i', filename);
  }
  return { args, afirOptions };
}

async function publishTrack(options, audioFilename, durationSec, songTrackId) {
  const take = { audioFilename, durationSec: Math.max(1, Math.round(durationSec)), engine: 'daw-bounce', source: 'daw-bounce' };
  let render;
  const append = (current) => {
    const result = buildRenderAppend(current, take);
    render = result.render;
    return result.renders;
  };
  if (options.createTrackTitle) {
    // The new track is the same song, so it keeps the song's words and credit. Album order stays the user's choice.
    const song = songTrackId ? await getTrack(songTrackId) : null;
    const { artist, artistId, lyrics, prompt, concept } = song ?? {};
    const track = await createTrack({ ...take, artist, artistId, lyrics, prompt, concept, title: options.createTrackTitle, renders: append(null) });
    return { trackId: track.id, renderId: render.id };
  }
  if (options.saveToTrackId) {
    const track = await mutateTrackRenders(options.saveToTrackId, (current) => ({ renders: append(current), patch: { ...take, modelId: '' } }));
    if (!track) throw new ServerError('Output track no longer exists', { status: 404, code: 'NOT_FOUND' });
    return { trackId: track.id, renderId: render.id };
  }
  return {};
}

async function publishBounce({ scratch, outputs, options, job, jobId, sessionId, songTrackId, durationSec, range, lanes }) {
  for (const output of outputs) await syncAudio(join(scratch, output.path));
  return withBackupAssetPublication(async () => {
    job.controller.signal.throwIfAborted();
    job.committing = true;
    const published = [];
    try {
      for (const output of outputs) {
        const path = join(PATHS.music, output.audioFilename);
        // Link publishes complete bytes without replacing any existing name.
        await link(join(scratch, output.path), path);
        published.push(path);
      }
      await syncDirectory(PATHS.music);
    } catch (error) {
      await Promise.all(published.map((path) => rm(path, { force: true })));
      throw error;
    }
    // Keep complete files if a commit fails ambiguously: a committed row must
    // never point to audio removed by recovery. The track and session history
    // share the music transaction on PostgreSQL.
    if (sessionId) await prepareDawSessionsBackend();
    return withMusicMutation(async () => {
      const trackFields = await publishTrack(options, outputs[0].audioFilename, durationSec, songTrackId);
      if (sessionId) {
        const entry = { id: jobId, audioFilename: outputs[0].audioFilename, durationSec, format: options.format, scope: options.scope,
          range, laneIds: lanes.map(lane => lane.id), createdAt: new Date().toISOString(), ...trackFields,
          stems: outputs.slice(1).map(({ path: _path, ...stem }) => stem) };
        await patchDawSession(sessionId, current => {
          const bounces = current.bounces ?? [];
          if (bounces.length >= 512) throw new ServerError('This session has reached its bounce history limit', { status: 409, code: 'DAW_BOUNCE_HISTORY_FULL' });
          if (bounces.some(item => item.id === jobId)) throw new ServerError('DAW bounce already exists', { status: 409, code: 'DAW_BOUNCE_CONFLICT' });
          // A loop range is a fragment: it does not become the project's song.
          return { bounces: [...bounces, entry], ...(trackFields.trackId && !options.range ? { trackId: trackFields.trackId } : {}) };
        }, { client: musicMutationClient() });
      }
      return trackFields;
    });
  });
}

async function renderBounce({ jobId, job, session, options, sessionId }) {
  const signal = job.controller.signal;
  const { lanes, synthLanes } = resolveDawBounceLanes(session, options);
  if (!lanes.length) throw new ServerError('No audible DAW lanes selected', { status: 422, code: 'DAW_NO_AUDIO' });
  if (options.saveToTrackId) await requireTrack(options.saveToTrackId);
  const bin = await (session.master.limiterTruePeak ? findFfmpegWithLimiterLatency() : findFfmpeg());
  if (!bin) {
    requireFfmpeg(await findFfmpeg());
    throw new Error('The installed FFmpeg is too old for the true-peak limiter. Update FFmpeg (on a Mac: Settings → Software, in the Homebrew list), then bounce again.');
  }
  signal.throwIfAborted();
  await mkdir(PATHS.music, { recursive: true });
  const scratch = await mkdtemp(join(PATHS.music, '.daw-'));
  try {
    const run = (input) => runFfmpegProcess({
      ...input, bin, cwd: scratch, signal, timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
      args: ['-nostdin', '-progress', 'pipe:1', ...input.args],
      onStdout: () => audioGenEvents.emit('activity', { generationId: jobId }),
    });
    const encode = async (args) => {
      signal.throwIfAborted();
      const planned = await filterGraphViaFile(bin, args, join(scratch, 'graph.txt'));
      const result = await run({ args: ['-hide_banner', '-loglevel', 'error', '-xerror', ...planned.args] });
      signal.throwIfAborted();
      if (!result.ok) throw new Error(`DAW audio encoding failed: ${result.reason}`);
    };
    const staged = new Map();
    const mixInputs = [];
    const renderedLanes = [];
    for (const [index, lane] of lanes.entries()) {
      signal.throwIfAborted();
      progress(jobId, 0.65 * index / lanes.length, `Rendering lane ${index + 1} of ${lanes.length}`);
      let clips = lane.clips;
      const synthEntry = synthLanes.get(lane.id);
      const synthPath = synthEntry ? `synth${index}.wav` : null;
      if (synthPath) {
        // The lane's compiled score, never source the server would run. A
        // range ends the render a second past its end, so the render's closing
        // fade stays outside the export.
        const { durationSeconds } = await renderDawSynthScore({
          score: synthEntry.score, source: lane.synthSource,
          levels: synthEntry.levels, intensity: synthEntry.intensity,
          maxSeconds: options.range ? options.range.endSec + 1 : undefined, outputPath: join(scratch, synthPath),
        }, { signal, onProgress: () => audioGenEvents.emit('activity', { generationId: jobId }) }).catch((error) => {
          if (signal.aborted) throw error;
          throw new Error(`Synth lane "${lane.name}": ${error.message}`);
        });
        clips = [{ audioFilename: synthPath, startSec: 0, inSec: 0, outSec: durationSeconds, durationSec: durationSeconds, gainDb: 0, playbackRate: 1 }];
      }
      const renderedLane = { ...lane, clips };
      const plan = planDawLaneGraph(renderedLane);
      const inputs = [];
      for (const filename of plan.inputs) {
        if (!synthPath && !staged.has(filename)) {
          const localName = `input${staged.size}${extname(filename).toLowerCase()}`;
          await link(await resolveDawAudio(filename), join(scratch, localName));
          staged.set(filename, localName);
        }
        inputs.push(...dawAudioInputOptions(filename), '-i', synthPath ?? staged.get(filename));
      }
      const path = `lane${index}.wav`;
      await encode([...inputs, '-filter_complex', plan.graph, '-map', '[out]', ...floatWav, path]);
      mixInputs.push('-i', path);
      renderedLanes.push(renderedLane);
    }

    const mixSession = { ...session, lanes: renderedLanes, range: options.range, stems: options.scope === 'stems' };
    const plan = planDawMixGraph(mixSession);
    const { args: impulseInputs, afirOptions } = await stageReverbInputs({ impulses: plan.impulses, scratch, bin, signal });
    const { graph, range, stems } = afirOptions && afirOptions !== 'irnorm=-1'
      ? planDawMixGraph(mixSession, { afirOptions }) : plan;
    const durationSec = range.endSec - range.startSec;
    const { format } = options;
    const base = `daw-${randomUUID()}`;
    const outputs = [{ audioFilename: `${base}.${format}`, path: `mix.${format}` },
      ...stems.map(({ id, kind }, index) => ({ id, kind, audioFilename: `${base}-${index + 1}.${format}`, path: `stem${index}.${format}` }))];
    const { targetLufs, preserveDynamics } = session.master;
    const needsMastering = targetLufs !== null;
    progress(jobId, 0.65, 'Mixing lanes');
    await encode([...mixInputs, ...impulseInputs, '-filter_complex', graph, '-map', '[mix]',
      ...(needsMastering ? [...floatWav, 'premaster.wav'] : [...formatArgs[format], outputs[0].path]),
      ...stems.flatMap(({ label }, index) => ['-map', label, ...formatArgs[format], outputs[index + 1].path])]);
    let loudness;
    if (needsMastering) {
      progress(jobId, 0.8, 'Mastering and measuring the encoded mix');
      const inputArgs = ['-i', 'premaster.wav'];
      const { filter, before } = await planLoudnessMaster({ bin, inputArgs, preserveDynamics, targetLufs, signal, run });
      await encode([...inputArgs, '-af', filter, '-ar', '48000', ...formatArgs[format], outputs[0].path]);
      loudness = await reportMasteredLoudness({ bin, outputPath: outputs[0].path, before, targetLufs, signal, run });
    }
    progress(jobId, 0.97, 'Saving audio to the music library');
    const trackFields = await publishBounce({ scratch, outputs, options, job, jobId, sessionId, songTrackId: session.trackId, durationSec, range, lanes });
    return {
      audioFilename: outputs[0].audioFilename, durationSec, ...trackFields,
      ...(needsMastering ? { loudness } : {}),
      ...(stems.length ? { stems: outputs.slice(1).map(({ path: _path, ...stem }) => stem) } : {}),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error) => {
      console.error(`❌ DAW bounce scratch cleanup failed: ${error.code || 'UNKNOWN'}`);
    });
  }
}

export async function bounceDaw({ jobId, arrangementVersion, arrangement, bounceOptions, sessionId }) {
  const job = { controller: new AbortController(), committing: false };
  active.set(jobId, job);
  try {
    const { arrangement: session, bounceOptions: options, sessionId: targetSessionId } = validateRequest(dawBounceJobSchema, { arrangementVersion, arrangement, bounceOptions, ...(sessionId ? { sessionId } : {}) });
    const result = await renderBounce({ jobId, job, session, options, sessionId: targetSessionId });
    audioGenEvents.emit('completed', { generationId: jobId, ...result });
    return result;
  } catch (error) {
    audioGenEvents.emit('failed', { generationId: jobId, error: error.message, code: error.code });
    throw error;
  } finally {
    active.delete(jobId);
  }
}

export function cancel(jobId) {
  const job = active.get(jobId);
  if (!job || job.committing) return false;
  job.controller.abort();
  return true;
}
