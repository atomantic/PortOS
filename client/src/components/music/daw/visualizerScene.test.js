import { describe, expect, it } from 'vitest';
import { barBeatAt, envelopeAt, hueOf, recorderMimeType, visualizerTracks } from './visualizerScene.js';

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
  it('wraps past the end of the pass and is silent without peaks', () => {
    expect(envelopeAt(peaks, 5.5, 4)).toBeCloseTo(0.8);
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
