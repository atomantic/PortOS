import { describe, expect, it } from 'vitest';
import { encodeMidiFile } from '../../../../../server/lib/midiFile.js';
import { compileRestrictedSongSynth } from '../../../../../server/lib/songSynth/songSynthRestrictedSource.js';
import { readStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { dawSessionSchema } from '../../../../../server/lib/daw/dawValidation.js';
import { alignStemLanes, clipTimeMapper, intelTargetKey, intelTargetOf, midiSynthLanes, peakTierFor, samplerLane, sessionSyncPatch, timelineSegments, withIntelPeaks } from './dawIntel.js';

const clip = (fields = {}) => ({
  id: 'clip-1', label: 'Song', audioFilename: 'song.wav', sourceTrackId: 'track-1', startSec: 0, durationSec: 30, inSec: 0, outSec: 30,
  fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false, ...fields,
});
const lane = (id, clips = [], fields = {}) => ({ id, name: id, kind: 'audio', pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0, duckAmount: 0, clips, ...fields });
const valid = ({ id: _id, ...rest }) => {
  const result = dawSessionSchema.safeParse(rest);
  return result.success || JSON.stringify(result.error.issues);
};
const session = (lanes) => ({ id: 'daw-1', title: 'S', bpm: 120, timeSignature: [4, 4], key: null, bars: 8, sampleRate: 48000, loopRange: null, sections: [], master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } }, groups: [], ingredients: [], lanes });

describe('intelTargetOf', () => {
  const s = session([lane('a', [clip({ id: 'c1', sourceTrackId: 't1' })]), lane('b', [clip({ id: 'c2', sourceTrackId: 't2', sourceRenderId: 'r2' }), clip({ id: 'c3' })]), lane('plain', [clip({ id: 'c4', sourceTrackId: undefined })])]);

  it('prefers the selected clip, then its lane, then the first library clip', () => {
    expect(intelTargetOf(s, { laneId: 'b', clipId: 'c3' })).toMatchObject({ trackId: 'track-1', clipId: 'c3', laneId: 'b' });
    expect(intelTargetOf(s, { laneId: 'b', clipId: null })).toMatchObject({ trackId: 't2', renderId: 'r2', clipId: 'c2' });
    expect(intelTargetOf(s, null)).toMatchObject({ trackId: 't1', laneId: 'a' });
    expect(intelTargetOf(s, { laneId: 'plain', clipId: 'c4' })).toMatchObject({ trackId: 't1' });
  });

  it('is null when no clip comes from the library', () => {
    expect(intelTargetOf(session([lane('x', [clip({ sourceTrackId: undefined })])]), null)).toBeNull();
    expect(intelTargetKey(null)).toBe('');
  });
});

describe('clipTimeMapper', () => {
  it('maps take seconds through the clip trim, placement and speed, and back', () => {
    const mapper = clipTimeMapper(clip({ startSec: 4, inSec: 2, playbackRate: 2 }));
    expect(mapper.toTimeline(6)).toBe(6);
    expect(mapper.toSource(6)).toBe(6);
    expect(mapper.toTimeline(2)).toBe(4);
  });
});

describe('sessionSyncPatch', () => {
  const analysis = { bpm: 128.456, key: { key: 'A', mode: 'minor' }, sections: [{ label: 'Intro', startSec: 0, endSec: 8 }, { label: 'Verse', startSec: 8, endSec: 8 }, { label: ' ', startSec: 9, endSec: 12 }] };

  it('takes tempo, key and the valid sections, shifted onto the timeline', () => {
    const next = sessionSyncPatch(session([]), analysis, clipTimeMapper(clip({ startSec: 2 })));
    expect(next).toMatchObject({ bpm: 128.46, key: 'A minor' });
    expect(next.sections).toMatchObject([{ label: 'Intro', startSec: 2, endSec: 10 }]);
    expect(valid(next)).toBe(true);
  });

  it('scales the tempo by the clip speed so the grid follows what plays', () => {
    expect(sessionSyncPatch(session([]), { bpm: 100 }, clipTimeMapper(clip({ playbackRate: 2 }))).bpm).toBe(200);
    expect(sessionSyncPatch(session([]), { bpm: null }, clipTimeMapper(clip())).bpm).toBe(120);
  });
});

describe('alignStemLanes', () => {
  it('places each stem like the source clip and mutes the source lane', () => {
    const source = clip({ startSec: 3, inSec: 1, outSec: 11, durationSec: 10, fadeOutSec: 2 });
    const s = session([lane('mix', [source]), lane('vocals', [clip({ id: 's1', startSec: 0, durationSec: 30, outSec: 30 })])]);
    const next = alignStemLanes(s, { laneId: 'mix', clipId: 'clip-1' }, ['vocals']);
    expect(next.lanes[0].muted).toBe(true);
    expect(next.lanes[1].clips[0]).toMatchObject({ id: 's1', startSec: 3, inSec: 1, outSec: 11, durationSec: 10, fadeOutSec: 2 });
    expect(valid(next)).toBe(true);
  });

  it('leaves the session alone when the source clip is gone', () => {
    const s = session([lane('vocals', [clip({ id: 's1' })])]);
    expect(alignStemLanes(s, { laneId: 'mix', clipId: 'nope' }, ['vocals'])).toBe(s);
  });
});

