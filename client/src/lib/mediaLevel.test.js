import { beforeEach, expect, it, vi } from 'vitest';

const nodes = [];
class FakeAudioContext {
  destination = {};
  state = 'running';
  createGain() { const node = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; nodes.push(node); return node; }
  createMediaElementSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
}
const video = () => {
  const el = document.createElement('video');
  let paused = true;
  Object.defineProperty(el, 'paused', { get: () => paused });
  return Object.assign(el, { start: () => { paused = false; el.dispatchEvent(new Event('play')); } });
};
const load = async (Context) => {
  vi.resetModules();
  vi.stubGlobal('AudioContext', Context);
  return import('./mediaLevel.js');
};
beforeEach(() => { nodes.length = 0; });

it('raises a playing clip above its recorded level through one gain node', async () => {
  const { releaseMediaLevel, setMediaLevel } = await load(FakeAudioContext);
  const el = video();
  setMediaLevel(el, 3);
  // Before play there has been no click, so a context made now would stay silent.
  expect(nodes).toHaveLength(0);
  expect(el.volume).toBe(1);
  el.start();
  expect(nodes).toHaveLength(1);
  expect(nodes[0].gain.value).toBe(3);
  setMediaLevel(el, 0.4);
  expect([nodes[0].gain.value, el.volume, nodes.length]).toEqual([0.4, 1, 1]);
  releaseMediaLevel(el);
  expect(nodes[0].disconnect).toHaveBeenCalled();
});

it('leaves an ordinary level on the element, and caps a louder one without Web Audio', async () => {
  const { setMediaLevel } = await load(class { constructor() { throw new Error('unavailable'); } });
  const el = video();
  el.start();
  setMediaLevel(el, 0.35);
  expect(el.volume).toBe(0.35);
  setMediaLevel(el, 4);
  expect(el.volume).toBe(1);
});
