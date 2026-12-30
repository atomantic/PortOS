// Creative approval behavior is covered through production review routes and orchestration.
vi.mock('../productionReview.js', async (load) => ({ ...await load(), assertProductionApproval: vi.fn() }));
import { productionPilotRenderProject } from '../production/productionPilot.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Isolate the module's I/O boundaries so the pure builders + resolvers can be
// unit-tested without ffmpeg, the DB, or the filesystem.
// existsSync stays stubbed so clip resolution does not touch real media files.
// The rest of fs stays real: a render admits through the maintenance journal,
// which mkdir's its lock with node:fs, and a mock of only existsSync makes that
// admission look like a broken journal.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, existsSync: vi.fn(() => true), statSync: vi.fn(() => ({ isFile: () => true })) };
});
const { asyncAccess, asyncStat } = vi.hoisted(() => ({ asyncAccess: vi.fn(), asyncStat: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal()),
  access: (...args) => asyncAccess(...args),
  stat: (...args) => asyncStat(...args),
}));
vi.mock('../../../lib/ffmpeg.js', () => ({
  findFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg'),
  safeUnder: (root, name) => (name ? `${root}/${name}` : null),
  STRIP_METADATA_ARGS: ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1'],
  generateThumbnail: vi.fn(async () => 'thumb.jpg'),
  probeVideoDuration: vi.fn(async () => 30),
  probeVideoGeometryResult: vi.fn(async () => ({ status: 'invalid' })),
}));
vi.mock('../../videoGen/history.js', async (load) => ({ ...(await load()), loadHistory: vi.fn(), saveHistory: vi.fn(async () => {}) }));
vi.mock('../../tracks/index.js', () => ({ getTrack: vi.fn() }));
vi.mock('../projects/projects.js', () => ({ getProject: vi.fn(), updateProject: vi.fn(async () => ({})) }));

import { existsSync, statSync } from 'node:fs';
import {
  planMusicVideoRender,
  beatSnapClips,
  buildMusicVideoFfmpegArgs,
  excerptBoundaryTimes,
  resolveSceneClips,
  resolveMasterAudioPath,
  renderMusicVideo,
} from './render.js';
import { findFfmpeg, probeVideoGeometryResult } from '../../../lib/ffmpeg.js';
import { loadHistory } from '../../videoGen/history.js';
import { getTrack } from '../../tracks/index.js';
import { getProject } from '../projects/projects.js';
import { planShots } from '../shots/shotPlan.js';
import { excerptRangeFits } from '../../../lib/musicVideo/musicVideoExcerptRange.js';

const clip = (over = {}) => ({ videoPath: '/v/a.mp4', width: 768, height: 512, fps: 24, duration: 2, inSec: 0, outSec: 2, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  existsSync.mockReturnValue(true);
  statSync.mockReturnValue({ isFile: () => true });
  asyncAccess.mockReset().mockResolvedValue(undefined);
  asyncStat.mockReset().mockResolvedValue({ isFile: () => true });
});

describe('buildMusicVideoFfmpegArgs', () => {
  it('strips the container tags of the first clip as output options before the output path', () => {
    const { args } = buildMusicVideoFfmpegArgs([clip({ videoPath: '/v/a.mp4' })], '/music/track.wav', '/out.mp4', { audioDurationSec: 30 });
    const strip = args.indexOf('-map_metadata');
    expect(strip).toBeGreaterThan(args.lastIndexOf('-i'));
    expect(args.slice(strip, strip + 6)).toEqual(['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1']);
    expect(strip).toBeLessThan(args.indexOf('-y'));
  });
  it('concats video-only and maps one external audio bed', () => {
    const { args } = buildMusicVideoFfmpegArgs([clip({ videoPath: '/v/a.mp4' }), clip({ videoPath: '/v/b.mp4' })], '/music/track.wav', '/out.mp4', { audioDurationSec: 30 });
    const fc = args[args.indexOf('-filter_complex') + 1];
    // Video-only concat (a=0), no per-clip audio stubs.
    expect(fc).toContain('concat=n=2:v=1:a=0[outv]');
    expect(fc).not.toContain('anullsrc');
    expect(fc).not.toContain('atrim');
    expect(fc).not.toMatch(/\[a\d+\]/);
    // The track is the last input, mapped as the sole output audio (index 2).
    expect(args.slice(-3, -1)).not.toContain('anullsrc');
    expect(args).toContain('/music/track.wav');
    const maps = args.reduce((acc, a, i) => (a === '-map' ? [...acc, args[i + 1]] : acc), []);
    expect(maps).toEqual(['[outv]', '2:a']);
    expect(args).toContain('-shortest');
    expect(args.filter((arg) => arg === '-stream_loop')).toHaveLength(2);
  });

  it('totalDuration is the min of video and audio length', () => {
    const r1 = buildMusicVideoFfmpegArgs([clip({ duration: 2, outSec: 2 }), clip({ duration: 2, outSec: 2 })], '/a.wav', '/o.mp4', { audioDurationSec: 30 });
    expect(r1.totalDuration).toBe(4); // video (4) < audio (30)
    const r2 = buildMusicVideoFfmpegArgs([clip({ duration: 20, outSec: 20 })], '/a.wav', '/o.mp4', { audioDurationSec: 10 });
    expect(r2.totalDuration).toBe(10); // audio (10) < video (20)
  });

  it('grades the song before typography and excerpt trimming, with neutral output unchanged', () => {
    const clips = [clip({ sceneId: 'a' })];
    const plain = buildMusicVideoFfmpegArgs(clips, '/a.wav', '/o.mp4');
    expect(buildMusicVideoFfmpegArgs(clips, '/a.wav', '/o.mp4', { grade: { preset: 'neutral' } }).args).toEqual(plain.args);
    const result = buildMusicVideoFfmpegArgs(clips, '/a.wav', '/o.mp4', {
      grade: { preset: 'teal-night' }, overlays: [{ path: '/overlay.mov', startSec: 0 }], excerpt: { startSec: 1, endSec: 2 },
    });
    const graph = result.args[result.args.indexOf('-filter_complex') + 1];
    expect(graph.indexOf('lut2=')).toBeLessThan(graph.indexOf('overlay='));
    expect(graph.indexOf('overlay=')).toBeLessThan(graph.indexOf('[outv]trim='));
    expect(graph).toContain("enable='gte(t,0)*lt(t,2)'");
  });

  it('throws on empty clips', () => {
    expect(() => buildMusicVideoFfmpegArgs([], '/a.wav', '/o.mp4')).toThrow(/empty clips/);
  });

  // #8986 — a draft excerpt render windows the full-song plan down to
  // [startSec, endSec) with one extra trim/atrim stage, instead of building a
  // separate concat graph over just the overlapping clips.
  describe('excerpt option (#8986)', () => {
    it('trims the finished video+audio to the window and re-zeros totalDuration/sections', () => {
      // Three 2s clips: [0,2) [2,4) [4,6). Window [1,5) crosses all three.
      const clips = [clip({ videoPath: '/v/a.mp4', sceneId: 'a' }), clip({ videoPath: '/v/b.mp4', sceneId: 'b' }), clip({ videoPath: '/v/c.mp4', sceneId: 'c' })];
      const { args, totalDuration, sections } = buildMusicVideoFfmpegArgs(clips, '/music/track.wav', '/out.mp4', { audioDurationSec: 30, excerpt: { startSec: 1, endSec: 5 } });
      const fc = args[args.indexOf('-filter_complex') + 1];
      expect(fc).toContain('[outv]trim=start=1:end=5,setpts=PTS-STARTPTS[outvx]');
      expect(fc).toMatch(/:a\]atrim=start=1:end=5,asetpts=PTS-STARTPTS\[outax\]/);
      const maps = args.reduce((acc, a, i) => (a === '-map' ? [...acc, args[i + 1]] : acc), []);
      expect(maps).toEqual(['[outvx]', '[outax]']);
      expect(totalDuration).toBe(4); // 5 - 1
      // Re-based to the excerpt's own timeline (0 = startSec=1), clipped to it.
      expect(sections).toEqual([
        { sceneId: 'a', layer: 'footage', startSec: 0, endSec: 1 },
        { sceneId: 'b', layer: 'footage', startSec: 1, endSec: 3 },
        { sceneId: 'c', layer: 'footage', startSec: 3, endSec: 4 },
      ]);
    });

    it('clamps a window past the full render to the actual video/audio length', () => {
      const clips = [clip({ duration: 2, outSec: 2 }), clip({ duration: 2, outSec: 2 })]; // 4s video
      const { totalDuration } = buildMusicVideoFfmpegArgs(clips, '/a.wav', '/o.mp4', { audioDurationSec: 30, excerpt: { startSec: 1, endSec: 10 } });
      expect(totalDuration).toBe(3); // clamped to the 4s video, minus the 1s start
    });
  });
});

