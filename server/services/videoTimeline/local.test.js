import { afterAll, describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, findFfprobe, probeMediaTags } from '../../lib/ffmpeg.js';
import { buildFfmpegArgs } from './local.js';

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
const dir = mkdtempSync(join(tmpdir(), 'portos-timeline-strip-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// buildFfmpegArgs consumes RESOLVED segments — resolveTimeline has already
// attached the on-disk path, the project-time `duration`, the probed
// `hasAudio`, and the canonical geometry.
const baseClip = (overrides = {}) => ({
  type: 'clip',
  index: 0,
  clipId: 'clip-1',
  videoPath: '/tmp/clip-1.mp4',
  inSec: 0,
  outSec: 4,
  duration: 4,
  width: 768,
  height: 512,
  fps: 24,
  hasAudio: true,
  fadeInSec: 0,
  fadeOutSec: 0,
  volume: 1,
  ...overrides,
});

// A resolved timeline whose geometry defaults to the first clip's, mirroring
// what resolveTimeline computes.
const lane = (segments, extra = {}) => ({
  segments,
  canonW: segments[0]?.width ?? 1280,
  canonH: segments[0]?.height ?? 720,
  fps: segments[0]?.fps ?? 24,
  ...extra,
});

// How a segment is fitted to its `frames` on the timeline's grid: at most a rounding pad, then exactly that long.
const fitPicture = (frames, pad = 2) => `tpad=stop_mode=clone:stop=${pad},trim=end_frame=${frames}`;
const fitSound = (samples) => `apad=whole_len=${samples},atrim=end_sample=${samples}`;

const fit768 = "scale='max(2,round(min(768,512*dar)/2)*2)':'max(2,round(min(512,768/dar)/2)*2)',pad=768:512:(ow-iw)/2:(oh-ih)/2,setsar=1";
const fit1024 = "scale='max(2,round(min(1024,576*dar)/2)*2)':'max(2,round(min(576,1024/dar)/2)*2)',pad=1024:576:(ow-iw)/2:(oh-ih)/2,setsar=1";

describe('buildFfmpegArgs', () => {
  it('throws on empty clip list', () => {
    expect(() => buildFfmpegArgs({ segments: [] }, '/out.mp4')).toThrow(/empty/i);
  });

  it('produces a single-clip filter_complex with audio passthrough', () => {
    const clips = [baseClip()];
    const { args, totalDuration, canonW, canonH } = buildFfmpegArgs(lane(clips), '/out.mp4');

    expect(totalDuration).toBe(4);
    expect(canonW).toBe(768);
    expect(canonH).toBe(512);

    const fcIdx = args.indexOf('-filter_complex');
    expect(fcIdx).toBeGreaterThan(-1);
    const filter = args[fcIdx + 1];

    // Single clip → only one input, audio uses the same input idx (0:a)
    expect(filter).toContain(`[0:v]${fit768}`);
    expect(filter).toContain('trim=start=0:end=4');
    expect(filter).toContain('[0:a]aresample=48000');
    expect(filter).toContain('atrim=start=0:end=4');
    // Final concat for n=1 still wraps the streams
    expect(filter).toContain('[v0][a0]concat=n=1:v=1:a=1[outv][outa]');
  });

  it('flips only the mirrored segment before fitting it to the canvas', () => {
    const { args } = buildFfmpegArgs(lane([baseClip({ mirror: true }), baseClip({ index: 1 })]), '/out.mp4');
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(filter).toContain(`[0:v]hflip,${fit768}`);
    expect(filter).toContain(`[1:v]${fit768},format=yuv420p,fps=24,trim=start=0:end=4,setpts=PTS-STARTPTS,${fitPicture(96)}[v1]`);
    expect(filter.match(/hflip/g)).toHaveLength(1);
  });

  it('inserts anullsrc inputs for clips without audio', () => {
    const clips = [
      baseClip({ hasAudio: false, duration: 3, outSec: 3 }),
      baseClip({ hasAudio: true, duration: 5, outSec: 5 }),
    ];
    const { args } = buildFfmpegArgs(lane(clips), '/out.mp4');

    // Inputs: -i clip0, -f lavfi -t 3 -i anullsrc..., -i clip1
    // Indices: 0 = clip0 video, 1 = silent stub, 2 = clip1 (with audio at 2:a)
    const inputs = args.slice(0, args.indexOf('-filter_complex'));
    expect(inputs.filter((a) => a === '-i')).toHaveLength(3);
    expect(inputs).toContain('-f');
    expect(inputs).toContain('lavfi');
    expect(inputs).toContain('anullsrc=channel_layout=stereo:sample_rate=48000');

    const filter = args[args.indexOf('-filter_complex') + 1];
    // Clip 0's video uses input 0; its audio uses input 1 (silent stub) and
    // is normalized to match the real-audio sample-format/layout so concat
    // accepts both branches.
    expect(filter).toContain(`[0:v]${fit768}`);
    expect(filter).toContain(`[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,${fitSound(144000)}[a0]`);
    // Clip 1's video uses input 2; its audio uses input 2 (real audio)
    expect(filter).toContain(`[2:v]${fit768}`);
    expect(filter).toContain('[2:a]aresample=48000');
  });

  it('encodes a 3-clip mixed-audio timeline correctly', () => {
    const clips = [
      baseClip({ hasAudio: true, inSec: 0, outSec: 2, duration: 2 }),
      baseClip({ hasAudio: false, inSec: 1, outSec: 4, duration: 3 }),
      baseClip({ hasAudio: true, inSec: 0.5, outSec: 3, duration: 2.5 }),
    ];
    const { args, totalDuration } = buildFfmpegArgs(lane(clips), '/out.mp4');

    expect(totalDuration).toBeCloseTo(7.5);

    const filter = args[args.indexOf('-filter_complex') + 1];
    // Final concat must include all 3 clip pairs in order
    expect(filter).toContain('[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[outv][outa]');
    // Trims preserve per-clip in/out
    expect(filter).toContain('trim=start=0:end=2');
    expect(filter).toContain('trim=start=1:end=4');
    expect(filter).toContain('trim=start=0.5:end=3');
  });

  it('uses canonical dims from the first clip for scale+pad on every clip', () => {
    const clips = [
      baseClip({ width: 1024, height: 576 }),
      baseClip({ width: 768, height: 512 }), // different — should still be padded to 1024x576
    ];
    const { args, canonW, canonH } = buildFfmpegArgs(lane(clips), '/out.mp4');
    expect(canonW).toBe(1024);
    expect(canonH).toBe(576);
    const filter = args[args.indexOf('-filter_complex') + 1];
    // Both video chains scale to 1024:576
    expect(filter).toContain(`[0:v]${fit1024}`);
    expect(filter).toContain(`[1:v]${fit1024}`);
  });

  it('emits encoder + faststart + progress flags', () => {
    const { args } = buildFfmpegArgs(lane([baseClip()]), '/out.mp4');
    expect(args).toContain('-c:v');
    expect(args).toContain('libx264');
    expect(args).toContain('-c:a');
    expect(args).toContain('aac');
    expect(args).toContain('-movflags');
    expect(args).toContain('+faststart');
    expect(args).toContain('-progress');
    expect(args).toContain('pipe:2');
    expect(args[args.length - 1]).toBe('/out.mp4');
  });

  it('strips source container tags as output options, after every input and before the output path', () => {
    const { args } = buildFfmpegArgs(lane([baseClip()]), '/out.mp4');
    const strip = args.indexOf('-map_metadata');
    expect(strip).toBeGreaterThan(args.lastIndexOf('-i'));
    expect(args.slice(strip, strip + 6)).toEqual(['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1']);
    expect(strip).toBeLessThan(args.indexOf('-y'));
  });
});

// --- Layered lanes (schemaVersion 2) -----------------------------------

const stillSegment = (overrides = {}) => ({
  type: 'still',
  index: 0,
  assetKind: 'images',
  assetFile: 'plate.png',
  assetPath: '/data/images/plate.png',
  duration: 3,
  fadeInSec: 0,
  fadeOutSec: 0,
  ...overrides,
});

const filterOf = (args) => args[args.indexOf('-filter_complex') + 1];

describe('buildFfmpegArgs — stills in the video lane', () => {
  it('loops a still for exactly its hold and normalizes it to the canonical geometry', () => {
    const { args, totalDuration, canonW, canonH } = buildFfmpegArgs({
      segments: [baseClip({ width: 1024, height: 576, fps: 30 }), stillSegment()],
      canonW: 1024, canonH: 576, fps: 30,
    }, '/out.mp4');

    expect(totalDuration).toBe(7);
    expect(canonW).toBe(1024);
    expect(canonH).toBe(576);

    const inputs = args.slice(0, args.indexOf('-filter_complex'));
    // clip (0) + its real audio, then the still (1) + an anullsrc stub (2).
    expect(inputs).toContain('-loop');
    expect(inputs).toContain('/data/images/plate.png');

    const filter = filterOf(args);
    // The still is scaled/padded to the SAME canvas as the clip, and forced to
    // yuv420p so concat's link parameters match.
    expect(filter).toContain(`[1:v]${fit1024}`);
    expect(filter).toContain('format=yuv420p');
    expect(filter).toContain('trim=start=0:end=3');
    // A still has no audio of its own — it gets the silent stub.
    expect(filter).toContain(`[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,${fitSound(144000)}[a1]`);
    expect(filter).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]');
  });

  it('falls back to 720p24 for a stills-only project rather than inheriting undefined geometry', () => {
    const { args, canonW, canonH, fps } = buildFfmpegArgs({ segments: [stillSegment()] }, '/out.mp4');
    expect(canonW).toBe(1280);
    expect(canonH).toBe(720);
    expect(fps).toBe(24);
    expect(filterOf(args)).toContain("scale='max(2,round(min(1280,720*dar)/2)*2)':'max(2,round(min(720,1280/dar)/2)*2)',pad=1280:720");
  });
});

describe('buildFfmpegArgs — fades', () => {
  it('emits video and audio fades anchored to the segment, not the source', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ inSec: 2, outSec: 6, duration: 4, fadeInSec: 0.5, fadeOutSec: 1 })],
    }, '/out.mp4').args);

    // setpts rebases the segment to t=0, so the fades are relative to that.
    expect(filter).toContain(`setpts=PTS-STARTPTS,${fitPicture(96)},fade=t=in:st=0:d=0.5,fade=t=out:st=3:d=1[v0]`);
    expect(filter).toContain(`asetpts=PTS-STARTPTS,${fitSound(192000)},afade=t=in:st=0:d=0.5,afade=t=out:st=3:d=1[a0]`);
  });

  it('omits fade filters entirely when both fades are zero', () => {
    const filter = filterOf(buildFfmpegArgs({ segments: [baseClip()] }, '/out.mp4').args);
    expect(filter).not.toContain('fade=');
  });

  it('applies the clip volume multiplier to the segment audio', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ volume: 0.5 })], clipVolume: 0.5,
    }, '/out.mp4').args);
    expect(filter).toContain('volume=0.25');
  });

  it('leaves a silent stub un-shaped — there is nothing to fade or attenuate', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ hasAudio: false, fadeInSec: 1, fadeOutSec: 1, volume: 0.2 })], clipVolume: 0.5,
    }, '/out.mp4').args);
    expect(filter).toContain(`[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,${fitSound(192000)}[a0]`);
    expect(filter).not.toContain('afade=');
  });

  it('gives a muted clip the same silent stub instead of its own sound', () => {
    for (const muted of [{ segments: [baseClip({ volume: 0, speedFps: -8, duration: 6 })] }, { segments: [baseClip()], clipVolume: 0 }]) {
      const { args } = buildFfmpegArgs(muted, '/out.mp4');
      expect(args).toContain('anullsrc=channel_layout=stereo:sample_rate=48000');
      expect(filterOf(args)).not.toMatch(/\[0:a\]|atempo/);
    }
  });
});

