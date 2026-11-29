// Scene-parity script for the CoS avatars: each avatar's scene, motion and material state across agent states, speaking and frames.
import { act, render } from '@testing-library/react';
import { vi } from 'vitest';
import { seededRandom } from '../sceneGraph.js';
import { canvasProps, recordChanges } from './harness.js';

// Each step renders the avatar in an agent state, then records it after a frame at `time` seconds.
const STEPS = [
  { state: 'coding', speaking: false, time: 0.5 },
  { state: 'thinking', speaking: true, time: 1.5 },
  { state: 'investigating', speaking: false, time: 2.25 },
  { state: 'sleeping', speaking: false, time: 3 },
];

/**
 * Renders `Avatar` (the test file mocks its canvas, guard and controls) with a
 * seeded `Math.random` and a fixed wall clock, so random layouts, glitches
 * and bobbing replay identically, and returns the record.
 */
export async function runAvatarScenario({ Avatar, canvases, props = {} }) {
  // three draws every object's uuid from Math.random, and the two hosts build
  // objects at different moments, so uuids take their own stream and only the
  // scene code's own draws follow the seeded one.
  const sceneRandom = seededRandom(20678);
  const idRandom = seededRandom(1);
  const random = vi.spyOn(Math, 'random').mockImplementation(() => (new Error().stack?.includes('generateUUID') ? idRandom() : sceneRandom()));
  // The mini character bobs on the wall clock while speaking.
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    let view;
    const records = [];
    for (const { state, speaking, time } of STEPS) {
      const element = <Avatar state={state} speaking={speaking} {...props} />;
      await act(async () => {
        if (view) view.rerender(element);
        else view = render(element);
      });
      const canvas = canvases.at(-1);
      canvas.frame(time);
      records.push({ state, speaking, time, scene: canvas.record() });
    }
    const canvas = canvasProps(canvases.at(-1));
    view.unmount();
    // The first step in full, each later one as what changed since it.
    const [first, ...later] = records;
    return { canvas, first, later: later.map(({ scene, ...step }) => ({ ...step, changes: recordChanges(first.scene, scene) })) };
  } finally {
    random.mockRestore();
    clock.mockRestore();
  }
}
