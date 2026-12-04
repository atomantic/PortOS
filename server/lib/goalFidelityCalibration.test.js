/**
 * The goal-fidelity false-positive report contract: the gap vocabulary, the
 * unfilled-template guard, and the block an investigator is handed. The block is
 * pinned against the vocabulary rather than a transcript: the gaps an agent is
 * told to choose from and the gaps the server records are the same list, and a
 * drift between them silently files every report under `other`.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_GOAL_FIDELITY_CONTEXT_GAP,
  GOAL_FIDELITY_CONTEXT_GAPS,
  goalFidelityReportIsSubstantive,
  buildGoalFidelityFalsePositiveReportBlock,
  normalizeGoalFidelityContextGap,
} from './goalFidelityCalibration.js';

describe('the context-gap vocabulary', () => {
  it('normalizes an unrecognized gap to `other` instead of dropping the report', () => {
    expect(normalizeGoalFidelityContextGap('the-model-was-confused')).toBe(DEFAULT_GOAL_FIDELITY_CONTEXT_GAP);
    expect(normalizeGoalFidelityContextGap(undefined)).toBe(DEFAULT_GOAL_FIDELITY_CONTEXT_GAP);
    expect(normalizeGoalFidelityContextGap('rubric-gap')).toBe('rubric-gap');
  });
});

describe('the unfilled-template guard', () => {
  // The report block hands the agent a ready-to-run curl whose every field is a
  // `<…>` placeholder. Running it verbatim used to queue an `other` calibration
  // whose "diagnosis" was the template — a task that reads like a report, says
  // nothing, and costs a whole agent run to discover that.
  it('rejects the template exactly as the report block emits it', () => {
    expect(goalFidelityReportIsSubstantive({
      gap: '<one of: truncated-diff | other>',
      detail: '<what the reviewer could not see, in one or two sentences>',
      evidence: '<file:line, commit, or PR that shows the objective WAS delivered>',
    })).toBe(false);
  });

  it('accepts a report that filled in ANY one field, since a partial report still points somewhere', () => {
    expect(goalFidelityReportIsSubstantive({ gap: 'rubric-gap' })).toBe(true);
    expect(goalFidelityReportIsSubstantive({ gap: '<one of: …>', detail: 'the cap was already on main' })).toBe(true);
    expect(goalFidelityReportIsSubstantive({ gap: '<one of: …>', evidence: 'server/lib/retry.js:88' })).toBe(true);
  });

  it('rejects an empty report, which carries no more than the template does', () => {
    expect(goalFidelityReportIsSubstantive({})).toBe(false);
    expect(goalFidelityReportIsSubstantive({ gap: 'nonsense', detail: '  ' })).toBe(false);
  });
});

describe('buildGoalFidelityFalsePositiveReportBlock', () => {
  const block = buildGoalFidelityFalsePositiveReportBlock({
    apiBase: 'http://127.0.0.1:5553',
    findingFingerprint: 'goal-fidelity:user:comics/add-retry-caps',
    taskId: 'task-7',
  });

  it('tells the investigator to check the finding before reconciling it', () => {
    expect(block).toMatch(/is the finding actually right/i);
    expect(block).toMatch(/do NOT ship a reconciliation/);
  });

  it('offers every gap the server records', () => {
    // The drift this catches: a vocabulary change on one side only, after which
    // the prompt keeps offering a value that now folds onto `other`.
    for (const gap of GOAL_FIDELITY_CONTEXT_GAPS) expect(block).toContain(gap);
  });

  it('targets the report endpoint and keeps the auth argument the install needs', () => {
    expect(block).toContain('http://127.0.0.1:5553/api/cos/goal-fidelity/false-positive');
    expect(block).toContain('Authorization: Bearer ${PORTOS_API_TOKEN:-}');
  });

  it('carries the run\'s provenance so a report can be traced back to its finding', () => {
    expect(block).toContain('goal-fidelity:user:comics/add-retry-caps');
    expect(block).toContain('task-7');
  });

  it('promises no calibration task, since a report only marks the run overturned', () => {
    expect(block).not.toMatch(/calibration/i);
  });

  it('omits provenance keys it was not given rather than sending empty ones', () => {
    const bare = buildGoalFidelityFalsePositiveReportBlock({ apiBase: 'http://127.0.0.1:5553' });
    expect(bare).not.toContain('"fingerprint"');
    expect(bare).not.toContain('"taskId"');
  });
});