// #8988 — an optional, explicitly chosen sound-design bed mixed UNDER the song.
describe('sound-design bed (#8988)', () => {
  const clips = [clip({ videoPath: '/v/a.mp4' }), clip({ videoPath: '/v/b.mp4' })];
  const filterOf = (args) => args[args.indexOf('-filter_complex') + 1];
  const mapsOf = (args) => args.reduce((acc, a, i) => (a === '-map' ? [...acc, args[i + 1]] : acc), []);

  it('with no bed chosen, the output audio is exactly the master track — no mix stage at all', () => {
    const plain = buildMusicVideoFfmpegArgs(clips, '/music/song.wav', '/out.mp4', { audioDurationSec: 30 });
    const noBed = buildMusicVideoFfmpegArgs(clips, '/music/song.wav', '/out.mp4', { audioDurationSec: 30, soundBed: null });
    expect(noBed.args).toEqual(plain.args);
    expect(filterOf(noBed.args)).not.toMatch(/amix|\[master\]/);
    expect(mapsOf(noBed.args)).toEqual(['[outv]', '2:a']);
  });

  it('mixes a chosen bed under the master at its own level, trimmed to the song, after any overlay inputs', () => {
    const overlays = [{ startSec: 1, path: '/tmp/cue-0.mov' }];
    const { args } = buildMusicVideoFfmpegArgs(clips, '/music/song.wav', '/out.mp4', {
      audioDurationSec: 30, overlays, soundBed: { path: '/music/rain.wav', volume: 0.3 }, excerpt: { startSec: 1, endSec: 3 },
    });
    const fc = filterOf(args);
    // inputs: 0,1 clips · 2 song · 3 overlay · 4 bed
    const inputs = args.reduce((acc, a, i) => (a === '-i' ? [...acc, args[i + 1]] : acc), []);
    expect(inputs).toEqual(['/v/a.mp4', '/v/b.mp4', '/music/song.wav', '/tmp/cue-0.mov', '/music/rain.wav']);
    expect(fc).toContain('[2:a]aresample=48000');
    expect(fc).toMatch(/\[4:a\][^;]*atrim=start=0:end=4,[^;]*volume=0\.3\[bed0\]/);
    // The song keeps its length and level: duration=first, normalize=0.
    expect(fc).toContain('[master][bed0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[bedmix]');
    // Only a true-peak guard follows the mix: no gain stage on the song.
    expect(fc).toContain('[bedmix]alimiter=limit=0.8414:level=disabled:latency=1,aresample=48000');
    expect(fc).toContain('[mixa];');
    // A draft excerpt windows the MIXED audio, not the bare song.
    expect(fc).toContain('[mixa]atrim=start=1:end=3,asetpts=PTS-STARTPTS[outax]');
    expect(mapsOf(args)).toEqual(['[outvx]', '[outax]']);
  });
});

// A song shot's own clip sound (musicVideoClipSound.js) over the music, with the song dipped under it.
describe('clip sound over the song', () => {
  const filterOf = (args) => args[args.indexOf('-filter_complex') + 1];
  const mapsOf = (args) => args.reduce((acc, a, i) => (a === '-map' ? [...acc, args[i + 1]] : acc), []);

  it('plays a shot\'s clip sound over the song in its own span and dips the song there', () => {
    const clips = [clip({ videoPath: '/v/a.mp4' }), clip({ videoPath: '/v/line.mp4', inSec: 0.5, outSec: 2.5, clipSound: { volume: 1.2, musicLevel: 0.4 } })];
    const { args, voices } = buildMusicVideoFfmpegArgs(clips, '/music/song.wav', '/out.mp4', { audioDurationSec: 30 });
    const fc = filterOf(args);
    const inputs = args.reduce((acc, a, i) => (a === '-i' ? [...acc, args[i + 1]] : acc), []);
    // inputs: 0,1 clips · 2 song · 3 the second clip again, for its sound
    expect(inputs).toEqual(['/v/a.mp4', '/v/line.mp4', '/music/song.wav', '/v/line.mp4']);
    expect(voices).toEqual([expect.objectContaining({ startSec: 2, durationSec: 2, offsetSec: 0.5, volume: 1.2, musicLevel: 0.4 })]);
    expect(fc).toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=enable='between(t,2,4)':volume=0.4[master]");
    expect(fc).toMatch(/\[3:a\][^;]*atrim=start=0\.5:end=2\.5,[^;]*volume=1\.2,afade=t=in[^;]*adelay=2000\|2000\[bed0\]/);
    expect(fc).toContain('[master][bed0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[bedmix]');
    expect(mapsOf(args)).toEqual(['[outv]', '[mixa]']);
  });

  it('keeps a re-timed, reversed or re-cut clip silent, since its sound would not match the picture', () => {
    const sound = { volume: 1, musicLevel: 1 };
    const clips = [clip({ clipSound: sound, rate: 2 }), clip({ clipSound: sound, reverse: true }), clip({ clipSound: sound, intercutOf: 'other' })];
    const { args, voices } = buildMusicVideoFfmpegArgs(clips, '/music/song.wav', '/out.mp4', { audioDurationSec: 30 });
    expect(voices).toEqual([]);
    expect(filterOf(args)).not.toContain('amix');
  });
});

