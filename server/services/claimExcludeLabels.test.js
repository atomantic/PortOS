import { describe, expect, it } from 'vitest';
import { effectiveClaimExcludeLabels, DEFAULT_ISSUE_EXCLUDE_LABELS, isActionableIssue } from './perpetualWork.js';
import { sanitizeTaskMetadata } from '../lib/cos/cosTaskMetadata.js';

// Same merge the scheduled claim path uses: global task metadata, then the
// per-app override on top (an absent key inherits, an array replaces).
function resolve(globalMeta, appMeta) {
  return { ...sanitizeTaskMetadata(globalMeta), ...sanitizeTaskMetadata(appMeta) }.issueExcludeLabels;
}

describe('claim exclude label resolution order', () => {
  const globalMeta = { issueExcludeLabels: [...DEFAULT_ISSUE_EXCLUDE_LABELS] };

  it('uses the app override when it is an array, even an empty one', () => {
    expect([...effectiveClaimExcludeLabels(resolve(globalMeta, { issueExcludeLabels: ['custom'] }))])
      .toEqual(['in-progress', 'custom']);
    expect([...effectiveClaimExcludeLabels(resolve(globalMeta, { issueExcludeLabels: [] }))])
      .toEqual(['in-progress']);
  });

  it('falls back to the global list when the app inherits', () => {
    expect([...effectiveClaimExcludeLabels(resolve(globalMeta, { issueAuthorFilter: 'any' }))])
      .toEqual(['in-progress', ...DEFAULT_ISSUE_EXCLUDE_LABELS]);
  });

  it('falls back to the shipped defaults when nothing is configured, and never drops in-progress', () => {
    expect([...effectiveClaimExcludeLabels(resolve({}, undefined))]).toEqual(['in-progress', ...DEFAULT_ISSUE_EXCLUDE_LABELS]);
    expect(DEFAULT_ISSUE_EXCLUDE_LABELS).not.toContain('good first issue');
    expect(isActionableIssue({ number: 1, title: 'x', labels: ['in-progress'], assignees: [] }, new Set(), [])).toBe(false);
    expect(isActionableIssue({ number: 1, title: 'x', labels: ['good first issue'], assignees: [] })).toBe(true);
  });
});