describe('buildFfmpegArgs — overlay lane', () => {
  const overlay = (overrides = {}) => ({
    type: 'image',
    assetKind: 'images',
    assetFile: 'logo.png',
    assetPath: '/data/images/logo.png',
    startSec: 1,
    durationSec: 2,
    x: 0.5,
    y: 0.25,
    width: 0.25,
    opacity: 1,
    fadeInSec: 0,
    fadeOutSec: 0,
    ...overrides,
  });

  it('composites over the concat output, gated to its window and sized against the canvas', () => {
    const { args } = buildFfmpegArgs({
      segments: [baseClip({ width: 800, height: 400, duration: 4 })],
      overlays: [overlay()],
      canonW: 800, canonH: 400, fps: 24,
    }, '/out.mp4');
    const filter = filterOf(args);

    // The concat now feeds an intermediate label, not [outv].
    expect(filter).toContain('concat=n=1:v=1:a=1[cv][outa]');
    // 0.25 × 800 = 200 wide, -2 keeps the derived height even.
    expect(filter).toContain('[1:v]scale=200:-2,fps=24,format=rgba[ov0]');
    expect(filter).toContain("[cv][ov0]overlay=x=400:y=100:eof_action=pass:enable='between(n,24,71)'[outv]");

    // The overlay input is looped for the WHOLE timeline so overlay() never
    // stalls waiting on a late-starting secondary stream.
    const inputs = args.slice(0, args.indexOf('-filter_complex'));
    const loopIdx = inputs.lastIndexOf('-loop');
    expect(inputs.slice(loopIdx, loopIdx + 6)).toEqual(['-loop', '1', '-t', '4', '-i', '/data/images/logo.png']);
  });

  it('selects the window by frame number when its times do not round cleanly', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ duration: 4, outSec: 4 })],
      overlays: [overlay({ startSec: 26 / 24, durationSec: 1 })],
      canonW: 800, canonH: 400, fps: 24,
    }, '/out.mp4').args);
    expect(filter).toContain("enable='between(n,26,49)'");
  });

  it('drives partial opacity and alpha fades on the shared timeline clock', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ duration: 6, outSec: 6 })],
      overlays: [overlay({ startSec: 2, durationSec: 3, opacity: 0.5, fadeInSec: 0.5, fadeOutSec: 1 })],
    }, '/out.mp4').args);

    expect(filter).toContain('colorchannelmixer=aa=0.5');
    // Fade-in starts at the overlay's PROJECT start, not 0 — the input runs
    // for the whole timeline.
    expect(filter).toContain('fade=t=in:st=2:d=0.5:alpha=1');
    expect(filter).toContain('fade=t=out:st=4:d=1:alpha=1');
  });

  it('chains multiple overlays so each composites onto the previous result', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip()],
      overlays: [overlay(), overlay({ assetFile: 'badge.png', assetPath: '/data/images/badge.png', startSec: 0 })],
    }, '/out.mp4').args);

    expect(filter).toContain('[cv][ov0]overlay=');
    expect(filter).toContain('[ovc0]');
    expect(filter).toContain('[ovc0][ov1]overlay=');
    expect(filter.match(/\[outv\]/g)).toHaveLength(1);
  });
});