describe('excerptBoundaryTimes (#8986)', () => {
  // No encoded file has a frame timestamped at its own total duration, so the
  // trailing boundary is always guarded back to `span - 1/fps` (default 24fps)
  // — the last frame a real capture can land on.
  it('re-bases cut and cue boundaries inside the window to the excerpt timeline and dedupes', () => {
    const sections = [
      { sceneId: 'a', startSec: 0, endSec: 2 },
      { sceneId: 'b', startSec: 2, endSec: 4 },
      { sceneId: 'c', startSec: 4, endSec: 6 },
    ];
    const cues = [{ startSec: 2, endSec: 3 }]; // lands exactly on a cut — deduped
    expect(excerptBoundaryTimes(sections, cues, 1, 5)).toEqual([0, 1, 2, 3, 3.958]);
  });

  it('always includes both ends of the window even with no cut/cue on them', () => {
    const sections = [{ sceneId: 'a', startSec: 0, endSec: 10 }];
    expect(excerptBoundaryTimes(sections, [], 2, 7)).toEqual([0, 4.958]);
  });

  it('drops boundaries outside the window', () => {
    const sections = [{ sceneId: 'a', startSec: 0, endSec: 1 }, { sceneId: 'b', startSec: 1, endSec: 20 }];
    expect(excerptBoundaryTimes(sections, [], 5, 8)).toEqual([0, 2.958]);
  });

  it('guards a cut/cue boundary that lands exactly at the window end the same as the trailing bookend', () => {
    // Section b's end (6) lands exactly on the window's own end (endSec=6) —
    // its re-based time (span=4) must collapse onto the SAME guarded last-frame
    // time as the bookend, not sit at an impossible frame just past it.
    const sections = [{ sceneId: 'a', startSec: 0, endSec: 2 }, { sceneId: 'b', startSec: 2, endSec: 6 }];
    expect(excerptBoundaryTimes(sections, [], 2, 6)).toEqual([0, 3.958]);
  });

  it('scales the last-frame guard to the given fps', () => {
    const sections = [{ sceneId: 'a', startSec: 0, endSec: 10 }];
    expect(excerptBoundaryTimes(sections, [], 0, 10, { fps: 30 })).toEqual([0, 9.967]); // 10 - 1/30
  });
});

describe('beatSnapClips', () => {
  it('keeps a sparse-grid shot plan on its authored timeline when source clips are longer', async () => {
    const beats = [0, 12];
    const { shots } = planShots([{ label: 'Verse', startSec: 0, endSec: 12 }], { beats });
    expect(shots.some((shot) => !shot.beatAligned)).toBe(true);
    const scenes = shots.map((shot, order) => ({ ...shot, sceneId: `s${order}`, order, videoHistoryId: `v${order}`, loop: false }));
    loadHistory.mockResolvedValue(scenes.map((scene) => ({ id: scene.videoHistoryId, filename: `${scene.videoHistoryId}.mp4`, numFrames: 240, fps: 24, width: 768, height: 512 })));
    const clips = beatSnapClips(await resolveSceneClips({ scenes }), beats, { scenes });
    expect(clips.map((c) => c.duration)).toEqual(shots.map((shot) => shot.endSec - shot.startSec));
    const { totalDuration, args } = buildMusicVideoFfmpegArgs(clips, '/music/example.wav', '/out.mp4', { audioDurationSec: 20 });
    expect(totalDuration).toBe(12);
    const filters = args[args.indexOf('-filter_complex') + 1];
    for (const shot of shots) expect(filters).toContain(`trim=end_frame=${Math.round((shot.endSec - shot.startSec) * 24)}`);
  });

  it('returns clips unchanged when there is no beat grid', () => {
    const out = beatSnapClips([clip({ duration: 2, outSec: 2 })], null);
    expect(out[0].outSec).toBe(2);
  });

  it('trims a cut back to a nearby beat (snap earlier, never extend)', () => {
    // clip natural end = 2.0; a beat at 1.95 is within tolerance → trim to 1.95.
    const out = beatSnapClips([clip({ duration: 2, outSec: 2 })], [0, 1.95, 4], { toleranceSec: 0.12 });
    expect(out[0].outSec).toBeCloseTo(1.95, 5);
    expect(out[0].duration).toBeCloseTo(1.95, 5);
  });

  it('does not extend a clip to a beat past its natural end', () => {
    // nearest beat (2.1) is AFTER the 2.0 natural end → no snap (can't grow a clip).
    const out = beatSnapClips([clip({ duration: 2, outSec: 2 })], [0, 2.1], { toleranceSec: 0.2 });
    expect(out[0].outSec).toBe(2);
  });

  it('ignores a beat outside the tolerance window', () => {
    const out = beatSnapClips([clip({ duration: 2, outSec: 2 })], [0, 1.5], { toleranceSec: 0.12 });
    expect(out[0].outSec).toBe(2);
  });

  it('never trims below the minimum clip length', () => {
    const out = beatSnapClips([clip({ duration: 0.5, outSec: 0.5 })], [0.45], { toleranceSec: 0.12, minClipSec: 0.4 });
    // snapping to 0.45 would leave 0.45 ≥ min, so it IS allowed here:
    expect(out[0].outSec).toBeCloseTo(0.45, 5);
    // but a beat that would shorten below min is rejected:
    const out2 = beatSnapClips([clip({ duration: 0.5, outSec: 0.5 })], [0.3], { toleranceSec: 0.3, minClipSec: 0.4 });
    expect(out2[0].outSec).toBe(0.5);
  });

  it('advances the running cursor by the snapped (not natural) duration', () => {
    // clip0 trims 2.0→1.95; clip1 natural end is then 1.95+2=3.95, beat at 3.9 → 1.95.
    const out = beatSnapClips([clip({ duration: 2, outSec: 2 }), clip({ duration: 2, outSec: 2 })], [1.95, 3.9], { toleranceSec: 0.12 });
    expect(out[0].outSec).toBeCloseTo(1.95, 5);
    expect(out[1].outSec).toBeCloseTo(1.95, 5); // 3.9 - 1.95
  });

  // #1854 — a director-arranged scene's saved startSec/endSec is honored
  // exactly, bypassing live re-derivation from the beat grid.
  describe('with a persisted scene arrangement', () => {
    it('honors a beatAligned scene\'s saved duration instead of the live grid', () => {
      const scenes = [{ sceneId: 's1', startSec: 10, endSec: 11.2, beatAligned: true }];
      // Without the override, the nearest beat (1.95) would trim the clip to 1.95s.
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], [1.95], { toleranceSec: 0.12, scenes });
      expect(out[0].outSec).toBeCloseTo(1.2, 5); // 11.2 - 10
      expect(out[0].duration).toBeCloseTo(1.2, 5);
    });

    it('allows a persisted duration to exceed the source clip so ffmpeg can loop it', () => {
      const scenes = [{ sceneId: 's1', startSec: 0, endSec: 100, beatAligned: true }];
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], null, { scenes });
      expect(out[0].outSec).toBe(100);
      expect(out[0].duration).toBe(100);
    });

    it('plays a very short saved span exactly, so the shots after it stay on the song', () => {
      const scenes = [{ sceneId: 's1', startSec: 0, endSec: 0.125, beatAligned: true }];
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], null, { scenes, minClipSec: 0.4 });
      expect(out[0].duration).toBeCloseTo(0.125, 5);
    });

    it('falls back to live beat-snapping for a scene without beatAligned set', () => {
      const scenes = [{ sceneId: 's1', startSec: 10, endSec: 11.2, beatAligned: false }];
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], [1.95], { toleranceSec: 0.12, scenes });
      expect(out[0].outSec).toBeCloseTo(1.95, 5);
    });

    it('falls back to live beat-snapping when startSec/endSec are missing', () => {
      const scenes = [{ sceneId: 's1', beatAligned: true, startSec: null, endSec: null }];
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], [1.95], { toleranceSec: 0.12, scenes });
      expect(out[0].outSec).toBeCloseTo(1.95, 5);
    });

    it('advances the running cursor by the honored duration for later clips', () => {
      const scenes = [{ sceneId: 's1', startSec: 0, endSec: 1, beatAligned: true }];
      // clip0 honored at 1.0s exactly; clip1 (no scene match) natural end = 1+2=3, beat at 2.95 → 2.95-1=1.95.
      const out = beatSnapClips(
        [clip({ sceneId: 's1', duration: 2, outSec: 2 }), clip({ sceneId: 's2', duration: 2, outSec: 2 })],
        [2.95],
        { toleranceSec: 0.12, scenes },
      );
      expect(out[0].outSec).toBeCloseTo(1, 5);
      expect(out[1].outSec).toBeCloseTo(1.95, 5);
    });

    it('returns clips unchanged with no beat grid and no matching scenes', () => {
      const out = beatSnapClips([clip({ sceneId: 's1', duration: 2, outSec: 2 })], null, { scenes: [] });
      expect(out[0].outSec).toBe(2);
    });
  });
});

