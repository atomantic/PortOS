import { describe, expect, it } from 'vitest';
import { PORTOS_APP_ID } from './appIdentity.js';
import { PR_COMPLETIONS, PR_CREATION, prClaimWasVerified, resolveAppPrCompletion, resolveEffectiveTaskPrCompletion, resolvePrCompletion, resolvePrCreation, prHeldForOperator, resolveAutoApprovePR, resolveAdminMerge } from './prDisposition.js';

describe('resolvePrCompletion', () => {
  it('prefers an explicit valid disposition', () => {
    expect(resolvePrCompletion({ prCompletion: PR_COMPLETIONS.LEAVE_OPEN, reviewLoop: true }))
      .toBe(PR_COMPLETIONS.LEAVE_OPEN);
  });

  it.each([
    [{ openPR: true, reviewLoop: true }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    [{ openPR: true, reviewLoop: 'true' }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    [{ openPR: true, reviewLoop: false }, PR_COMPLETIONS.MERGE_ON_GREEN],
    [{ openPR: true }, PR_COMPLETIONS.MERGE_ON_GREEN],
  ])('preserves legacy behavior for %o', (metadata, expected) => {
    expect(resolvePrCompletion(metadata)).toBe(expected);
  });

  it('falls back to legacy behavior when an unrecognized value is stored', () => {
    expect(resolvePrCompletion({ prCompletion: 'later', reviewLoop: true }))
      .toBe(PR_COMPLETIONS.REVIEW_THEN_MERGE);
  });

  // Only a claim's own agent is still there after its merge. Anywhere else this policy must not become a merge without a review.
  it.each([
    [{ claimFlow: true }, PR_COMPLETIONS.MERGE_ON_GREEN],
    [{ analysisType: 'claim-issue' }, PR_COMPLETIONS.MERGE_ON_GREEN],
    [{ analysisType: 'security' }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    [{}, PR_COMPLETIONS.REVIEW_THEN_MERGE],
  ])('lands a merge-then-review task with %o as %s', (metadata, expected) => {
    expect(resolvePrCompletion({ ...metadata, prCompletion: PR_COMPLETIONS.MERGE_THEN_REVIEW })).toBe(expected);
  });
});

describe('resolveAppPrCompletion', () => {
  const portos = { id: PORTOS_APP_ID };
  it.each([
    ['a claim on PortOS itself', portos, { claimFlow: true }, PR_COMPLETIONS.MERGE_THEN_REVIEW],
    ['a claim on another app', { id: 'example-app' }, { claimFlow: true }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    ['another task on PortOS itself', portos, { analysisType: 'security' }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    ["a claim under the app's own choice", { ...portos, defaultPrCompletion: 'review-then-merge' }, { claimFlow: true }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    ['a claim with a legacy review toggle', portos, { claimFlow: true, reviewLoop: true }, PR_COMPLETIONS.REVIEW_THEN_MERGE],
  ])('gives %s its default', (_label, app, metadata, expected) => {
    expect(resolveAppPrCompletion(app, metadata)).toBe(expected);
  });
});

describe('resolvePrCreation (#3733)', () => {
  it('never creates one for a task that asked for no PR', () => {
    expect(resolvePrCreation({ taskOpenPR: false, agentOpensOwnPr: false, prClaimVerified: false })).toBe(PR_CREATION.NEVER);
    // …even if the agent would otherwise have owned it.
    expect(resolvePrCreation({ taskOpenPR: false, agentOpensOwnPr: true, prClaimVerified: false })).toBe(PR_CREATION.NEVER);
  });

  it('creates one outright when PortOS owns the lifecycle (a lean --bare session)', () => {
    expect(resolvePrCreation({ taskOpenPR: true, agentOpensOwnPr: false, prClaimVerified: false })).toBe(PR_CREATION.ALWAYS);
  });

  it('never creates an empty PR after finalize proves an opted-in audit is a no-op', () => {
    expect(resolvePrCreation({
      taskOpenPR: true,
      agentOpensOwnPr: false,
      prClaimVerified: false,
      branchProvenEmpty: true,
    })).toBe(PR_CREATION.NEVER);
  });

  it('backstops an owner finalize did NOT verify — the slashdo-free harnesses', () => {
    expect(resolvePrCreation({ taskOpenPR: true, agentOpensOwnPr: true, prClaimVerified: false })).toBe(PR_CREATION.IF_MISSING);
  });

  it('backstops an owner whose claim was never actually verified', () => {
    // `prClaimVerified` is the ACTUAL verdict, not "was one expected" — finalize
    // substitutes a bare `{ok:true}` when its check throws or the run was
    // user-terminated, and a throw from finalize skips the assignment entirely.
    expect(resolvePrCreation({ taskOpenPR: true, agentOpensOwnPr: true, prClaimVerified: false })).toBe(PR_CREATION.IF_MISSING);
  });

  it('stands down for an owner finalize already verified, rather than re-asking the forge', () => {
    // A slashdo-capable run that reaches cleanup as a success already passed
    // verifyPrClaim; a second `gh pr list` would be pure duplication.
    expect(resolvePrCreation({ taskOpenPR: true, agentOpensOwnPr: true, prClaimVerified: true })).toBe(PR_CREATION.NEVER);
  });
});

describe('prClaimWasVerified (#3733)', () => {
  it('accepts only a forge answer about a real branch', () => {
    expect(prClaimWasVerified({ ok: true, branch: 'feature-x' })).toBe(true);
    expect(prClaimWasVerified({ ok: true, branch: 'feature-x', branchProvenEmpty: true })).toBe(true);
  });

  it('rejects a bare ok — that is "nothing was verified", not "a PR exists"', () => {
    // verifyPrClaim returns this shape for a run it never checked (prExpected
    // false, a failed run, no workspace) and for a branch it could not name
    // (detached HEAD); both finalize and cleanup also substitute it when the
    // check throws or the run was user-terminated. Reading it as a confirmed PR
    // is what let a stand-down delete an unpushed branch with no PR.
    expect(prClaimWasVerified({ ok: true })).toBe(false);
    expect(prClaimWasVerified({ ok: true, branch: null })).toBe(false);
    expect(prClaimWasVerified({ ok: true, branch: '' })).toBe(false);
  });

  it('rejects a real negative verdict, and a missing one', () => {
    expect(prClaimWasVerified({ ok: false, branch: 'b', category: 'pr-missing' })).toBe(false);
    expect(prClaimWasVerified({ ok: false, branch: 'b', category: 'forge-unreachable' })).toBe(false);
    expect(prClaimWasVerified(undefined)).toBe(false);
    expect(prClaimWasVerified(null)).toBe(false);
  });
});

describe('prHeldForOperator (#14408)', () => {
  it.each([
    ['merge-on-green task', { prCompletion: 'merge-on-green' }, false],
    ['review-then-merge task', { prCompletion: 'review-then-merge' }, false],
    ['no metadata', undefined, false],
    ['leave-open policy', { prCompletion: 'leave-open' }, true],
    ['legacy draft policy', { prCompletion: 'draft' }, true],
    ['JIRA hand-off', { prCompletion: 'merge-on-green', jiraTicketId: 'ABC-1' }, true],
    ['exempt task type', { analysisType: 'jira-sprint-manager' }, true],
    ['read-only task', { prCompletion: 'merge-on-green', readOnly: 'true' }, true],
    ['review loop left open', { prCompletion: 'review-then-merge', reviewLoopLeaveOpen: true }, true],
  ])('%s', (_label, metadata, held) => {
    expect(prHeldForOperator({ metadata })).toBe(held);
  });
});

describe.each([
  ['autoApprovePR', resolveAutoApprovePR],
  ['adminMerge', resolveAdminMerge],
])('%s opt-in resolution', (key, resolve) => {
  it('is off by default, including for PortOS itself', () => {
    expect(resolve(undefined)).toBe(false);
    expect(resolve({ id: 'portos-default' })).toBe(false);
  });

  it('inherits the app value', () => {
    expect(resolve({ [key]: true })).toBe(true);
    expect(resolve({ [key]: false })).toBe(false);
  });

  it('lets an explicit task choice win over the app, including string forms', () => {
    expect(resolve({ [key]: false }, { [key]: true })).toBe(true);
    expect(resolve({ [key]: true }, { [key]: 'false' })).toBe(false);
  });
});

describe('collaborator default and resolveEffectiveTaskPrCompletion ceiling', () => {
  it('defaults collaborator and upstream apps to leave-open when defaultPrCompletion is unset', () => {
    expect(resolveAppPrCompletion({ id: 'shared-repo', contributionMode: 'collaborator' })).toBe(PR_COMPLETIONS.LEAVE_OPEN);
    expect(resolveAppPrCompletion({ id: 'fork-repo', contributionMode: 'upstream' })).toBe(PR_COMPLETIONS.LEAVE_OPEN);
    expect(resolveAppPrCompletion({ id: 'shared-repo', contributionMode: 'collaborator', defaultPrCompletion: PR_COMPLETIONS.REVIEW_THEN_MERGE }))
      .toBe(PR_COMPLETIONS.REVIEW_THEN_MERGE);
  });

  it('caps a global merging claim policy to the app non-merging default unless overridden per app', () => {
    const leaveOpenApp = { id: 'shared', contributionMode: 'origin', defaultPrCompletion: PR_COMPLETIONS.LEAVE_OPEN };
    const draftApp = { id: 'draft-app', contributionMode: 'origin', defaultPrCompletion: PR_COMPLETIONS.DRAFT };
    const collaboratorApp = { id: 'collab', contributionMode: 'collaborator' };

    expect(resolveEffectiveTaskPrCompletion(leaveOpenApp, { taskPrCompletion: PR_COMPLETIONS.MERGE_ON_GREEN })).toBe(PR_COMPLETIONS.LEAVE_OPEN);
    expect(resolveEffectiveTaskPrCompletion(draftApp, { taskPrCompletion: PR_COMPLETIONS.MERGE_ON_GREEN })).toBe(PR_COMPLETIONS.DRAFT);
    expect(resolveEffectiveTaskPrCompletion(collaboratorApp, { taskPrCompletion: PR_COMPLETIONS.MERGE_ON_GREEN })).toBe(PR_COMPLETIONS.LEAVE_OPEN);
    expect(resolveEffectiveTaskPrCompletion(leaveOpenApp, { taskPrCompletion: PR_COMPLETIONS.DRAFT })).toBe(PR_COMPLETIONS.DRAFT);

    // Explicit per-app task override or per-run choice still wins.
    expect(resolveEffectiveTaskPrCompletion(leaveOpenApp, { taskPrCompletion: PR_COMPLETIONS.MERGE_ON_GREEN, explicitOverride: true }))
      .toBe(PR_COMPLETIONS.MERGE_ON_GREEN);
    // An ordinary merging app still inherits a global merging task policy.
    expect(resolveEffectiveTaskPrCompletion({ id: 'own', contributionMode: 'origin', defaultPrCompletion: PR_COMPLETIONS.REVIEW_THEN_MERGE }, {
      taskPrCompletion: PR_COMPLETIONS.MERGE_ON_GREEN,
    })).toBe(PR_COMPLETIONS.MERGE_ON_GREEN);
  });
});