describe('buildFfmpegArgs — audio bed', () => {
  const bed = (overrides = {}) => ({
    assetKind: 'music',
    assetFile: 'bed.mp3',
    assetPath: '/data/music/bed.mp3',
    startSec: 0,
    offsetSec: 0,
    durationSec: 4,
    volume: 1,
    fadeInSec: 0,
    fadeOutSec: 0,
    ...overrides,
  });

  it('mixes a bed under the lane audio without normalizing the levels down', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip()], audioTracks: [bed()],
    }, '/out.mp4').args);

    expect(filter).toContain('concat=n=1:v=1:a=1[outv][ca]');
    expect(filter).toContain('[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start=0:end=4,asetpts=PTS-STARTPTS[bed0]');
    expect(filter).toContain('[ca][bed0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[outa]');
  });

  it('boosts only the chosen bed and limits the sum without delaying it', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip()], audioTracks: [bed(), bed({ volume: 3.981 })],
    }, '/out.mp4').args);
    expect(filter).toContain('asetpts=PTS-STARTPTS[bed0]');
    expect(filter).toContain('volume=3.981[bed1]');
    expect(filter).toContain('normalize=0[bedmix];[bedmix]alimiter=limit=0.8414:level=disabled:latency=1');
  });

  it('trims from the source offset, shapes, then delays to the project start', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ duration: 10, outSec: 10 })],
      audioTracks: [bed({ startSec: 2.5, offsetSec: 30, durationSec: 5, volume: 0.4, fadeInSec: 1, fadeOutSec: 2 })],
    }, '/out.mp4').args);

    // Fades are on the track's own clock (post-atrim), so they come BEFORE adelay.
    expect(filter).toContain('atrim=start=30:end=35,asetpts=PTS-STARTPTS,volume=0.4,afade=t=in:st=0:d=1,afade=t=out:st=3:d=2,adelay=2500|2500[bed0]');
  });

  it('mixes several beds in one amix pass', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip()],
      audioTracks: [bed(), bed({ assetFile: 'sfx.wav', assetPath: '/data/audio/sfx.wav', assetKind: 'audio' })],
    }, '/out.mp4').args);
    expect(filter).toContain('[ca][bed0][bed1]amix=inputs=3:');
  });
});