describe('resolveSceneClips', () => {
  it('resolves scenes with a clip, in order, skipping those without one', async () => {
    loadHistory.mockResolvedValue([
      { id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 48 },
      { id: 'h2', filename: 'b.mp4', width: 768, height: 512, fps: 24, numFrames: 24 },
    ]);
    const project = { scenes: [
      { sceneId: 's2', order: 1, videoHistoryId: 'h2' },
      { sceneId: 's1', order: 0, videoHistoryId: 'h1' },
      { sceneId: 's3', order: 2, videoHistoryId: null }, // no clip yet → skipped
    ] };
    const clips = await resolveSceneClips(project);
    expect(clips.map((c) => c.sceneId)).toEqual(['s1', 's2']); // sorted by order
    expect(clips[0].duration).toBe(2); // 48/24
  });

  it('plays six source-take returns as different windows of one clip, and follows a changed source clip', async () => {
    loadHistory.mockResolvedValue([
      { id: 'h1', filename: 'take.mp4', width: 1280, height: 720, fps: 24, numFrames: 360 },
      { id: 'h2', filename: 'take-b.mp4', width: 1280, height: 720, fps: 24, numFrames: 360 },
    ]);
    const source = { sceneId: 'src', order: 0, startSec: 0, endSec: 0.8, videoHistoryId: 'h1', referenceImageId: 'frame.png' };
    const returns = [0, 2, 4, 6, 8, 10].map((offset, i) => ({
      sceneId: `r${i}`, order: i + 1, startSec: offset + 1, endSec: offset + 1.8,
      sourceTake: { sceneId: 'src', offsetSec: offset },
    }));
    const project = { scenes: [source, ...returns] };
    const clips = await resolveSceneClips(project);
    const played = returns.map((scene) => clips.find((clip) => clip.sceneId === scene.sceneId));
    expect(played.map((clip) => clip.videoPath)).toEqual(Array(6).fill(played[0].videoPath));
    expect(played.map((clip) => [clip.inSec, clip.outSec])).toEqual([0, 2, 4, 6, 8, 10].map((offset) => [offset, offset + 0.8]));
    expect(played.every((clip) => clip.loop === false)).toBe(true);
    expect(clips.find((clip) => clip.sceneId === 'src').videoPath).toBe(played[0].videoPath);
    source.videoHistoryId = 'h2';
    const next = await resolveSceneClips(project);
    const moved = returns.map((scene) => next.find((clip) => clip.sceneId === scene.sceneId));
    expect(moved[0].videoPath).toBe(next.find((clip) => clip.sceneId === 'src').videoPath);
    expect(moved[0].videoPath).not.toBe(played[0].videoPath);
    expect(moved.map((clip) => [clip.inSec, clip.outSec])).toEqual(played.map((clip) => [clip.inSec, clip.outSec]));
  });

  // Uniquely catches a planned camera move overriding the Move the shot shows (the render panning a Hold still).
  it('moves a still as its Move is set, whatever camera was planned for it', async () => {
    loadHistory.mockResolvedValue([]);
    const still = { order: 0, visualLayer: 'still', referenceImageId: 'frame.png', startSec: 0, endSec: 2, camera: { move: 'handheld', onBeat: true } };
    const [held, panned, seeded] = await resolveSceneClips({ scenes: [
      { ...still, sceneId: 's1', stillMove: 'hold' },
      { ...still, sceneId: 's2', order: 1, startSec: 2, endSec: 4, stillMove: 'pan' },
      { ...still, sceneId: 's3', order: 2, startSec: 4, endSec: 6 },
    ] }, { layered: true });
    expect([held.move, panned.move, seeded.move]).toEqual(['hold', 'pan', 'pan']);
  });

  // Uniquely catches a hand-set speed or offset that never reaches the render, or reaches it by a copied clip.
  it('plays a hand-set speed and offset from the same clip file, on the output timebase', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 96 }]);
    const [faster, held] = await resolveSceneClips({ scenes: [
      { sceneId: 's1', order: 0, videoHistoryId: 'h1', speedFps: 24, offsetFrames: 12 },
      { sceneId: 's2', order: 1, videoHistoryId: 'h1', offsetFrames: -6 },
    ] });
    // Double speed, starting half a second in: the 4s clip's last 3.5s play in 1.75s.
    expect(faster).toMatchObject({ rate: 2, inSec: 0.25, outSec: 2, sourceSec: 1.75 });
    expect(faster.leadSec).toBeUndefined();
    // Six frames late: the first frame holds a quarter second, then the whole clip plays.
    expect(held).toMatchObject({ inSec: 0, outSec: 4.25, sourceSec: 4.25, leadSec: 0.25 });
    expect(held.rate).toBeUndefined();
    expect(faster.videoPath).toBe(held.videoPath);
    const fc = (clips) => { const { args } = buildMusicVideoFfmpegArgs(clips, '/music/track.wav', '/out.mp4', { audioDurationSec: 30 }); return args[args.indexOf('-filter_complex') + 1]; };
    expect(fc([faster])).toContain('setpts=(PTS-STARTPTS)/2,fps=24');
    expect(fc([held])).toContain('tpad=start_mode=clone:start_duration=0.25,fps=24');
    expect(fc([{ ...faster, rate: undefined }])).not.toContain('PTS-STARTPTS)/');
  });

  // Uniquely catches a reversed shot looping its input forever (reverse would never end) or playing forwards.
  it('plays a reversed clip backwards from the same file, read once, before its speed', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 96 }]);
    const [reversed, sung] = await resolveSceneClips({ scenes: [
      { sceneId: 's1', order: 0, videoHistoryId: 'h1', reverse: true, speedFps: 24 },
      { sceneId: 's2', order: 1, videoHistoryId: 'h1', reverse: true, shotMode: 'performance' },
    ] });
    expect(reversed).toMatchObject({ reverse: true, loop: false, rate: 2 });
    expect(sung.reverse).toBeUndefined();
    const { args } = buildMusicVideoFfmpegArgs([reversed], '/music/track.wav', '/out.mp4', { audioDurationSec: 30 });
    expect(args).not.toContain('-stream_loop');
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('reverse,setpts=PTS-STARTPTS,setpts=(PTS-STARTPTS)/2,fps=24');
  });

  // Uniquely catches a mirror flag that is dropped from the plan, flips every shot, or draws after the overlays.
  it('flips only a mirrored shot, as its footage enters the chain and before any overlay', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 96 }]);
    const project = { scenes: [
      { sceneId: 's1', order: 0, videoHistoryId: 'h1', mirror: true, reverse: true, startSec: 0, endSec: 2 },
      { sceneId: 's2', order: 1, videoHistoryId: 'h1', startSec: 2, endSec: 4 },
      { sceneId: 's3', order: 2, videoHistoryId: null, referenceImageId: 'still.png', mirror: true, startSec: 4, endSec: 6 },
      { sceneId: 's4', order: 3, visualLayer: 'card', cardText: 'Title', mirror: true, startSec: 6, endSec: 8 },
    ] };
    const clips = await resolveSceneClips(project, { layered: true, stillForMissingClip: true });
    expect(clips.map((c) => [c.sceneId, c.layer || 'footage', c.mirror === true])).toEqual([
      ['s1', 'footage', true], ['s2', 'footage', false], ['s3', 'still', true], ['s4', 'card', false],
    ]);
    const { args } = buildMusicVideoFfmpegArgs(clips, '/music/track.wav', '/out.mp4', {
      audioDurationSec: 30, overlays: [{ path: '/overlay.mov', startSec: 0 }],
    });
    const graph = args[args.indexOf('-filter_complex') + 1];
    // One hflip each for the mirrored footage and the mirrored stand-in still; none on the plain shot or the card.
    expect(graph.match(/hflip/g)).toHaveLength(2);
    expect(graph).toMatch(/\[0:v\]hflip,.*reverse,setpts=PTS-STARTPTS/);
    expect(graph).not.toMatch(/\[1:v\]hflip/);
    expect(graph).toMatch(/\[2:v\]hflip,fps=24/);
    expect(graph.lastIndexOf('hflip')).toBeLessThan(graph.indexOf('overlay='));
    // A project with no mirror field plans and renders the same arguments as before.
    const plain = await resolveSceneClips({ scenes: project.scenes.map(({ mirror, ...scene }) => scene) }, { layered: true, stillForMissingClip: true });
    expect(JSON.stringify(plain)).not.toContain('mirror');
    expect(JSON.stringify(buildMusicVideoFfmpegArgs(plain, '/music/track.wav', '/out.mp4', { audioDurationSec: 30 }).args)).not.toContain('hflip');
  });

  it('cuts a code shot as a black ground in a composed render (#10297)', async () => {
    loadHistory.mockResolvedValue([]);
    const clips = await resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, visualLayer: 'code', startSec: 2, endSec: 5 }] }, { layered: true });
    expect(clips).toEqual([expect.objectContaining({ sceneId: 's1', layer: 'card', cardText: '', cardColor: '#000000', duration: 3 })]);
  });

  // #11185: the treatment drops the lyric cue under a card, so a blank card is the only place its line can appear.
  it('gives a blank card its sung line, and leaves a wordless card blank', async () => {
    loadHistory.mockResolvedValue([]);
    const clips = await resolveSceneClips({ scenes: [
      { sceneId: 's1', order: 0, visualLayer: 'card', cardText: '', lyricText: 'Example spoken line', startSec: 0, endSec: 2 },
      { sceneId: 's2', order: 1, visualLayer: 'card', cardText: ' Set by hand ', lyricText: 'Example spoken line', startSec: 2, endSec: 4 },
      { sceneId: 's3', order: 2, visualLayer: 'card', cardText: '', startSec: 4, endSec: 6 },
    ] }, { layered: true });
    expect(clips.map((c) => c.cardText)).toEqual(['Example spoken line', 'Set by hand', '']);
  });

  // Uniquely catches a draft dropping a footage shot that has a still but no clip yet, or a final render padding with stills.
  it('shows a clipless footage shot as its still in a layered draft only', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 48 }]);
    const project = { scenes: [
      { sceneId: 's1', order: 0, videoHistoryId: 'h1', startSec: 0, endSec: 2 },
      { sceneId: 's2', order: 1, videoHistoryId: null, referenceImageId: 'still.png', startSec: 2, endSec: 5 },
    ] };
    const draft = await resolveSceneClips(project, { layered: true, stillForMissingClip: true });
    expect(draft.map((c) => [c.sceneId, c.layer || 'footage'])).toEqual([['s1', 'footage'], ['s2', 'still']]);
    expect(draft[1]).toMatchObject({ duration: 3, imagePath: expect.stringContaining('still.png') });
    expect((await resolveSceneClips(project, { layered: true })).map((c) => c.sceneId)).toEqual(['s1']);
  });

  it('throws NO_SCENE_CLIPS when no scene has a clip', async () => {
    loadHistory.mockResolvedValue([]);
    await expect(resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, videoHistoryId: null }] }))
      .rejects.toMatchObject({ status: 400, code: 'NO_SCENE_CLIPS' });
  });

  it('throws MISSING_CLIPS when a clip id is not in history', async () => {
    loadHistory.mockResolvedValue([]); // h1 absent
    await expect(resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, videoHistoryId: 'h1' }] }))
      .rejects.toMatchObject({ status: 404, code: 'MISSING_CLIPS' });
  });

  it('throws MISSING_CLIPS when the clip file is gone', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 48 }]);
    asyncStat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await expect(resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, videoHistoryId: 'h1' }] }))
      .rejects.toMatchObject({ status: 404, code: 'MISSING_CLIPS' });
  });

  it('refuses footage when neither its history nor its stream can supply geometry', async () => {
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', fps: 24, numFrames: 48 }]); // no width/height
    await expect(resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, videoHistoryId: 'h1' }] }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_CLIPS' });
  });

  it('measures a hosted clip whose history entry records no frame count (#8977)', async () => {
    // Grok/fal entries carry only the requested duration; the renderer probes the file.
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', modelId: 'grok', duration: 6 }]);
    probeVideoGeometryResult.mockResolvedValueOnce({ status: 'ok', geometry: { width: 1280, height: 720, fps: 24, numFrames: 145, durationSec: 6.04 } });
    const [c] = await resolveSceneClips({ scenes: [{ sceneId: 's1', order: 0, videoHistoryId: 'h1' }] });
    expect(c).toMatchObject({ width: 1280, height: 720, inSec: 0 });
    expect(c.duration).toBeCloseTo(145 / 24, 6);
  });

  it('places a performance take at its edit in-point and never loops it (#8977)', async () => {
    // A 1.5s shot at song 20.0–21.5 generated from a padded 5.05s window
    // starting at 18.225: the shot occupies clip time 1.775–3.275.
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 121 }]);
    const scene = {
      sceneId: 's1', order: 0, videoHistoryId: 'h1', loop: true, shotMode: 'performance',
      startSec: 20, endSec: 21.5, beatAligned: true,
      takes: [{ takeId: 't1', kind: 'video', assetId: 'h1', shotInstruction: { shotMode: 'performance', edit: { inSec: 1.775, outSec: 3.275, targetSec: 1.5 } } }],
    };
    const [c] = await resolveSceneClips({ scenes: [scene] });
    expect(c).toMatchObject({ inSec: 1.775, outSec: 3.275, loop: false });
    // The authored span keeps the in-point through the beat-aligned snap, so
    // the ffmpeg trim cuts the exact sung frames.
    const [snapped] = beatSnapClips([c], [], { scenes: [scene] });
    expect(snapped.inSec).toBe(1.775);
    expect(snapped.outSec).toBeCloseTo(3.275, 9);
    const { args } = buildMusicVideoFfmpegArgs([snapped], '/music/song.wav', '/o.mp4');
    const fc = args[args.indexOf('-filter_complex') + 1];
    // 1.775s and 3.275s at 24 fps: start frame 43 (rounded), 36 frames long.
    expect(fc).toContain('trim=start_frame=43:end_frame=79');
    expect(args).not.toContain('-stream_loop');
  });
});

