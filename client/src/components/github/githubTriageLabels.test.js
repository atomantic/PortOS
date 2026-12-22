import { describe, expect, it } from 'vitest';
import { actionsForKind, learnedRulePending } from './githubTriageLabels';

const actions = (kind) => actionsForKind(kind).map(({ value }) => value);

describe('actionsForKind', () => {
  it('offers no agent for kinds the server always refuses', () => {
    expect(actions('release')).toEqual(['done', 'mute', 'leave']);
    expect(actions('other')).toEqual(['done', 'mute', 'leave']);
    expect(actions('mention')).toContain('agent');
  });
});

describe('learnedRulePending', () => {
  it('waits for a second sighting only for quieting decisions', () => {
    expect(learnedRulePending({ decision: 'suggest-mute', hits: 1 })).toBe(true);
    expect(learnedRulePending({ decision: 'suggest-done', hits: 2 })).toBe(false);
    expect(learnedRulePending({ decision: 'surface', hits: 1 })).toBe(false);
  });
});
