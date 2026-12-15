import { describe, expect, it } from 'vitest';
import { dawSessionSchema, dawPatchSchema } from './dawValidation.js';
import { planDawLaneGraph, planDawMixGraph, selectDawLanes } from './dawMixGraph.js';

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