describe('renderMusicVideo mutex (#1760 re-entrancy guard)', () => {
  it('409s a second concurrent render for the same project', async () => {
    getProject.mockResolvedValue({ id: 'p1', name: 'P', trackId: 't1', status: 'ready', scenes: [{ sceneId: 's1', order: 0, videoHistoryId: 'h1' }] });
    loadHistory.mockResolvedValue([{ id: 'h1', filename: 'a.mp4', width: 768, height: 512, fps: 24, numFrames: 48 }]);
    getTrack.mockResolvedValue({ audioFilename: 'song.wav' });
    // The first call hangs in prep (findFfmpeg never resolves) so its synchronously
    // reserved PENDING slot stays claimed across the await window.
    findFfmpeg.mockReturnValue(new Promise(() => {}));
    const first = renderMusicVideo('p1'); // do NOT await — hangs after claiming PENDING
    first.catch(() => {}); // it never settles; suppress any rejection noise
    await new Promise((r) => setTimeout(r, 0)); // let the first call claim PENDING

    await expect(renderMusicVideo('p1')).rejects.toMatchObject({ status: 409, code: 'RENDER_IN_PROGRESS' });
    findFfmpeg.mockResolvedValue('/usr/bin/ffmpeg'); // restore for any later test
  });

  it('releases the slot when prep throws (no stale 409 on retry)', async () => {
    // Audio resolves (track present) so prep reaches the clip check and throws there.
    getProject.mockResolvedValue({ id: 'p2', name: 'P', status: 'ready', trackId: 't1', scenes: [] });
    getTrack.mockResolvedValue({ audioFilename: 'song.wav' });
    findFfmpeg.mockResolvedValue('/usr/bin/ffmpeg');
    loadHistory.mockResolvedValue([]);
    await expect(renderMusicVideo('p2')).rejects.toMatchObject({ code: 'NO_SCENE_CLIPS' });
    // The slot was released on the prep failure, so a retry reaches resolution
    // again (same throw, NOT a 409 from a stuck slot).
    await expect(renderMusicVideo('p2')).rejects.toMatchObject({ code: 'NO_SCENE_CLIPS' });
  });
});

