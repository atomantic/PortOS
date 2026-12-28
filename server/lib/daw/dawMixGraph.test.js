import { describe, expect, it } from 'vitest';
import { findFfmpeg } from '../ffmpeg/discovery.js';
import { runFfmpegProcess } from '../ffmpeg/process.js';
import { dawSessionSchema, dawPatchSchema } from './dawValidation.js';
import { orderDawReturns } from './dawReturnRouting.js';
import { buildAutomationExpr, planDawLaneGraph, planDawMixGraph, selectDawLanes } from './dawMixGraph.js';

const ffmpeg = await findFfmpeg();
const clip = { id: 'clip', label: 'Loop', audioFilename: 'tone.wav', startSec: 1, durationSec: 3, inSec: 0.5, outSec: 1.5 };
const lane = (id, extra = {}) => ({ id, name: id, kind: 'audio', clips: [clip], ...extra });
const session = (settings = {}) => dawSessionSchema.parse({ title: 'Mix', ...settings });

describe('DAW validation', () => {
  it.each([
    { audioFilename: '../tone.wav' }, { audioFilename: '..\\tone.wav' }, { audioFilename: 'C:tone.wav' },
    { audioFilename: 'tone.aac' }, { audioFilename: '.wav' },
    { inSec: 2 }, { durationSec: -1 }, { fadeOutSec: 4 }, { gainDb: -61 }, { playbackRate: 5 },
  ])('rejects invalid clips %j', (override) => {
    expect(() => session({ lanes: [lane('n', { clips: [{ ...clip, ...override }] })] })).toThrow();
  });

  it('checks routing and strict fields on the final arrangement', () => {
    expect(() => session({ lanes: [lane('a', { duckByLaneId: 'b' }), lane('b', { duckByLaneId: 'a' })] })).toThrow(/circular/);
    expect(() => session({ lanes: [lane('a', { groupId: 'missing' })] })).toThrow(/group/);
    expect(() => session({ lanes: [lane('a', { pan: 1.01 })] })).toThrow();
    expect(() => session({ sampleRate: 44100 })).toThrow();
    expect(() => session({ unknown: true })).toThrow();
    expect(dawPatchSchema.parse({ title: 'Rename' })).toEqual({ title: 'Rename' });
  });
});

describe('DAW render planning', () => {
  it('applies mute over solo for lanes and buses, then filters to requested lanes', () => {
    const mix = session({
      groups: [{ id: 'g', name: 'Bus', solo: true }, { id: 'm', name: 'Muted', muted: true }],
      lanes: [
        lane('a', { groupId: 'g' }), lane('b', { groupId: 'g', muted: true }), lane('c'),
        lane('d', { groupId: 'm', solo: true }), lane('e', { solo: true }), lane('f', { solo: true, muted: true }),
      ],
    });
    expect(selectDawLanes(mix).map((item) => item.id)).toEqual(['a', 'e']);
    expect(selectDawLanes(mix, ['c', 'e']).map((item) => item.id)).toEqual(['e']);
  });

  it('only lets a compiled track solo on an active Synth lane filter bounce lanes', () => {
    const synth = lane('synth', { kind: 'synth', clips: [], synthSource: 'score', synthMix: { solo: ['kick'] } });
    const audio = lane('audio');
    const mix = session({ lanes: [synth, audio] });
    const trackNames = new Map([['synth', ['kick', 'bass']]]);
    const ids = (lanes) => lanes.map((item) => item.id);
    expect(ids(selectDawLanes(mix, undefined, trackNames))).toEqual(['synth']);
    expect(ids(selectDawLanes(mix, ['audio'], trackNames))).toEqual([]);
    expect(ids(selectDawLanes(mix, undefined, new Map([['synth', ['bass']]])))).toEqual(['synth', 'audio']);
    expect(ids(selectDawLanes({ ...mix, importedCodeInert: true }, undefined, trackNames))).toEqual(['audio']);
    expect(ids(selectDawLanes({ ...mix, lanes: [{ ...audio, synthMix: synth.synthMix }] }, undefined, new Map([['audio', ['kick']]])))).toEqual(['audio']);
  });

  it('splits one input for multiple clips and plans trim, looping, tempo, fades, delay, pan and EQ', () => {
    const [track] = session({ lanes: [lane('a', {
      gainDb: -3, pan: -0.5, eq: { lowDb: 2, midDb: -3, highDb: 4 },
      clips: [clip, { ...clip, id: 'second', startSec: 3.125, loop: true, playbackRate: 0.25, fadeInSec: 0.1, fadeOutSec: 0.2 }],
    })] }).lanes;
    const plan = planDawLaneGraph(track);
    expect(plan.inputs).toEqual(['tone.wav']);
    expect(plan).toEqual(planDawLaneGraph(track));
    for (const filter of [
      '[0:a:0]asplit=2[in0][in1]', 'atrim=start_sample=24000:end_sample=72000', 'aloop=loop=-1:size=48000',
      'atempo=0.5,atempo=0.5', 'afade=t=in:ss=0:ns=4800', 'afade=t=out:ss=134400:ns=9600', 'adelay=6000S',
      'anullsrc=r=48000:cl=stereo,atrim=end_sample=144000', 'concat=n=2:v=0:a=1',
      'amix=inputs=2', 'volume=-3dB', 'pan=stereo|c0=1*c0|c1=0.5*c1',
      'bass=f=120:g=2', 'equalizer=f=1000:t=o:w=1:g=-3', 'treble=f=6000:g=4',
    ]) expect(plan.graph).toContain(filter);
  });

  it('splits a shared key, mixes buses before the master and crops every output at the same sample', () => {
    const mix = session({
      groups: [{ id: 'g', name: 'Bus', gainDb: -2 }],
      lanes: [lane('a', { groupId: 'g', duckByLaneId: 'c', duckAmount: 0.5 }),
        lane('b', { groupId: 'g', duckByLaneId: 'c', duckAmount: 1 }), lane('c')],
      master: { gainDb: 1, eq: { highDb: -1 } },
    });
    const planned = planDawMixGraph({ ...mix, range: { startSec: 1.01, endSec: 3 }, stems: true });
    expect(planned.graph).toContain('asplit=3[lane2][key0][key1]');
    expect(planned.graph).toContain('[p0][key0]sidechaincompress=threshold=0.0625:ratio=6.5');
    expect(planned.graph).toContain('[lane0][lane1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,volume=-2dB');
    expect(planned.graph).toContain('volume=1dB,treble=f=6000:g=-1,aresample=192000,alimiter=');
    expect(planned.graph.match(/atrim=start_sample=48480:end_sample=144000/g)).toHaveLength(3);
    expect(planned.stems).toEqual([{ id: 'g', kind: 'group', label: '[stem0]' }, { id: 'c', kind: 'lane', label: '[stem1]' }]);
  });
});

