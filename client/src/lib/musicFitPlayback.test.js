import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fitSchedule } from '../../../server/lib/musicFitJoin.js';

/** The nodes one play makes, with every call on them. */
function audioContext() {
  const made = { sources: [], gains: [], decoded: 0 };
  const context = {
    state: 'running', currentTime: 10, destination: {},
    decodeAudioData: vi.fn(async () => { made.decoded += 1; return { id: made.decoded }; }),
    createBufferSource: () => {
      const source = { start: vi.fn(), stop: vi.fn(), connect: vi.fn((node) => node), onended: null };
      made.sources.push(source);
      return source;
    },
    createGain: () => {
      const gain = { gain: { setValueAtTime: vi.fn(), setValueCurveAtTime: vi.fn() }, connect: vi.fn() };
      made.gains.push(gain);
      return gain;
    },
  };
  return { made, context };
}

let made;
let createFitPlayer;
beforeEach(async () => {
  const fake = audioContext();
  made = fake.made;
  vi.stubGlobal('AudioContext', function AudioContext() { return fake.context; });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  // The shared context is made once per module load.
  vi.resetModules();
  ({ createFitPlayer } = await import('./musicFitPlayback.js'));
});
afterEach(() => vi.unstubAllGlobals());

const seam = { outSec: 10, inSec: 18, fadeSec: 0.5, curve: 'qsin' };
const parts = fitSchedule({ startSec: 0, endSec: 32 }, seam);

describe('createFitPlayer', () => {
  it('starts both ranges on one clock and crosses their gains over the join', async () => {
    await createFitPlayer().play({ url: '/score.wav', parts, volume: 0.6 });
    expect(made.sources.map((source) => source.start.mock.calls[0].map((value) => Number(value.toFixed(6))))).toEqual([[10.06, 0, 10.25], [19.81, 17.75, 14.25]]);
    const [[down, downAt, downSec], [up, upAt, upSec]] = made.gains.map(({ gain }) => gain.setValueCurveAtTime.mock.calls[0]);
    expect(downAt).toBeCloseTo(19.81, 6);
    expect(upAt).toBeCloseTo(19.81, 6);
    expect([downSec, upSec]).toEqual([0.5, 0.5]);
    down.forEach((level, i) => expect(Math.hypot(level, up[i])).toBeCloseTo(0.6, 5));
    expect(down[0]).toBeCloseTo(0.6, 5);
    expect(up[0]).toBe(0);
  });

  it('loads a file once, and stops the audition before it', async () => {
    const player = createFitPlayer();
    await player.play({ url: '/score.wav', parts });
    await player.play({ url: '/score.wav', parts });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(made.sources.slice(0, 2).every((source) => source.stop.mock.calls.length === 1)).toBe(true);
  });

  it('reports the end, but not after a stop, and stays silent when stopped while loading', async () => {
    const onEnded = vi.fn();
    const player = createFitPlayer();
    await player.play({ url: '/score.wav', parts, onEnded });
    made.sources[1].onended();
    expect(onEnded).toHaveBeenCalledTimes(1);
    const loading = player.play({ url: '/other.wav', parts, onEnded });
    player.stop();
    expect(await loading).toBe(false);
    expect(made.sources).toHaveLength(2);
  });

  it('fails when the file does not load', async () => {
    fetch.mockResolvedValue({ ok: false, status: 404 });
    const player = createFitPlayer();
    await expect(player.play({ url: '/gone.wav', parts })).rejects.toThrow('404');
    // Not once a stop or a newer play took over.
    const loading = player.play({ url: '/gone.wav', parts });
    player.stop();
    expect(await loading).toBe(false);
  });
});