describe('resolveMasterAudioPath', () => {
  it('resolves a linked track to its audio file', async () => {
    getTrack.mockResolvedValue({ audioFilename: 'song.wav' });
    const p = await resolveMasterAudioPath({ trackId: 't1' });
    expect(p).toMatch(/song\.wav$/);
  });

  it('resolves an uploaded audio filename', async () => {
    const p = await resolveMasterAudioPath({ uploadedAudioFilename: 'upload.mp3' });
    expect(p).toMatch(/upload\.mp3$/);
  });

  it('400s when the project has no audio', async () => {
    await expect(resolveMasterAudioPath({})).rejects.toMatchObject({ status: 400, code: 'NO_AUDIO' });
  });

  it('404s when the linked track is missing', async () => {
    getTrack.mockResolvedValue(null);
    await expect(resolveMasterAudioPath({ trackId: 't1' })).rejects.toMatchObject({ status: 404 });
  });

  it('404s when the audio file is gone', async () => {
    getTrack.mockResolvedValue({ audioFilename: 'song.wav' });
    existsSync.mockReturnValue(false);
    await expect(resolveMasterAudioPath({ trackId: 't1' })).rejects.toMatchObject({ status: 404, code: 'AUDIO_MISSING' });
  });
});

describe('frame-grid in-points (#9290)', () => {
  it('starts a footage piece at its in-point on the frame grid, and a still or zero in-point at frame 0', () => {
    const clips = [
      { sceneId: 'a', videoPath: '/v/a.mp4', width: 1280, height: 720, fps: 24, inSec: 2, outSec: 3, duration: 1, sourceSec: 4, loop: false },
      { sceneId: 'b', videoPath: '/v/b.mp4', width: 1280, height: 720, fps: 24, inSec: 0, outSec: 1, duration: 1, sourceSec: 4, loop: false },
      { sceneId: 'c', layer: 'card', inSec: 0, outSec: 1, duration: 1, cardText: 'X', cardColor: '#000000' },
    ];
    const { args } = buildMusicVideoFfmpegArgs(clips, '/a/song.wav', '/o/out.mp4');
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('trim=start_frame=48:end_frame=72');
    expect(graph).toContain('trim=end_frame=24');
  });
});

