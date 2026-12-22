import { describe, expect, it } from 'vitest';
import { PULL_REQUEST_ATTEMPT_CODES } from '../../../../server/lib/github/pullRequestActions.js';
import { actionsForKind, learnedRulePending, PULL_REQUEST_ATTEMPT_LABELS, pullRequestAttemptView } from './githubTriageLabels';

const actions = (kind) => actionsForKind(kind).map(({ value }) => value);

describe('actionsForKind', () => {
  it('offers no agent for kinds the server always refuses', () => {
    expect(actions('release')).toEqual(['done', 'mute', 'leave']);
    expect(actions('other')).toEqual(['done', 'mute', 'leave']);
    expect(actions('mention')).toContain('agent');
  });
});

describe('pullRequestAttemptView', () => {
  it('has a label for every code an automatic run can store, and no stray keys', () => {
    expect(Object.keys(PULL_REQUEST_ATTEMPT_LABELS).sort()).toEqual(Object.values(PULL_REQUEST_ATTEMPT_CODES).sort());
  });

  it('gives an unknown or old general code the general sentence', () => {
    const general = PULL_REQUEST_ATTEMPT_LABELS[PULL_REQUEST_ATTEMPT_CODES.ACTION_REFUSED];
    expect(pullRequestAttemptView({ reason: 'GITHUB_PR_ACTION_REFUSED' })).toBe(general);
    expect(pullRequestAttemptView({ reason: 'SOME_FUTURE_CODE' })).toBe(general);
    expect(pullRequestAttemptView(null)).toBeFalsy();
  });

  it('muted only for a wait, a warning for every refusal', () => {
    expect(PULL_REQUEST_ATTEMPT_LABELS[PULL_REQUEST_ATTEMPT_CODES.NOT_READY].tone).toBe('muted');
    expect(PULL_REQUEST_ATTEMPT_LABELS[PULL_REQUEST_ATTEMPT_CODES.NOT_DEPENDABOT].tone).toBe('warning');
  });
});

describe('learnedRulePending', () => {
  it('waits for a second sighting only for quieting decisions', () => {
    expect(learnedRulePending({ decision: 'suggest-mute', hits: 1 })).toBe(true);
    expect(learnedRulePending({ decision: 'suggest-done', hits: 2 })).toBe(false);
    expect(learnedRulePending({ decision: 'surface', hits: 1 })).toBe(false);
  });
});
