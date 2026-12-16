/** What the DAW's audio-intelligence edits produce must still be a session the server accepts and a Synth source it renders. */
import { describe, expect, it } from 'vitest';
import { encodeMidiFile } from '../midiFile.js';
import { compileRestrictedSongSynth } from '../songSynth/songSynthRestrictedSource.js';
import { alignStemLanes, clipTimeMapper, midiSynthLanes, samplerLane, sessionSyncPatch } from '../../../client/src/components/music/daw/dawIntel.js';
import { dawSessionSchema } from './dawValidation.js';

const strip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0, duckAmount: 0 };
const clip = (fields = {}) => ({
  id: 'clip-1', label: 'Song', audioFilename: 'song.wav', startSec: 0, durationSec: 30, inSec: 0, outSec: 30,
  fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false, ...fields,
});
const lane = (id, clips = [], fields = {}) => ({ id, name: id, kind: 'audio', ...strip, clips, ...fields });
const session = (lanes) => ({
  title: 'S', bpm: 120, timeSignature: [4, 4], key: null, bars: 8, sampleRate: 48000, loopRange: null, sections: [], groups: [], ingredients: [], lanes,
  master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
});
const valid = (value) => {
  const result = dawSessionSchema.safeParse(value);
  return result.success || JSON.stringify(result.error.issues);
};

describe('DAW intelligence edits against the server schema', () => {
  it('a synced session', () => {
    const analysis = { bpm: 128.456, key: { key: 'A', mode: 'minor' }, sections: [{ label: 'Intro', startSec: 0, endSec: 8 }] };
    expect(valid(sessionSyncPatch(session([]), analysis, clipTimeMapper(clip({ startSec: 2 }))))).toBe(true);
  });

  it('stem lanes laid over their source', () => {
    const s = session([lane('mix', [clip({ startSec: 3, inSec: 1, outSec: 11, durationSec: 10, fadeOutSec: 2 })]), lane('vocals', [clip({ id: 's1' })])]);
    expect(valid(alignStemLanes(s, { laneId: 'mix', clipId: 'clip-1' }, ['vocals']))).toBe(true);
  });

  it('sampler and vocoder lanes compile and validate', () => {
    for (const vocoder of [false, true]) {
      const { synthSource } = samplerLane(clip({ startSec: 2, inSec: 4, outSec: 24, durationSec: 20, stemRole: 'vocals' }), { bpm: 120, fileSeconds: 40, vocoder });
      expect(() => compileRestrictedSongSynth(synthSource)).not.toThrow();
      expect(valid(session([{ ...lane('x'), kind: 'synth', synthSource }]))).toBe(true);
    }
  });

  it('MIDI transcription lanes compile and validate', () => {
    const bytes = encodeMidiFile({
      tempos: [{ timeSec: 0, bpm: 120 }],
      tracks: [{ index: 0, name: 'Bass', program: 33 }, { index: 1, name: 'Lead', program: 80 }],
      notes: [{ track: 0, midi: 40, startSec: 0, durationSec: 0.5, velocity: 0.8 }, { track: 1, midi: 64, startSec: 0.5, durationSec: 0.5, velocity: 0.8 }],
    });
    const { lanes } = midiSynthLanes(bytes, { title: 'Neon', bpm: 120, mapper: clipTimeMapper(clip()) });
    expect(lanes).toHaveLength(2);
    for (const { synthSource } of lanes) expect(() => compileRestrictedSongSynth(synthSource)).not.toThrow();
    expect(valid(session(lanes))).toBe(true);
  });
});
