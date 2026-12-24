import { describe, expect, it } from 'vitest';
import { buildEpisodeProductionPlan } from './fableLoomProduction.js';
import { analyzeEpisodeShots } from './fableLoomShots.js';

const scene = (overrides = {}) => ({
  id: 'node-example', title: 'Home', prose: 'MARA\nWe made it home.',
  shot: { dramaticSceneId: 'example-scene', durationSeconds: 8 },
  transitions: [], playbackMode: 'decision', ...overrides,
});
const codes = (node) => analyzeEpisodeShots({ nodes: [node] }).issues.map((issue) => issue.code);

describe('scripted dialogue and the silent decision loop', () => {
  it.each(['decision', 'cut', undefined])('allows a line in an ending with playback mode %s', (playbackMode) => {
    expect(codes(scene({ isEnding: true, playbackMode }))).toEqual([]);
  });

  it('allows a line in an automatic cut', () => {
    expect(codes(scene({ playbackMode: 'cut' }))).toEqual([]);
  });

  it.each(['decision', undefined])('refuses a line in a scene that waits for a choice (mode %s)', (playbackMode) => {
    expect(codes(scene({ playbackMode }))).toEqual(['SHOT_LOOP_DIALOGUE']);
  });

  it('plans the image and clip of a speaking ending the same for decision and cut', () => {
    const plan = (playbackMode) => {
      const node = scene({ isEnding: true, playbackMode, image: 'home.png' });
      const episode = { id: 'ep-example', startNodeId: node.id, nodes: [node] };
      return buildEpisodeProductionPlan({ loom: { id: 'loom-example', episodes: [episode] }, episode, universe: null });
    };
    expect(plan('decision')).toEqual(plan('cut'));
  });
});
