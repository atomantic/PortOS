import { expect, it, vi } from 'vitest';
import { createVoiceRigCallableProcessor } from './voiceRigCallableProcessor.js';

it('resamples split realtime packets, timestamps consecutive model frames, copies reused output and resets on new reply', async () => {
  let samples = 0;
  let count = 0;
  const reused = new Float32Array(51);
  const runtime = {
    reset: vi.fn(() => { samples = count = 0; }),
    process: vi.fn(pcm => {
      samples += pcm.length;
      const out = [];
      while (samples >= 640) {
        samples -= 640;
        const frame = new Float32Array(118);
        frame[0] = ++count;
        out.push(frame);
      }
      return out;
    }),
    convert: frame => { reused[24] = frame[0] / 10; return reused; },
  };
  const process = createVoiceRigCallableProcessor(runtime);
  const rate = 24000;
  expect(await process({ epoch: 1, at: 2, rate, samples: new Float32Array(480) })).toEqual([]);
  const frames = await process({ epoch: 1, at: 2.02, rate, samples: new Float32Array(1440) });
  expect(frames.map(frame => frame.at)).toEqual([2, 2.04]);
  expect(frames[0].weights[24]).toBeCloseTo(.1);
  expect(frames[1].weights[24]).toBeCloseTo(.2);
  expect(frames[0].weights).not.toBe(frames[1].weights);
  const fresh = await process({ epoch: 2, at: 3, rate, samples: new Float32Array(960) });
  expect(runtime.reset).toHaveBeenCalledTimes(2);
  expect(fresh[0].at).toBe(3);
  expect(fresh[0].weights[24]).toBeCloseTo(.1);
  await expect(process({ epoch: 2, at: 4, rate, samples: new Float32Array(960) })).rejects.toThrow(/discontinuity/);
});