describe('samplerLane', () => {
  const stem = clip({ id: 'stem', label: 'Neon Walk — vocals', audioFilename: 'neon vocals.wav', stemRole: 'vocals', startSec: 2, inSec: 4, outSec: 24, durationSec: 20 });

  it('writes a Synth module that compiles and carries a library sample patch', () => {
    const { synthSource, name, kind } = samplerLane(stem, { bpm: 120, fileSeconds: 40 });
    expect(kind).toBe('synth');
    expect(name).toBe('Sampler · Vocals');
    expect(() => compileRestrictedSongSynth(synthSource)).not.toThrow();
    const [patch] = readStudio(synthSource).patches;
    expect(patch).toMatchObject({ track: 'voice', layer: 0, add: [{ t: 2, n: 60, d: 20 }], sample: { origin: 'library', filename: 'neon vocals.wav', start: 0.1, end: 0.6 } });
    expect(valid(session([{ ...lane('x'), kind: 'synth', synthSource }]))).toBe(true);
  });

  it('routes through a vocoder carrier when asked', () => {
    const { synthSource, name } = samplerLane(stem, { bpm: 120, fileSeconds: 40, vocoder: true });
    expect(name).toBe('Vocoder · Vocals');
    expect(() => compileRestrictedSongSynth(synthSource)).not.toThrow();
    expect(synthSource).toContain('.vocode("voice")');
  });

  it('keeps inside the renderer length limit and refuses what it cannot hold', () => {
    const long = samplerLane(clip({ audioFilename: 'long.wav', durationSec: 300, outSec: 300 }), { bpm: 120, fileSeconds: 300 });
    expect(readStudio(long.synthSource).patches[0].add[0].d).toBeLessThanOrEqual(90);
    expect(() => samplerLane(clip({ startSec: 100 }), { bpm: 120, fileSeconds: 40 })).toThrow('at most 90 seconds');
    expect(() => samplerLane(stem, { bpm: 120, fileSeconds: 0 })).toThrow('finish loading');
  });
});

describe('midiSynthLanes', () => {
  const bytes = encodeMidiFile({
    tempos: [{ timeSec: 0, bpm: 120 }],
    tracks: [{ index: 0, name: 'Bass', program: 33 }, { index: 1, name: 'Lead', program: 80 }],
    notes: [
      { track: 0, midi: 40, startSec: 0, durationSec: 0.5, velocity: 0.8 }, { track: 0, midi: 43, startSec: 1, durationSec: 0.5, velocity: 0.8 },
      { track: 1, midi: 64, startSec: 0.5, durationSec: 0.5, velocity: 0.8 },
    ],
  });

  it('makes one compiling Synth lane per MIDI track', () => {
    const { lanes, dropped } = midiSynthLanes(bytes, { title: 'Neon', bpm: 120, mapper: clipTimeMapper(clip()) });
    expect(lanes.map((l) => l.name)).toEqual(['Bass', 'Lead']);
    expect(dropped).toEqual({ notes: 0, lanes: 0 });
    for (const { synthSource } of lanes) expect(() => compileRestrictedSongSynth(synthSource)).not.toThrow();
    expect(valid(session(lanes))).toBe(true);
  });

  it('counts notes that land before bar 1 instead of losing them silently', () => {
    const { lanes, dropped } = midiSynthLanes(bytes, { title: 'Neon', bpm: 120, mapper: clipTimeMapper(clip({ inSec: 0.75 })) });
    expect(dropped.notes).toBe(2);
    expect(lanes.length).toBeGreaterThan(0);
  });
});

describe('timeline segments', () => {
  it('drops segments that end before bar 1 and clips the rest to it', () => {
    const mapper = clipTimeMapper(clip({ inSec: 5 }));
    expect(timelineSegments([{ startSec: 0, endSec: 4, label: 'C' }, { startSec: 4, endSec: 8, label: 'G' }], mapper)).toEqual([{ startSec: 0, endSec: 3, label: 'G' }]);
  });
});

describe('analysis peaks', () => {
  const tiers = [{ min: [-1, -0.5], max: [1, 0.5] }, { min: [-1, -2, -3, -4], max: [1, 2, 3, 4] }];

  it('picks the smallest tier that fills the width, else the finest', () => {
    expect(peakTierFor(tiers, 2)).toHaveLength(4);
    expect(peakTierFor(tiers, 3)).toEqual(Float32Array.from([-1, 1, -2, 2, -3, 3, -4, 4]));
    expect(peakTierFor(tiers, 99)).toHaveLength(8);
    expect(peakTierFor([], 10)).toBeNull();
  });

  it('replaces a coarser preview only for the same audio length', () => {
    const sources = { 'song.wav': { status: 'ready', seconds: 10, peaks: new Float32Array(2) } };
    const intel = { audioFilename: 'song.wav', durationSec: 10, waveformPeaks: tiers };
    expect(withIntelPeaks(sources, intel, 0.1)['song.wav'].peaks).toHaveLength(4);
    expect(withIntelPeaks(sources, { ...intel, durationSec: 30 }, 1)).toBe(sources);
    expect(withIntelPeaks({ 'song.wav': { status: 'loading' } }, intel, 1)['song.wav']).toEqual({ status: 'loading' });
  });
});