describe('buildFfmpegArgs — combined lanes and input indexing', () => {
  it('keeps input indices consistent across silent stubs, overlays and beds', () => {
    const { args } = buildFfmpegArgs({
      segments: [
        baseClip({ hasAudio: false, duration: 2, outSec: 2 }), // input 0 (video) + 1 (anullsrc)
        stillSegment({ duration: 1 }),                          // input 2 (still) + 3 (anullsrc)
        baseClip({ hasAudio: true, duration: 3, outSec: 3 }),   // input 4 (video + audio)
      ],
      overlays: [{
        type: 'image', assetKind: 'images', assetFile: 'logo.png', assetPath: '/logo.png',
        startSec: 0, durationSec: 1, x: 0, y: 0, width: 0.5, opacity: 1, fadeInSec: 0, fadeOutSec: 0,
      }],                                                       // input 5
      audioTracks: [{
        assetKind: 'music', assetFile: 'bed.mp3', assetPath: '/bed.mp3',
        startSec: 0, offsetSec: 0, durationSec: 2, volume: 1, fadeInSec: 0, fadeOutSec: 0,
      }],                                                       // input 6
      canonW: 768, canonH: 512, fps: 24,
    }, '/out.mp4');

    const filter = filterOf(args);
    expect(filter).toContain(`[0:v]${fit768}`);
    expect(filter).toContain('[1:a]aresample=48000');
    expect(filter).toContain(`[2:v]${fit768}`);
    expect(filter).toContain('[3:a]aresample=48000');
    expect(filter).toContain(`[4:v]${fit768}`);
    expect(filter).toContain('[4:a]aresample=48000');
    expect(filter).toContain('[5:v]scale=384:-2');
    expect(filter).toContain('[6:a]aresample=48000');
    // Both post-lanes are present, so concat feeds intermediate labels.
    expect(filter).toContain('concat=n=3:v=1:a=1[cv][ca]');
    expect(args).toContain('[outv]');
    expect(args).toContain('[outa]');
  });

  it('tags BT.709 so a re-encoded still cannot decode with a different colour guess than the clips beside it', () => {
    const { args } = buildFfmpegArgs(lane([baseClip(), stillSegment()]), '/out.mp4');
    expect(args).toContain('-color_primaries');
    expect(args).toContain('-colorspace');
    expect(args[args.indexOf('-color_trc') + 1]).toBe('bt709');
  });

  it('falls back to the default canvas when the timeline carries no geometry', () => {
    // resolveTimeline always supplies canonW/H/fps; this is the last-resort
    // guard, not a second place that derives geometry from the segments.
    const { canonW, canonH, fps } = buildFfmpegArgs({ segments: [baseClip({ width: 1920, height: 1080, fps: 60 })] }, '/out.mp4');
    expect([canonW, canonH, fps]).toEqual([1280, 720, 24]);
  });

  it('rounds float noise out of the graph instead of leaking it', () => {
    const filter = filterOf(buildFfmpegArgs({
      segments: [baseClip({ inSec: 0.1, outSec: 0.3, duration: 0.2, fadeOutSec: 0.1 })],
    }, '/out.mp4').args);
    // 0.3 - 0.1 === 0.19999999999999998 in IEEE 754.
    // The fade ends with the segment's five frames.
    expect(filter).toContain('trim=start=0.1:end=0.3');
    expect(filter).toContain('fade=t=out:st=0.108333:d=0.1');
  });
});

