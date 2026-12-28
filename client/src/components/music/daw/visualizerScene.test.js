import { describe, expect, it } from 'vitest';
import { articulation, barBeatAt, envelopeAt, formantPeaks, hueOf, recorderMimeType, trackLevelAt, visualizerTracks } from './visualizerScene.js';

const key = (id) => `synth:${id}`;

describe('visualizerTracks', () => {
  it('lists every track of each live Synth lane and marks Chimera vocal tracks by voice', () => {
    const session = { lanes: [{ id: 'l1' }, { id: 'l2', muted: true }, { id: 'l3' }] };
    const score = {
      seconds: 10,
      tracks: [
        { name: 'drums', layers: [{}] },
        { name: 'lead', layers: [{ sample: { origin: 'chimera', phrase: { body: 'male' } } }] },
        { name: 'reply', layers: [{}, { sample: { origin: 'chimera', phrase: { body: 'female' } } }] },
      ],
    };
    const live = { l1: { validated: { engineScore: score } }, l2: { validated: { engineScore: score } } };
    const peaks = [new Float32Array(4), new Float32Array(4), new Float32Array(4)];
    const tracks = visualizerTracks(session, live, { [key('l1')]: { trackPeaks: peaks } }, key);
    expect(tracks.map((t) => [t.name, t.voice])).toEqual([['drums', null], ['lead', 'low'], ['reply', 'high']]);
    expect(tracks[1].peaks).toBe(peaks[1]);
    expect(tracks[0].seconds).toBe(10);
  });

  describe('follows the live mix', () => {
    const vocal = (name, body, extra) => ({ name, layers: [{ sample: { origin: 'chimera', phrase: { body } } }], ...extra });
    const flat = new Float32Array([-0.5, 0.5]);
    const levels = (lanes, groups = []) => {
      const live = {
        duet: { validated: { engineScore: { seconds: 10, tracks: [vocal('lead', 'male'), vocal('reply', 'female')] } } },
        band: { validated: { engineScore: { seconds: 10, tracks: [{ name: 'bass', layers: [{}] }, { name: 'lift', layers: [{}], intensity: 0.7 }] } } },
      };
      const sources = { [key('duet')]: { trackPeaks: [flat, flat] }, [key('band')]: { trackPeaks: [flat, flat] } };
      return Object.fromEntries(visualizerTracks({
        lanes: lanes.map((lane) => ({ kind: 'synth', synthSource: 'score', ...lane })), groups,
      }, live, sources, key).map((t) => [t.name, trackLevelAt(t, 1, true)]));
    };

    it('rests a muted reply and any voice outside a track solo', () => {
      expect(levels([{ id: 'duet', synthMix: { muted: ['reply'] } }])).toEqual({ lead: 0.5, reply: 0 });
      expect(levels([{ id: 'duet', synthMix: { solo: ['reply'] } }, { id: 'band' }])).toEqual({ lead: 0, reply: 0.5 });
    });
    it('leaves out lanes silenced by a group mute or another lane\'s solo', () => {
      const lanes = [{ id: 'duet', groupId: 'vox' }, { id: 'band' }];
      expect(levels(lanes, [{ id: 'vox', muted: true }])).toEqual({ bass: 0.5, lift: 0.5 });
      expect(levels([lanes[0], { ...lanes[1], solo: true }])).toEqual({ bass: 0.5, lift: 0.5 });
    });
    it('scales by the track, lane and group faders and drops tracks above the lane intensity', () => {
      const lanes = [{ id: 'duet', gainDb: -20, groupId: 'vox', synthMix: { levels: { lead: 0.5 } } }, { id: 'band', synthMix: { intensity: 0.4 } }];
      const mix = levels(lanes, [{ id: 'vox', gainDb: -20 }]);
      expect(mix.lead).toBeCloseTo(0.0025);
      expect(mix.reply).toBeCloseTo(0.005);
      expect(mix).toMatchObject({ bass: 0.5, lift: 0 });
    });
    it('rests while the transport is paused or stopped', () => {
      const track = { peaks: flat, seconds: 10, gain: 1 };
      expect(trackLevelAt(track, 1, true)).toBe(0.5);
      expect(trackLevelAt(track, 1, false)).toBe(0);
    });
  });

  it('is empty before anything compiles', () => {
    expect(visualizerTracks(null, {}, {}, key)).toEqual([]);
    expect(visualizerTracks({ lanes: [{ id: 'a' }] }, {}, {}, key)).toEqual([]);
  });
});

describe('envelopeAt', () => {
  const peaks = new Float32Array([-0.1, 0.2, -0.8, 0.5, 0, 0, -0.3, 0.9]);
  it('reads the louder side of the min/max pair for the bucket under the position', () => {
    expect(envelopeAt(peaks, 0, 4)).toBeCloseTo(0.2);
    expect(envelopeAt(peaks, 1.5, 4)).toBeCloseTo(0.8);
    expect(envelopeAt(peaks, 3.9, 4)).toBeCloseTo(0.9);
  });
  it('is silent once a short lane has ended under a longer one, and without peaks', () => {
    expect(envelopeAt(peaks, 4, 4)).toBe(0);
    expect(envelopeAt(peaks, 5.5, 4)).toBe(0);
    expect(envelopeAt(peaks, 5.5, 6)).toBeCloseTo(0.9);
    expect(envelopeAt(null, 1, 4)).toBe(0);
    expect(envelopeAt(peaks, 1, 0)).toBe(0);
  });
});

describe('helpers', () => {
  it('gives each name a stable hue', () => {
    expect(hueOf('kick')).toBe(hueOf('kick'));
    expect(hueOf('kick')).toBeGreaterThanOrEqual(0);
    expect(hueOf('kick')).toBeLessThan(360);
  });
  it('turns a position into bar, beat and beat phase', () => {
    expect(barBeatAt(0, 120)).toEqual({ bar: 1, beat: 1, phase: 0 });
    expect(barBeatAt(2.25, 120)).toEqual({ bar: 2, beat: 1, phase: 0.5 });
  });
  it('picks the first recordable type', () => {
    expect(recorderMimeType((t) => t === 'video/webm')).toBe('video/webm');
    expect(recorderMimeType((t) => t.startsWith('video/'))).toBe('video/mp4;codecs=avc1.640028,mp4a.40.2');
    expect(recorderMimeType(() => false)).toBe('');
  });
});

describe('formantPeaks', () => {
  it('finds the strongest local peak in each band and reports silence as null', () => {
    const freq = new Uint8Array(1024);
    const binHz = 48000 / 2048;
    freq[Math.round(600 / binHz)] = 200;
    freq[Math.round(1700 / binHz)] = 180;
    const [f1, f2, f3] = formantPeaks(freq, 48000, 2048);
    expect(Math.abs(f1 - 600)).toBeLessThan(binHz);
    expect(Math.abs(f2 - 1700)).toBeLessThan(binHz);
    expect(f3).toBeNull();
  });
});

describe('articulation', () => {
  it('closes the mouth in silence and opens the jaw for an open vowel', () => {
    const quiet = articulation(0, [500, 1500]);
    expect(quiet.jaw).toBe(0);
    expect(quiet.velum).toBe(1);
    const open = articulation(0.8, [850, 1200]);
    const close = articulation(0.8, [300, 2300]);
    expect(open.jaw).toBeGreaterThan(close.jaw);
    expect(close.tongueHeight).toBeGreaterThan(open.tongueHeight);
    expect(close.tongueFront).toBeGreaterThan(open.tongueFront);
    expect(open.lips).toBeGreaterThan(close.lips);
  });
});