describe('DAW automation validation and FFmpeg filter graphs', () => {
  it('defaults automation to {} and validates target ranges, hold-only mute, and strictly increasing times', () => {
    const base = session({ lanes: [lane('a')], groups: [{ id: 'g', name: 'Bus' }] });
    expect(base.lanes[0].automation).toEqual({});
    expect(base.groups[0].automation).toEqual({});
    expect(base.master.automation).toEqual({});

    const valid = session({
      lanes: [lane('a', {
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -12, shape: 'linear' }, { atSec: 2, value: 0, shape: 'hold' }] },
          pan: { enabled: true, points: [{ atSec: 0, value: -1, shape: 'linear' }, { atSec: 2, value: 1, shape: 'linear' }] },
          muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }, { atSec: 1, value: 1, shape: 'hold' }] },
        },
      })],
      groups: [{
        id: 'g', name: 'Bus',
        automation: { gainDb: { enabled: false, points: [{ atSec: 0, value: -6, shape: 'linear' }] } },
      }],
      master: {
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -3, shape: 'linear' }, { atSec: 4, value: 0, shape: 'linear' }] },
          pan: { enabled: true, points: [{ atSec: 0, value: -0.5, shape: 'hold' }] },
        },
      },
    });
    expect(valid.lanes[0].automation.gainDb.points).toHaveLength(2);
    expect(valid.master.automation.pan.points[0].value).toBe(-0.5);

    // Non-strictly increasing timestamps
    expect(() => session({
      lanes: [lane('a', { automation: { gainDb: { enabled: true, points: [{ atSec: 1, value: 0 }, { atSec: 1, value: -6 }] } } })],
    })).toThrow(/strictly increasing/);
    // Out-of-range group gainDb (-25 < -24)
    expect(() => session({
      groups: [{ id: 'g', name: 'Bus', automation: { gainDb: { enabled: true, points: [{ atSec: 0, value: -25 }] } } }],
    })).toThrow();
    // Mute must be hold-only and 0|1
    expect(() => session({
      lanes: [lane('a', { automation: { muted: { enabled: true, points: [{ atSec: 0, value: 1, shape: 'linear' }] } } })],
    })).toThrow();
    expect(() => session({
      lanes: [lane('a', { automation: { muted: { enabled: true, points: [{ atSec: 0, value: 0.5, shape: 'hold' }] } } })],
    })).toThrow();
    // Master does not allow muted automation
    expect(() => session({
      master: { automation: { muted: { enabled: true, points: [{ atSec: 0, value: 1, shape: 'hold' }] } } },
    })).toThrow();
  });

  it('includes a muted lane in selectDawLanes when active mute automation unmutes part of it', () => {
    const mix = session({
      lanes: [
        lane('a', { muted: true, automation: { muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }, { atSec: 2, value: 1, shape: 'hold' }] } } }),
        lane('b', { muted: false, automation: { muted: { enabled: true, points: [{ atSec: 0, value: 1, shape: 'hold' }] } } }),
      ],
    });
    expect(selectDawLanes(mix).map((item) => item.id)).toEqual(['a']);
  });

  it('compiles lane, bus, and master gain/pan/mute automation into FFmpeg volume and channelsplit/join graphs', () => {
    const mix = session({
      groups: [{
        id: 'g', name: 'Bus', gainDb: -2,
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -6, shape: 'linear' }, { atSec: 2, value: 0, shape: 'linear' }] },
          muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }, { atSec: 1.5, value: 1, shape: 'hold' }] },
        },
      }],
      lanes: [lane('a', {
        groupId: 'g',
        gainDb: -3,
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -6, shape: 'linear' }, { atSec: 2, value: 0, shape: 'linear' }] },
          pan: { enabled: true, points: [{ atSec: 0, value: -1, shape: 'linear' }, { atSec: 2, value: 1, shape: 'linear' }] },
          muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }, { atSec: 1, value: 1, shape: 'hold' }] },
        },
      })],
      master: {
        gainDb: 1,
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -6, shape: 'hold' }, { atSec: 2, value: 0, shape: 'linear' }] },
          pan: { enabled: true, points: [{ atSec: 0, value: -0.5, shape: 'linear' }, { atSec: 2, value: 0.5, shape: 'linear' }] },
        },
      },
    });
    const lanePlan = planDawLaneGraph(mix.lanes[0]);
    expect(lanePlan.graph).toContain("volume='pow(10,(if(lt(t,");
    expect(lanePlan.graph).toContain("volume='if(lt(t,");
    expect(lanePlan.graph).toContain(':eval=frame');
    expect(lanePlan.graph).toContain('channelsplit=channel_layout=stereo[lane_pl0][lane_pr0]');
    expect(lanePlan.graph).toContain('join=inputs=2:channel_layout=stereo');
    // Zero-crossing at t = 1 is split explicitly in the pan expression.
    expect(lanePlan.graph).toContain('lt(t,1)');

    const mixPlan = planDawMixGraph({ ...mix, range: { startSec: 0, endSec: 2 }, stems: true });
    expect(mixPlan.graph).toContain("volume='if(lt(t,");
    expect(mixPlan.graph).toContain('channelsplit=channel_layout=stereo[master_pl0][master_pr0]');
    expect(mixPlan.graph).toContain('join=inputs=2:channel_layout=stereo');
    expect(mixPlan.stems).toEqual([{ id: 'g', kind: 'group', label: '[stem0]' }]);
  });

  it.skipIf(!ffmpeg)('renders -30 dB at the midpoint of a -60 dB to 0 dB gain ramp', async () => {
    const [track] = session({
      lanes: [lane('a', {
        clips: [{ ...clip, startSec: 0, durationSec: 4, inSec: 0, outSec: 4 }],
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -60, shape: 'linear' }, { atSec: 4, value: 0, shape: 'linear' }] },
        },
      })],
    }).lanes;
    const { graph } = planDawLaneGraph(track);
    const chunks = [];
    const result = await runFfmpegProcess({
      bin: ffmpeg,
      args: ['-f', 'lavfi', '-i', 'aevalsrc=0.5|0.5:s=48000:n=480:d=4', '-filter_complex', graph,
        '-map', '[out]', '-f', 'f32le', 'pipe:1'],
      onStdout: (chunk) => chunks.push(chunk),
    });
    expect(result.ok).toBe(true);
    const samples = Buffer.concat(chunks);
    const midpoint = samples.readFloatLE(2 * 48000 * 2 * 4);
    expect(midpoint / 0.5).toBeCloseTo(10 ** (-30 / 20), 5);
  });

  it('uses the single gain breakpoint as a static dB filter', () => {
    const [track] = session({
      lanes: [lane('a', {
        gainDb: -4,
        automation: { gainDb: { enabled: true, points: [{ atSec: 1, value: -12, shape: 'hold' }] } },
      })],
    }).lanes;
    const { graph } = planDawLaneGraph(track);
    expect(graph).toContain('volume=-12dB');
    expect(graph).not.toContain('eval=frame');
  });

  it('falls back to static filters when automation is disabled and builds balanced expressions for large curves', () => {
    const [track] = session({
      lanes: [lane('a', {
        gainDb: -4,
        pan: 0.5,
        automation: {
          gainDb: { enabled: false, points: [{ atSec: 0, value: -12, shape: 'linear' }] },
          pan: { enabled: false, points: [{ atSec: 0, value: -1, shape: 'linear' }] },
        },
      })],
    }).lanes;
    const plan = planDawLaneGraph(track);
    expect(plan.graph).toContain('volume=-4dB');
    expect(plan.graph).toContain('pan=stereo|c0=0.5*c0|c1=1*c1');
    expect(plan.graph).not.toContain('eval=frame');

    const many = Array.from({ length: 128 }, (_, i) => ({ atSec: i * 0.5, value: i % 2 ? 0 : -6, shape: 'linear' }));
    const expr = buildAutomationExpr(many, (v) => v);
    expect(expr).toContain('if(lt(t,');
  });
});