describe('buildFfmpegArgs — BT.709 frame tagging', () => {
  const TAG = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709';

  it('stamps the frames as well as the container when the build supports setparams', () => {
    // From ffmpeg 8 the encoder reads colour off the FRAMES and overrides the
    // container flags, so the flags alone still decode washed-out.
    const filter = filterOf(buildFfmpegArgs(lane([baseClip()]), '/out.mp4', { colorTagFilter: TAG }).args);
    expect(filter).toContain('concat=n=1:v=1:a=1[vpre][outa]');
    expect(filter).toContain(`[vpre]${TAG}[outv]`);
  });

  it('tags after the overlay composite, not before it', () => {
    const filter = filterOf(buildFfmpegArgs(lane([baseClip()], {
      overlays: [{
        type: 'image', assetKind: 'images', assetFile: 'logo.png', assetPath: '/logo.png',
        startSec: 0, durationSec: 1, x: 0, y: 0, width: 0.5, opacity: 1, fadeInSec: 0, fadeOutSec: 0,
      }],
    }), '/out.mp4', { colorTagFilter: TAG }).args);
    expect(filter).toContain('[cv][ov0]overlay=');
    expect(filter).toContain('[vpre]');
    expect(filter.indexOf('overlay=')).toBeLessThan(filter.indexOf(`[vpre]${TAG}`));
  });

  it('emits the minimal graph unchanged on a build without the filter', () => {
    const { args } = buildFfmpegArgs(lane([baseClip()]), '/out.mp4', { colorTagFilter: null });
    expect(filterOf(args)).toContain('concat=n=1:v=1:a=1[outv][outa]');
    expect(filterOf(args)).not.toContain('setparams');
    // The container flags need no probe and are always emitted.
    expect(args).toContain('-color_primaries');
  });
});