describe('partial-board production pilot rendering (#9351)', () => {
  it('keeps a late pilot on original song time without requiring bulk clips or a composition document', async () => {
    const project = { id: 'pilot-project', uploadedAudioFilename: 'example.wav', composition: { mode: 'document' },
      productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 25 }, audioAnalysis: { durationSec: 20, beats: [] },
      treatment: { shotDirections: [{ sceneId: 'pilot', medium: 'generated-footage' }] },
      scenes: [
        { sceneId: 'missing-first', startSec: 0, endSec: 10 },
        { sceneId: 'pilot', sectionIndex: 1, startSec: 10, endSec: 15, videoHistoryId: 'pilot-take', referenceImageId: 'plate.png' },
        { sceneId: 'missing-last', startSec: 15, endSec: 20 },
      ] };
    loadHistory.mockResolvedValue([{ id: 'pilot-take', filename: 'pilot.mp4', numFrames: 120, fps: 24, width: 768, height: 512 }]);
    const projected = productionPilotRenderProject(project, 'pilot');
    const plan = await planMusicVideoRender(projected);
    const excerpt = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, '/out.mp4',
      { audioDurationSec: 20, excerpt: { startSec: 10, endSec: 15 } });
    expect(excerpt.totalDuration).toBe(5);
    expect(excerpt.sections).toEqual([{ sceneId: 'pilot', layer: 'footage', startSec: 0, endSec: 5 }]);
    const graph = excerpt.args[excerpt.args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('trim=start=10:end=15');
    expect(graph).toContain('atrim=start=10:end=15');
    expect(project.scenes).toHaveLength(3);
    expect(project.composition.mode).toBe('document');
    expect(project.scenes[0].videoHistoryId).toBeUndefined();
  });
});

describe('cold open before the song', () => {
  const take = (id, numFrames) => ({ id, filename: `${id}.mp4`, numFrames, fps: 24, width: 768, height: 512 });
  const project = (preMusic) => ({ id: 'mv-cold', uploadedAudioFilename: 'example.wav', audioAnalysis: { durationSec: 8, beats: [0.5, 1, 1.5] },
    scenes: [
      { sceneId: 'song', order: 0, startSec: 0, endSec: 4, beatAligned: true, videoHistoryId: 'song-take', loop: false },
      { sceneId: 'booth', order: 1, startSec: 4, endSec: 8, videoHistoryId: 'booth-take', loop: false, preMusic },
    ] });

  // Uniquely catches a cold-open shot leaking onto the song's clock, or its length coming from song time.
  it('cuts the marked shots on their own length and leaves the song timeline to the rest', async () => {
    loadHistory.mockResolvedValue([take('song-take', 96), take('booth-take', 72)]);
    const plan = await planMusicVideoRender(project({ durationSec: 2.5 }));
    expect(plan.clips.map((c) => [c.sceneId, c.outSec - c.inSec])).toEqual([['song', 4]]);
    expect(plan.coldOpen.clips.map((c) => [c.sceneId, c.outSec - c.inSec])).toEqual([['booth', 2.5]]);
  });

  it('refuses a cold-open shot longer than its clip, naming it as a cold-open shot', async () => {
    loadHistory.mockResolvedValue([take('song-take', 96), take('booth-take', 24)]);
    await expect(planMusicVideoRender(project({ durationSec: 3 }))).rejects.toMatchObject({
      code: 'INSUFFICIENT_CLIP_COVERAGE', message: expect.stringMatching(/^Cold open shot 1 \(2s short\): longer than its clip/) });
  });
});

describe('draft plan tolerates short and missing clips (#24588)', () => {
  const take = (id, numFrames) => ({ id, filename: `${id}.mp4`, numFrames, fps: 24, width: 768, height: 512 });
  const scenes = [
    { sceneId: 'short', order: 0, startSec: 0, endSec: 4, beatAligned: true, videoHistoryId: 'short-take', loop: false },
    { sceneId: 'still-only', order: 1, startSec: 4, endSec: 6, referenceImageId: 'still.png' },
    { sceneId: 'nothing', order: 2, startSec: 6, endSec: 8 },
    { sceneId: 'full', order: 3, startSec: 8, endSec: 10, videoHistoryId: 'full-take', loop: false },
  ];
  const project = { id: 'mv-draft', uploadedAudioFilename: 'example.wav', audioAnalysis: { durationSec: 10 }, scenes };

  beforeEach(() => loadHistory.mockResolvedValue([take('short-take', 48), take('full-take', 48)]));

  it('holds a short clip, draws a clipless shot as its still, a picture-less one as black, and reports each, footage mode included', async () => {
    const plan = await planMusicVideoRender(project, { draft: true });
    expect(plan.problems).toEqual(expect.arrayContaining([
      { sceneId: 'nothing', kind: 'missing' },
      { sceneId: 'still-only', kind: 'still' },
      { sceneId: 'short', kind: 'held', shortBySec: 2 },
    ]));
    expect(plan.problems).toHaveLength(3);
    expect(plan.clips.map((c) => [c.sceneId, c.layer || 'footage', c.holdLastFrame === true])).toEqual([
      ['short', 'footage', true], ['still-only', 'still', false], ['nothing', 'card', false], ['full', 'footage', false],
    ]);
    expect(plan.clips[1].imagePath).toContain('still.png');
  });

  it('keeps refusing the same project for a final render', async () => {
    await expect(planMusicVideoRender(project)).rejects.toMatchObject({ code: 'INSUFFICIENT_CLIP_COVERAGE' });
  });

  it('keeps each shot on its place in the song: the clipless shot is a black hold, not a collapse (#24702)', async () => {
    const plan = await planMusicVideoRender(project, { draft: true });
    const built = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, '/o/out.mp4', { audioDurationSec: 10 });
    expect(built.sections.map((s) => [s.sceneId, s.startSec, s.endSec])).toEqual([
      ['short', 0, 4], ['still-only', 4, 6], ['nothing', 6, 8], ['full', 8, 10],
    ]);
    expect(built.sections[2].layer).toBe('card');
    expect(built.totalDuration).toBe(10);
  });
});

