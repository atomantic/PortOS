import { expect, it, vi } from 'vitest';
import { createVoiceRigCallable } from './voiceRigCallable.js';

it('drops delayed learned frames, bounds outstanding work and leaves the default pose available', () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn() };
  let wall = 1000;
  const rig = createVoiceRigCallable({ createWorker: () => worker, now: () => wall });
  const ctx = { currentTime: 1, state: 'running' };
  const buffer = {
    sampleRate: 24000, duration: 1, length: 24000, numberOfChannels: 1,
    copyFromChannel: dest => dest.fill(.1),
  };
  const clips = [{ buffer, at: 1.03, reply: 'one' }];
  worker.onmessage({ data: { event: 'ready' } });
  rig.pump(clips, ctx);
  const first = worker.postMessage.mock.calls[0][0];
  expect(first.samples.length).toBeLessThanOrEqual(1920);
  // No piling up work while a slow device is still computing.
  wall = 1100;
  ctx.currentTime = 1.10;
  expect(rig.sample(clips, ctx)).toBeNull();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  const weights = new Float32Array(51);
  weights[24] = .75;
  worker.onmessage({ data: { event: 'result', epoch: first.epoch, frames: [{ at: 1.03, weights }] } });
  // A 70 ms old frame is stale, not a delayed mouth pose for current audio.
  expect(rig.sample(clips, ctx)).toBeNull();
  expect(worker.postMessage).toHaveBeenCalledTimes(2);
  // A permanently stuck worker is closed instead of blocking playback.
  wall = 3300;
  ctx.currentTime = 3.3;
  expect(rig.sample(clips, ctx)).toBeNull();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