describe('buildFfmpegArgs — an overlay clamped by the timeline end', () => {
  const clampedOverlay = {
    type: 'image', assetKind: 'images', assetFile: 'logo.png', assetPath: '/logo.png',
    startSec: 4.5, durationSec: 3, x: 0, y: 0, width: 0.5, opacity: 1, fadeInSec: 0, fadeOutSec: 2,
  };

  it('compresses the fade-out into the visible window so the ramp completes', () => {
    // The window is cut from 3s to 0.5s; keeping d=2 would leave the overlay
    // at ~75% when `enable` cuts it off — a pop on the final frame, and a
    // divergence from the preview, which ramps to zero at the end.
    const filter = filterOf(buildFfmpegArgs(lane([baseClip({ duration: 5, outSec: 5 })], {
      overlays: [clampedOverlay],
    }), '/out.mp4').args);

    expect(filter).toContain('fade=t=out:st=4.5:d=0.5:alpha=1');
    // Up to the cut's last frame (119 of 120).
    expect(filter).toContain("enable='between(n,108,119)'");
  });

  it('leaves an overlay that fits on its authored ramp', () => {
    const filter = filterOf(buildFfmpegArgs(lane([baseClip({ duration: 30, outSec: 30 })], {
      overlays: [clampedOverlay],
    }), '/out.mp4').args);
    expect(filter).toContain('fade=t=out:st=5.5:d=2:alpha=1');
  });

  it('freezes the last frame and pads the audio with silence for a held clip, leaving other clips untouched', () => {
    const held = baseClip({ outSec: 4, holdSec: 0.5, duration: 4.5 });
    const { args, totalDuration } = buildFfmpegArgs(lane([held, baseClip({ index: 1, videoPath: '/tmp/clip-2.mp4' })]), '/out.mp4');
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(totalDuration).toBe(8.5);
    expect(filter).toContain(`trim=start=0:end=4,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.5,${fitPicture(108)}[v0]`);
    expect(filter).toContain(`atrim=start=0:end=4,asetpts=PTS-STARTPTS,${fitSound(216000)}[a0]`);
    // The second clip has no hold, so its picture gets the rounding pad alone.
    const second = filter.split(';').filter(part => part.endsWith('[v1]') || part.endsWith('[a1]')).join(';');
    expect(second).not.toContain('stop_duration');
  });

  it('fades out at the end of the held span and sizes a silent stub to it', () => {
    const held = baseClip({ hasAudio: false, outSec: 4, holdSec: 1, duration: 5, fadeOutSec: 1 });
    const { args } = buildFfmpegArgs(lane([held]), '/out.mp4');
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(filter).toContain(`tpad=stop_mode=clone:stop_duration=1,${fitPicture(120)},fade=t=out:st=4:d=1`);
    expect(args.join(' ')).toContain('-t 5 -i anullsrc');
  });

  it('applies reverse and speedFps filters to both video and audio streams', () => {
    const timed = baseClip({ outSec: 6, speedFps: 12, reverse: true, duration: 4 });
    const { args } = buildFfmpegArgs(lane([timed]), '/out.mp4');
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(filter).toContain(`trim=start=0:end=6,setpts=PTS-STARTPTS,reverse,setpts=PTS/1.5,fps=24,${fitPicture(96, 3)}[v0]`);
    expect(filter).toContain(`atrim=start=0:end=6,asetpts=PTS-STARTPTS,areverse,atempo=1.5,${fitSound(192000)}[a0]`);
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('film framing through real ffmpeg', () => {
  const run = (...args) => execFileSync(ffmpeg, ['-v', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const render = (segments, w, h) => {
    const path = join(dir, `frame-${w}x${h}.mp4`);
    const { args, notes } = buildFfmpegArgs(lane(segments, { canonW: w, canonH: h, fps: 24 }), path);
    expect(notes).toEqual([]);
    run(...args);
    const probe = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,sample_aspect_ratio', '-of', 'json', path]);
    expect(JSON.parse(probe).streams[0]).toMatchObject({ width: w, height: h, sample_aspect_ratio: '1:1' });
    const pixels = run('-i', path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
    return (frame, x, y) => pixels[(frame * h + y) * w + x];
  };

  it('fits or crops the displayed widescreen picture from anamorphic PAL footage', () => {
    const videoPath = join(dir, 'pal.mp4');
    run('-f', 'lavfi', '-i', 'color=white:s=720x576:r=24:d=1,setsar=64/45', '-c:v', 'libx264', videoPath);
    const clip = baseClip({ videoPath, sourceSec: 1, hasAudio: false, duration: 1, outSec: 1 });
    const sample = render([clip, { ...clip, crop: { x: 50, y: 50 } }], 160, 120);
    // 16:9 fills the width with 15 dark rows above and below. A crop fills both axes.
    expect(sample(12, 80, 8)).toBeLessThan(15);
    expect(sample(12, 2, 18)).toBeGreaterThan(240);
    expect(sample(36, 2, 8)).toBeGreaterThan(240);
  });

  it('keeps the selected side of a wide take throughout a mirrored portrait dissolve and a reversed hold', () => {
    const videoPath = join(dir, 'sides.mp4');
    run('-f', 'lavfi', '-i', 'color=black:s=160x90:r=24:d=3,drawbox=w=80:h=90:c=white:t=fill', '-c:v', 'libx264', videoPath);
    const clip = baseClip({ videoPath, sourceSec: 3, hasAudio: false, duration: 1, outSec: 1 });
    const sample = render([
      { ...clip, crop: { x: 0, y: 50 }, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.5 } },
      { ...clip, inSec: 1, outSec: 2, mirror: true, crop: { x: 100, y: 50 } },
      { ...clip, crop: { x: 100, y: 50 }, reverse: true, holdSec: 0.5, duration: 1.5 },
    ], 54, 96);
    // Both sides of the dissolve use the white half, including footage outside the trims.
    for (const frame of [0, 23, 24, 46]) expect(sample(frame, 48, 6)).toBeGreaterThan(240);
    for (const frame of [50, 81]) expect(sample(frame, 6, 48)).toBeLessThan(15);
  });

  it('fills a 4:3 canvas from the bottom of a tall still and preserves the whole picture when crop is absent', () => {
    const assetPath = join(dir, 'tall.png');
    run('-f', 'lavfi', '-i', 'color=black:s=90x160,drawbox=y=80:w=90:h=80:c=white:t=fill', '-frames:v', '1', assetPath);
    const still = stillSegment({ assetPath, duration: 1 });
    const sample = render([{ ...still, crop: { x: 50, y: 100 } }, still], 120, 90);
    expect(sample(12, 5, 5)).toBeGreaterThan(240);
    expect(sample(36, 5, 80)).toBeLessThan(15);
    expect(sample(36, 60, 80)).toBeGreaterThan(240);
  });
});

// Real encode through the timeline export's own argument builder: a one-second tagged first clip (fake values).
describe.skipIf(!ffmpeg || !ffprobe)('timeline export over a tagged clip (#25714)', () => {
  const tagKeys = async (path) => {
    const tags = await probeMediaTags(path);
    expect(tags).not.toBeNull();
    return Object.keys(tags).filter((key) => /^(location|title|comment)/i.test(key)).sort();
  };

  it('drops the first clip\'s location, title and comment tags from the exported file', async () => {
    const clipPath = join(dir, 'tagged-clip.mp4');
    execFileSync(ffmpeg, ['-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1:r=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
      '-metadata', 'location=+37.7749-122.4194/', '-metadata', 'title=Example Title', '-metadata', 'comment=Example Comment',
      '-y', clipPath]);
    expect(await tagKeys(clipPath)).toEqual(expect.arrayContaining(['location', 'title', 'comment']));

    const outPath = join(dir, 'timeline-export.mp4');
    const clip = baseClip({ videoPath: clipPath, inSec: 0, outSec: 1, duration: 1, width: 64, height: 64, fps: 10 });
    const { args } = buildFfmpegArgs(lane([clip], { canonW: 64, canonH: 64, fps: 10 }), outPath);
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });

    expect(await tagKeys(outPath)).toEqual([]);
    expect(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'csv=p=0', outPath], { encoding: 'utf8' }).trim().split('\n')).toHaveLength(2);
  });
});

describe('buildFfmpegArgs — GIF and AVIF pictures', () => {
  it('streams a GIF or AVIF still with -stream_loop and never passes -loop to it', () => {
    for (const assetPath of ['/data/images/anim.gif', '/data/images/plate.avif']) {
      const { args } = buildFfmpegArgs(lane([baseClip(), stillSegment({ assetPath, assetFile: assetPath.split('/').pop() })]), '/out.mp4');
      const inputs = args.slice(0, args.indexOf('-filter_complex'));
      const at = inputs.indexOf(assetPath);
      expect(inputs.slice(at - 5, at + 1)).toEqual(['-stream_loop', '-1', '-t', '3', '-i', assetPath]);
      expect(inputs).not.toContain('-loop');
    }
  });

  it('streams a GIF overlay for the whole timeline', () => {
    const { args } = buildFfmpegArgs({
      segments: [baseClip({ duration: 4, outSec: 4 })],
      overlays: [{ assetPath: '/data/images/badge.gif', assetFile: 'badge.gif', startSec: 1, durationSec: 2, x: 0, y: 0, width: 0.25, opacity: 1, fadeInSec: 0, fadeOutSec: 0 }],
      canonW: 768, canonH: 512, fps: 24,
    }, '/out.mp4');
    const inputs = args.slice(0, args.indexOf('-filter_complex'));
    expect(inputs.slice(-6)).toEqual(['-stream_loop', '-1', '-t', '4', '-i', '/data/images/badge.gif']);
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('timeline render with a GIF still (real ffmpeg)', () => {
  it('renders a GIF still for its held duration', async () => {
    const gifPath = join(dir, 'held.gif');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.4:r=5', '-y', gifPath]);
    const clipPath = join(dir, 'gif-timeline-clip.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', clipPath]);

    const outPath = join(dir, 'gif-still-timeline.mp4');
    const clip = baseClip({ videoPath: clipPath, inSec: 0, outSec: 1, duration: 1, width: 64, height: 64, fps: 10 });
    const { args } = buildFfmpegArgs(lane([clip, stillSegment({ assetPath: gifPath, assetFile: 'held.gif', duration: 2 })], { canonW: 64, canonH: 64, fps: 10 }), outPath);
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });

    const seconds = Number(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', outPath], { encoding: 'utf8' }).trim());
    expect(seconds).toBeGreaterThan(2.8);
    expect(seconds).toBeLessThan(3.3);
  });
});
