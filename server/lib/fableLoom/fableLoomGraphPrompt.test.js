import { describe, it, expect } from 'vitest';
import { describeGraphForPrompt } from './fableLoomGraphPrompt.js';

const tr = (id, targetNodeId, intent) => ({ id, targetNodeId, intent, triggers: [] });

const soundEpisode = () => ({
  id: 'ep-1',
  startNodeId: 'n1',
  nodes: [
    { id: 'n1', title: 'The Gate', prose: 'You stand before the gate.', transitions: [tr('t1', 'n2', 'enter the gate')] },
    { id: 'n2', title: 'Inside', prose: 'Torchlight.', transitions: [tr('t3', 'n4', 'press on')] },
    { id: 'n4', title: 'The Vault', prose: 'Gold everywhere.', isEnding: true, endingLabel: 'Treasure found', transitions: [] },
  ],
});

describe('describeGraphForPrompt', () => {
  it('renders nodes with flags, prose, and intent lines', () => {
    const text = describeGraphForPrompt(soundEpisode());
    expect(text).toContain('[n1] The Gate (START)');
    expect(text).toContain('[n4] The Vault (ENDING: Treasure found)');
    expect(text).not.toContain('The Vault (ENDING: Treasure found) (DECISION LOOP)');
    expect(text).toContain('-> path t1 to [n2] intent "enter the gate"');
  });

  it('truncates long prose and video direction at proseLimit', () => {
    const ep = soundEpisode();
    ep.nodes[0].prose = 'x'.repeat(500);
    ep.nodes[0].videoPrompt = 'y'.repeat(500);
    const text = describeGraphForPrompt(ep, { proseLimit: 100 });
    expect(text).toContain(`${'x'.repeat(100)}…`);
    expect(text).toContain(`Video: ${'y'.repeat(100)}…`);
    expect(text).not.toContain('x'.repeat(101));
    expect(text).not.toContain('y'.repeat(101));
  });

  it('includes trigger examples', () => {
    const ep = soundEpisode();
    ep.nodes[0].transitions[0].triggers = ['go in', 'open the gate'];
    expect(describeGraphForPrompt(ep)).toContain('(triggers: go in; open the gate)');
  });

  it('renders connection flags only for helper stories', () => {
    const ep = soundEpisode();
    ep.nodes[0].audienceConnection = 'connected';
    expect(describeGraphForPrompt(ep, { loom: { participationMode: 'helper' } }))
      .toContain('(START) (DECISION LOOP) (AUDIENCE CONNECTED)');
    expect(describeGraphForPrompt(ep)).not.toContain('AUDIENCE CONNECTED');
    expect(describeGraphForPrompt(ep)).not.toContain('AUDIENCE DISCONNECTED');
  });

  it('gives every stage the presence that play and the renders use, and marks one the scene inherits', () => {
    const line = (scene, loom) => describeGraphForPrompt({ nodes: [{ id: 'talk', title: 'Talk', transitions: [], ...scene }] }, { loom });
    const helper = { participationMode: 'helper', protagonistCharacterId: 'char-1' };
    expect(line({ audienceConnection: 'connected' }, helper)).toContain('(PROTAGONIST OFF-SCREEN, INHERITED)');
    expect(line({ playbackMode: 'cut' }, helper)).toContain('(PROTAGONIST ON-SCREEN, INHERITED)');
    expect(line({ protagonistPresence: 'onscreen' }, helper)).toContain('(PROTAGONIST ON-SCREEN)');
    // Live conversation decides over the scene's own choice, so it is not inherited.
    expect(line({ protagonistPresence: 'onscreen', interactionWindow: { enabled: true, protagonistPresence: 'offscreen' } }, helper))
      .toContain('(PROTAGONIST OFF-SCREEN)');
    expect(line({}, { participationMode: 'protagonist' })).not.toContain('PROTAGONIST');
  });
});