describe('DAW aux returns', () => {
  const reverb = { kind: 'reverb', decaySec: 0.5, predelaySec: 0.1, dampHz: 6000, lowcutHz: 100 };
  const delay = { kind: 'delay', timeSec: 0.25, beats: 0.5, feedback: 0.5, toneHz: 3000, pingPong: true };
  const bus = (id, fields = {}) => ({ id, name: id, effect: reverb, ...fields });

  it('defaults legacy sessions to no returns and rejects dangling, self and multi-hop sends', () => {
    expect(session().returns).toEqual([]);
    expect(() => session({ lanes: [lane('a', { sends: { missing: 0 } })] })).toThrow(/missing.*send/);
    expect(() => session({ groups: [{ id: 'g', name: 'Group', sends: { missing: 0.5 } }] })).toThrow(/missing.*send/);
    expect(() => session({ returns: [bus('a', { sends: { a: 1 } })] })).toThrow(/circular.*send/);
    const returns = [bus('a', { sends: { b: 1 } }), bus('b', { sends: { c: 1 } }), bus('c', { sends: { a: 1 } })];
    expect(() => session({ returns })).toThrow(/circular.*send/);
    returns[2].sends.a = 0;
    expect(orderDawReturns(session({ returns: returns.reverse() })).map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('taps lanes and group post-fader, uses upstream returns first and aligns wet stems', () => {
    const arrangement = session({
      bpm: 100,
      lanes: [lane('a', { groupId: 'g', sends: { echo: 0.25 } }), lane('b', { sends: { echo: 0.75 } })],
      groups: [{ id: 'g', name: 'Group', gainDb: -3, sends: { echo: 0.5 } }],
      returns: [bus('room', { gainDb: -6 }), bus('echo', { effect: delay, sends: { room: 1 } })],
    });
    const plan = planDawMixGraph({ ...arrangement, stems: true });
    expect(plan.stems).toEqual([
      { id: 'g', kind: 'group', label: '[stem0]' }, { id: 'b', kind: 'lane', label: '[stem1]' },
      { id: 'echo', kind: 'return', label: '[stem2]' }, { id: 'room', kind: 'return', label: '[stem3]' },
    ]);
    expect(plan.graph).toContain('[lane0]asplit=2[laneDry0][send0]');
    expect(plan.graph).toContain('[laneDry0]anull,volume=-3dB[group0];[group0]asplit=2');
    expect(plan.graph).toContain('volume=0.25[tap0]');
    expect(plan.graph).toContain('volume=0.75[tap1]');
    expect(plan.graph).toContain('[tap0][tap1][tap2]amix=inputs=3');
    expect(plan.graph).toContain('adelay=14400S:all=1,asplit=3[return0_base]');
    expect(plan.graph).toContain('pan=stereo|c0=c1|c1=c0,volume=0.5,adelay=14400S');
    expect(plan.graph).toContain('[tap3]anull[return1_sum]');
    expect(plan.graph).toContain('afir=dry=1:wet=1:irnorm=-1');
    expect(plan.impulses).toEqual([reverb]);
    expect(plan.range.endSec).toBeCloseTo(4 + 14 * 0.3 + 0.03 + 0.6, 4);
    const exact = { startSec: 0.3, endSec: 1 };
    expect(planDawMixGraph({ ...arrangement, range: exact }).range).toEqual(exact);
  });

  it('ends a full bounce at the latest audible routed endpoint', () => {
    const routing = {
      bpm: 120,
      lanes: [lane('a', { groupId: 'g' }), lane('unrelated', { clips: [{ ...clip, startSec: 20 }] })],
      groups: [{ id: 'g', name: 'Group', sends: { echo: 1 } }],
      returns: [bus('room'), bus('echo', { effect: delay, sends: { room: 0.5 } })],
    };
    expect(planDawMixGraph(session(routing)).range.endSec).toBe(23);
    const solo = session({ ...routing, returns: [bus('room', { solo: true }), routing.returns[1]] });
    expect(planDawMixGraph(solo).range.endSec).toBeCloseTo(4 + 14 * 0.25 + 0.03 + 0.6, 4);
  });

});