describe('draft excerpt keeps a shot with no picture on the song clock (#24702)', () => {
  const take = (id) => ({ id, filename: `${id}.mp4`, numFrames: 48, fps: 24, width: 768, height: 512 });
  const shots = (middle) => ({ id: 'mv-hold', uploadedAudioFilename: 'example.wav', audioAnalysis: { durationSec: 10 }, scenes: [
    { sceneId: 'one', order: 0, startSec: 0, endSec: 2, videoHistoryId: 'a', beatAligned: true, loop: false },
    { sceneId: 'bare', order: 1, beatAligned: true, ...middle },
    { sceneId: 'three', order: 2, startSec: 4, endSec: 8, videoHistoryId: 'b', beatAligned: true, loop: true },
    { sceneId: 'four', order: 3, startSec: 8, endSec: 10, videoHistoryId: 'c', beatAligned: true, loop: false },
  ] });
  beforeEach(() => loadHistory.mockResolvedValue([take('a'), take('b'), take('c')]));

  it('starts every shot at its authored time and covers the whole song', async () => {
    const plan = await planMusicVideoRender(shots({ startSec: 2, endSec: 4 }), { draft: true });
    expect(plan.problems).toEqual([{ sceneId: 'bare', kind: 'missing' }]);
    const built = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, '/o/out.mp4', { audioDurationSec: 10 });
    expect(built.sections.map((s) => [s.sceneId, s.layer, s.startSec])).toEqual([
      ['one', 'footage', 0], ['bare', 'card', 2], ['three', 'footage', 4], ['four', 'footage', 8],
    ]);
    expect(built.totalDuration).toBe(10);
  });

  it('plays the last two seconds as the last shot rather than refusing the range', async () => {
    const plan = await planMusicVideoRender(shots({ startSec: 2, endSec: 4 }), { draft: true });
    const probe = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, '/o/probe.mp4', { audioDurationSec: 10 });
    expect(excerptRangeFits(8, 10, probe.totalDuration, probe.fps)).toBe(true);
    const excerpt = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, '/o/out.mp4', { audioDurationSec: 10, excerpt: { startSec: 8, endSec: 10 } });
    expect(excerpt.sections.map((s) => s.sceneId)).toEqual(['four']);
  });

  it('cannot hold time for an untimed shot: it stays out and the report names it', async () => {
    const plan = await planMusicVideoRender(shots({}), { draft: true });
    expect(plan.problems).toEqual([{ sceneId: 'bare', kind: 'untimed' }]);
    expect(plan.clips.map((c) => c.sceneId)).toEqual(['one', 'three', 'four']);
  });

  it('still refuses a missing clip for a final render', async () => {
    const project = shots({ startSec: 2, endSec: 4, videoHistoryId: 'gone' });
    await expect(planMusicVideoRender(project)).rejects.toMatchObject({ code: 'MISSING_CLIPS' });
  });
});

describe('beat-graphic medium cutting (#14244)', () => {
  const beats = Array.from({ length: 40 }, (_, i) => i * 0.5);
  const project = (extra) => ({ id: 'mv-bg', uploadedAudioFilename: 'example.wav',
    audioAnalysis: { durationSec: 20, bpm: 120, beats, sections: [{ startSec: 0, endSec: 10, energy: 0.1 }, { startSec: 10, endSec: 20, energy: 0.9 }] },
    scenes: [
      { sceneId: 'quiet', order: 0, startSec: 0, endSec: 10, beatAligned: true, videoHistoryId: 'quiet-take', loop: false },
      { sceneId: 'loud', order: 1, startSec: 10, endSec: 20, beatAligned: true, videoHistoryId: 'loud-take', loop: false },
    ], ...extra });
  const take = (id) => ({ id, filename: `${id}.mp4`, numFrames: 480, fps: 24, width: 768, height: 512 });
  const quietPieces = (plan) => plan.clips.filter((c, i) => plan.clips.slice(0, i).reduce((sum, p) => sum + p.outSec - p.inSec, 0) < 10 - 1e-6).length;

  // Uniquely catches the medium failing to reach the render's cut, or a project with no medium changing its cut.
  it('cuts the quietest section at two beats, and leaves a project without a medium as it was', async () => {
    loadHistory.mockResolvedValue([take('quiet-take'), take('loud-take')]);
    const plain = await planMusicVideoRender(project({ composition: { mode: 'concat', cutting: 'intercut' } }));
    const graphic = await planMusicVideoRender(project({ productionMedium: 'beat-graphic', composition: { mode: 'concat', cutting: 'intercut' } }));
    const scene = await planMusicVideoRender(project({ productionMedium: 'beat-graphic', composition: { mode: 'concat', cutting: 'scene' } }));
    expect(quietPieces(plain)).toBeLessThanOrEqual(3);
    expect(quietPieces(graphic)).toBeGreaterThanOrEqual(8);
    expect(scene.clips).toHaveLength(2);
  });
});


describe('buildMusicVideoFfmpegArgs — storyboard pictures', () => {
  const still = (imagePath) => ({ sceneId: 's1', layer: 'still', imagePath, move: 'hold', inSec: 0, outSec: 2, duration: 2, sourceSec: 2 });
  const stillInputs = (imagePath) => {
    const { args } = buildMusicVideoFfmpegArgs([still(imagePath)], '/music/track.wav', '/out.mp4', { audioDurationSec: 30 });
    return args.slice(0, args.indexOf('-filter_complex'));
  };

  it('streams a GIF storyboard picture with -stream_loop and no -loop', () => {
    const inputs = stillInputs('/data/images/board.gif');
    expect(inputs).not.toContain('-loop');
    const at = inputs.indexOf('/data/images/board.gif');
    expect(inputs.slice(at - 5, at + 1)).toEqual(['-stream_loop', '-1', '-framerate', '24', '-i', '/data/images/board.gif']);
  });

  it('keeps the PNG storyboard picture on -loop 1 with its frame rate', () => {
    const inputs = stillInputs('/data/images/board.png');
    expect(inputs).not.toContain('-stream_loop');
    const at = inputs.indexOf('/data/images/board.png');
    expect(inputs.slice(at - 5, at + 1)).toEqual(['-loop', '1', '-framerate', '24', '-i', '/data/images/board.png']);
  });
});
