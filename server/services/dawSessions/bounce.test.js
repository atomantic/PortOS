import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { findFfmpegWithLimiterLatency } from '../../lib/ffmpeg/discovery.js';
import { runFfmpegProcess } from '../../lib/ffmpeg/process.js';
import { probeVideoDuration } from '../../lib/ffmpeg/probe.js';
import { dawReverbImpulse } from '../../lib/daw/dawReturnEffects.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../../lib/schemaVersions/music.js';
import { audioGenEvents } from '../audioGen/events.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-bounce-' });
vi.mock('../../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../sharing/peerSync.js', async (original) => mockNoPeerSync(await original()));

const { dawSessionSchema } = await import('../../lib/daw/dawValidation.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { bounceDaw, cancel } = await import('./bounce.js');
const { createDawSession, getDawSession } = await import('./index.js');
const { compileSongSynth } = await import('../../lib/songSynth/songSynthLanguage.js');
const { getTrack, createTrack } = await import('../tracks/index.js');
const bin = await findFfmpegWithLimiterLatency();
const clip = { label: 'Tone', id: 'c', audioFilename: 'tone.wav', startSec: 0, durationSec: 3, outSec: 3 };
const lane = { name: 'Tone', id: 'tone', kind: 'audio', clips: [clip] };
const session = (extra = {}) => dawSessionSchema.parse({ title: 'Fixture mix', lanes: [lane], ...extra });
const arrangementVersion = LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions;
const bounce = (bounceOptions, arrangement = session()) => bounceDaw({ jobId: randomUUID(), arrangementVersion, arrangement, bounceOptions });
const duration = (file) => probeVideoDuration(join(PATHS.music, file));
afterAll(cleanup);

describe.skipIf(!bin)('native FFmpeg DAW bounce', () => {
  beforeAll(async () => {
    await mkdir(PATHS.music, { recursive: true });
    expect((await runFfmpegProcess({
      bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', join(PATHS.music, clip.audioFilename)],
    })).ok).toBe(true);
  });

  it('encodes a two-second mastered 24-bit FLAC mix and aligned pre-master stems', async () => {
    const arrangement = session({
      groups: [{ id: 'group', name: 'Group', gainDb: -2 }],
      lanes: [{ ...lane, groupId: 'group', duckByLaneId: 'key', duckAmount: 0.5 },
        { ...lane, id: 'key', pan: 0.5, eq: { highDb: 1 }, clips: [{ ...clip, startSec: 1.5, outSec: 1, loop: true, playbackRate: 2, fadeOutSec: 0.1 }] }],
      master: { targetLufs: -18 },
    });
    const result = await bounce({ format: 'flac', scope: 'stems', range: { startSec: 1, endSec: 3 }, createTrackTitle: 'Test take' }, arrangement);
    expect(result.loudness).toMatchObject({ targetLufs: -18, truePeakDb: expect.any(Number) });
    expect(result.loudness.integratedLufs).toBeCloseTo(-18, 0);
    expect(result.loudness.truePeakDb).toBeLessThanOrEqual(-1.5);
    expect(result.stems.map(({ id, kind }) => ({ id, kind }))).toEqual([{ id: 'group', kind: 'group' }, { id: 'key', kind: 'lane' }]);
    for (const { audioFilename } of [result, ...result.stems]) {
      expect(await duration(audioFilename)).toBeCloseTo(2, 4);
      const bytes = await readFile(join(PATHS.music, audioFilename));
      expect(bytes.subarray(0, 4).toString()).toBe('fLaC');
      expect(((bytes.readUInt16BE(20) >>> 4) & 31) + 1).toBe(24);
    }
    const track = await getTrack(result.trackId);
    expect(track.renders).toEqual([expect.objectContaining({ id: result.renderId, audioFilename: result.audioFilename, source: 'daw-bounce' })]);
  });

  it('records a saved bounce and its output track in the same session revision', async () => {
    const arrangement = session();
    const project = await createDawSession(arrangement);
    const run = (bounceOptions) => bounceDaw({
      jobId: randomUUID(), arrangementVersion, arrangement, bounceOptions, sessionId: project.id,
    });

    const created = await run({ createTrackTitle: 'Bounce fixture' });
    expect(await getDawSession(project.id)).toMatchObject({
      revision: project.revision + 1, trackId: created.trackId,
      bounces: [expect.objectContaining({ trackId: created.trackId, renderId: created.renderId })],
    });

    const track = await createTrack({ title: 'Existing bounce fixture' });
    const appended = await run({ saveToTrackId: track.id });
    const downloaded = await run({});
    expect(await getDawSession(project.id)).toMatchObject({
      revision: project.revision + 3, trackId: track.id,
      bounces: [
        expect.objectContaining({ trackId: created.trackId, renderId: created.renderId }),
        expect.objectContaining({ trackId: track.id, renderId: appended.renderId }),
        expect.objectContaining({ audioFilename: downloaded.audioFilename }),
      ],
    });
  });

  it("gives a new track the project song's words and credit, and keeps the song after a loop-range bounce", async () => {
    const copied = { artist: 'Example Artist', artistId: 'artist-example', lyrics: 'A line', prompt: 'slow pop', concept: 'A short brief' };
    const song = await createTrack({ title: 'Fixture song', albumId: 'album-example', ...copied });
    const arrangement = session({ trackId: song.id });
    const project = await createDawSession(arrangement);
    const run = (bounceOptions) => bounceDaw({ jobId: randomUUID(), arrangementVersion, arrangement, bounceOptions, sessionId: project.id });

    const fragment = await run({ createTrackTitle: 'Fragment', range: { startSec: 0, endSec: 1 } });
    expect(await getTrack(fragment.trackId)).toMatchObject({ ...copied, albumId: '' });
    expect(await getDawSession(project.id)).toMatchObject({ trackId: song.id });

    const full = await run({ createTrackTitle: 'Full mix' });
    expect(await getTrack(full.trackId)).toMatchObject({ ...copied, albumId: '' });
    expect(await getDawSession(project.id)).toMatchObject({ trackId: full.trackId });
  });

  it('bounces wet-only stereo returns with audible tails and sample-aligned stems', async () => {
    const filename = 'impulse.wav';
    const impulse = await runFfmpegProcess({
      bin, args: ['-f', 'lavfi', '-i', 'aevalsrc=0.5*not(n-4799)|0:s=48000:d=0.1',
        '-c:a', 'pcm_f32le', join(PATHS.music, filename)],
    });
    expect(impulse.ok).toBe(true);
    const reverb = { kind: 'reverb', decaySec: 0.2, predelaySec: 0.01, dampHz: 6000, lowcutHz: 100 };
    const delay = { kind: 'delay', timeSec: 0.05, feedback: 0.5, toneHz: 3000, pingPong: true };
    const arrangement = session({
      master: { limiterTruePeak: false },
      lanes: [{ ...lane, gainDb: -6, solo: true, sends: { room: 0.5, echo: 1 },
        clips: [{ ...clip, audioFilename: filename, durationSec: 0.1, outSec: 0.1 }] }],
      returns: [{ id: 'room', name: 'Room', effect: reverb }, { id: 'echo', name: 'Echo', effect: delay }],
    });
    const result = await bounce({ format: 'wav', scope: 'stems' }, arrangement);
    expect(result.stems.map(({ kind }) => kind)).toEqual(['lane', 'return', 'return']);
    const readSamples = async ({ audioFilename }) => {
      const chunks = [];
      const decoded = await runFfmpegProcess({
        bin, args: ['-i', join(PATHS.music, audioFilename), '-f', 'f32le', 'pipe:1'],
        onStdout: (chunk) => chunks.push(chunk),
      });
      expect(decoded.ok).toBe(true);
      return Buffer.concat(chunks);
    };
    const samples = await Promise.all([result, ...result.stems].map(readSamples));
    expect(result.durationSec).toBeCloseTo(0.83, 5);
    expect(samples.map((buffer) => buffer.length)).toEqual(Array(4).fill(39840 * 8));
    const [mix, dry, room, echo] = samples;
    const at = (buffer, frame, channel = 0) => buffer.readFloatLE((frame * 2 + channel) * 4);
    const original = at(dry, 4799);
    expect(original).toBeCloseTo(0.5 * 10 ** (-6 / 20), 5);
    expect(at(room, 4799)).toBe(0);
    expect(at(echo, 4799)).toBe(0);
    const [kernel] = dawReverbImpulse(reverb, 48000);
    for (const frame of [480, 619, 899, 1107]) {
      expect(at(room, 4799 + frame)).toBeCloseTo(original * 0.5 * kernel[frame], 6);
    }
    expect(Math.abs(at(echo, 4799 + 2404))).toBeGreaterThan(0.01);
    expect(at(echo, 4799 + 2404, 1)).toBe(0);
    expect(at(echo, 4799 + 4804, 1)).toBeCloseTo(at(echo, 4799 + 2404) * 0.5, 5);
    expect(at(echo, 4799 + 4804)).toBe(0);
    expect(at(mix, 4799 + 2404)).toBeCloseTo(at(echo, 4799 + 2404) + at(room, 4799 + 2404), 6);

    const ranged = await bounce({ format: 'wav', scope: 'stems', range: { startSec: 0, endSec: 1.05 } }, arrangement);
    const rangedEcho = await readSamples(ranged.stems.find(({ id }) => id === 'echo'));
    expect(rangedEcho.length).toBe(50400 * 8);
    // Feedback 0.5 gives 14 audible echoes, with the last on the right.
    expect(Math.abs(at(rangedEcho, 4799 + 14 * 2400 + 4, 1))).toBeGreaterThan(1e-7);
    expect(at(rangedEcho, 4799 + 15 * 2400 + 4)).toBe(0);
    expect(at(rangedEcho, 4799 + 16 * 2400 + 4, 1)).toBe(0);
  });

  it('renders a WAV excerpt and appends an MP3 to an existing track', async () => {
    const wav = await bounce({ range: { startSec: 0.5, endSec: 2 }, format: 'wav' });
    expect(await duration(wav.audioFilename)).toBeCloseTo(1.5, 4);
    expect((await readFile(join(PATHS.music, wav.audioFilename))).subarray(8, 12).toString()).toBe('WAVE');
    const track = await createTrack({ title: 'Existing take target' });
    const mp3 = await bounce({ format: 'mp3', saveToTrackId: track.id });
    expect(await duration(mp3.audioFilename)).toBeCloseTo(3, 1);
    expect(await getTrack(track.id)).toMatchObject({ audioFilename: mp3.audioFilename, renders: [{ id: mp3.renderId, engine: 'daw-bounce' }] });
  });

  it('renders a Synth lane from its browser-compiled score and reads long filter graphs from disk', async () => {
    const synthSource = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 1 }, { lead: note("c4 e4 d4 g4") });';
    const synth = { id: 'synth', name: 'Synth', kind: 'synth', synthSource };
    const clips = Array.from({ length: 128 }, (_value, index) => ({ ...clip, id: `c${index}`, gainDb: -55, durationSec: 0.1, outSec: 0.1 }));
    const result = await bounce({ format: 'wav', synthScores: { synth: compileSongSynth(synthSource) } }, session({ lanes: [synth, { ...lane, clips }] }));
    expect(await duration(result.audioFilename)).toBeCloseTo(2, 4);
  });

  it('bounces audible Synth and audio stems when the soloed track no longer exists', async () => {
    const synthSource = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 1 }, { lead: note("c4") });';
    const synth = { id: 'synth', name: 'Synth', kind: 'synth', synthSource, synthMix: { solo: ['removed'] } };
    const options = { format: 'wav', scope: 'stems', synthScores: { synth: compileSongSynth(synthSource) } };
    const result = await bounce(options, session({ lanes: [synth, lane] }));
    expect(result.stems.map(({ id }) => id)).toEqual(['synth', 'tone']);
    const synthStem = await readFile(join(PATHS.music, result.stems[0].audioFilename));
    // The last half of this short stem precedes the pad to the three-second audio lane.
    expect(synthStem.subarray(48000 * 2 * 6 / 2, 48000 * 2 * 6).some((byte) => byte !== 0)).toBe(true);

    const inert = await bounce({ format: 'wav', scope: 'stems' }, session({ lanes: [synth, lane], importedCodeInert: true }));
    expect(inert.stems.map(({ id }) => id)).toEqual(['tone']);
  });

  it('fails a queued Synth lane that carries no compiled score', async () => {
    const synth = { id: 'synth', name: 'Lead', kind: 'synth', synthSource: 'export default 1;' };
    await expect(bounce({ format: 'wav' }, session({ lanes: [synth] }))).rejects.toMatchObject({ code: 'DAW_SYNTH_SCORE_MISSING' });
  });

  it('cancels an active FFmpeg process and leaves no published or scratch files', async () => {
    const before = await readdir(PATHS.music);
    const jobId = randomUUID();
    const onActivity = ({ generationId }) => { if (generationId === jobId) cancel(jobId); };
    audioGenEvents.on('activity', onActivity);
    try {
      await expect(bounceDaw({ jobId, arrangementVersion, arrangement: session(), bounceOptions: {} })).rejects.toThrow(/abort/i);
    } finally {
      audioGenEvents.off('activity', onActivity);
    }
    expect(await readdir(PATHS.music)).toEqual(before);
  });
});

it('refuses a queued arrangement with an incompatible local schema', async () => {
  await expect(bounceDaw({ jobId: randomUUID(), arrangementVersion: 999, arrangement: session(), bounceOptions: {} }))
    .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
});
