import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ tracker: 'github', prompts: {}, forgeRepo: null }));
vi.mock('../managedAppWorkTracker.js', async (importActual) => ({
  ...(await importActual()),
  resolveAppForgeTarget: vi.fn(async () => ({ tracker: state.tracker, target: state.forgeRepo && { fullName: state.forgeRepo } })),
}));
vi.mock('../taskSchedule.js', async (importActual) => ({
  ...(await importActual()),
  getTaskInterval: vi.fn(async (key) => ({ prompt: null, taskMetadata: {}, ...state.prompts[key] })),
}));
vi.mock('../apps.js', async (importActual) => ({
  ...(await importActual()),
  getAppTaskTypeOverrides: vi.fn(async () => ({})),
  getAppById: vi.fn(async (id) => id === 'fixture' ? { useAutoMerge: true, mergeHandoffMinQueuedRuns: 3 } : null),
}));
vi.mock('../../lib/workTracker.js', async (importActual) => ({
  ...(await importActual()),
  resolveAppWorkTracker: vi.fn(async () => ({ resolved: state.tracker, source: 'test' })),
}));
vi.mock('../codeReview.js', async (importActual) => ({
  ...(await importActual()),
  getCodeReviewDefaults: vi.fn(async () => ({ reviewers: ['codex'], usernames: ['alice'] })),
}));
vi.mock('../claimReviewerPreflight.js', () => ({ preflightClaimReviewers: vi.fn(async () => '') }));
vi.mock('../memory/memoryRetriever.js', () => ({
  getMemorySection: vi.fn().mockResolvedValue(null),
}));
vi.mock('../digitalTwin/digital-twin.js', () => ({
  getDigitalTwinForPrompt: vi.fn().mockResolvedValue(null),
}));
vi.mock('../tools.js', () => ({
  getToolsSummaryForPrompt: vi.fn().mockResolvedValue(''),
}));

import { buildClaimWorkTask } from './cosTaskClaimWork.js';
import { buildAgentPrompt, buildLightContextPrompt } from '../agent/agentPromptBuilder.js';
import { getTaskPrompt } from '../taskPromptService.js';
import { DEFAULT_TASK_PROMPTS } from '../taskPromptDefaults.js';
import { buildImprovementTaskDescription } from './cosTaskPreStepBlocks.js';
import { preflightClaimReviewers } from '../claimReviewerPreflight.js';
import { deferClaimSections } from '../promptSections/claimOnDemand.js';
import { PATHS } from '../../lib/paths.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { REVIEW_VERDICT_RUN_ID_TOKEN } from '../promptSections/reviewerOutcome.js';

const app = { id: 'fixture', name: 'Fixture', repoPath: '/fixture' };
const issueContext = { number: 42, title: 'A target issue', body: 'User-visible issue body.\n'.repeat(400) };

const renderAgent = (claim, resume = false) => buildLightContextPrompt({
  id: 'task-fixture', description: 'Claim the selected issue',
  metadata: {
    ...claim.taskMetadata, prompt: claim.prompt,
    ...(resume ? { claimResumeInPlace: true, existingBranch: 'claim/issue-42',
      resumeWorktreePath: '/fixture/worktree', resumedFromAgentId: 'agent-prior' } : {}),
  },
}, '/fixture', resume ? { worktreePath: '/fixture/worktree', branchName: 'claim/issue-42' } : null,
{ isTui: true, providerId: 'codex-tui', providerCommand: 'codex', agentId: 'agent-fixture' });

beforeEach(() => { state.tracker = 'github'; state.prompts = {}; state.forgeRepo = null; });

describe('PortOS-only claim rules', () => {
  const scheduled = async (claimApp) => buildImprovementTaskDescription({
    promptTemplate: (await getTaskPrompt('claim-issue', { app: claimApp, claimFlow: true, withSource: true, claimIssueOptions: {} })).prompt,
    app: claimApp, promptTaskType: 'claim-issue', metadata: { issueAuthorFilter: 'collaborators' }, blocks: {},
  });
  const manual = async (claimApp) => (await buildClaimWorkTask(claimApp, { issueAuthorFilter: 'collaborators' })).prompt;
  const self = { ...app, id: PORTOS_APP_ID };

  it.each([
    ['a managed app', app, 'acme/widget', false, false],
    ['a PortOS fork', self, 'someone/PortOS', true, false],
    ['the upstream repository', app, 'atomantic/PortOS', true, true],
    ['an unreadable target', app, null, true, true],
  ])('for %s renders them only where they can apply', async (_label, claimApp, forgeRepo, delegation, ciException) => {
    state.forgeRepo = forgeRepo;
    for (const prompt of [await scheduled(claimApp), await manual(claimApp)]) {
      expect(prompt.includes('For PortOS, blocking authenticated delegated agents')).toBe(delegation);
      expect(prompt.includes('**PortOS CI issue exception:**')).toBe(ciException);
      expect(prompt).toContain('**Security-model eligibility');
      expect(prompt).toContain('repository collaborators only (security boundary)');
    }
  });
});

describe('assembled forge claim prompts', () => {
  it.each(['github', 'gitlab'])('pins the %s target before safety checks and preserves complete supplied content', async (tracker) => {
    state.tracker = tracker;
    const guidance = `Keep the full guidance. ${'x'.repeat(3900)}`;
    const claim = await buildClaimWorkTask(app, { target: '42', issueContext, overrideContext: guidance, prCompletion: 'merge-on-green' });
    const prompt = renderAgent(claim);
    expect(claim.prompt.indexOf('issue #42')).toBeLessThan(100);
    expect(claim.prompt.indexOf('Effective PR completion policy: merge-on-green')).toBeLessThan(200);
    expect(prompt).not.toContain('gh issue list --state open');
    expect(prompt).not.toContain('glab issue list --state opened');
    expect(prompt).not.toContain('YOU pick the issue');
    expect(prompt).not.toContain('return to Phase 1');
    expect(prompt).toContain(issueContext.body);
    expect(prompt).toContain(guidance);
    expect(prompt).toContain('sole exception');
    expect(prompt).toContain('Repeat these checks for an epic child');
    expect(prompt).toContain('Before assigning a contributor or decomposing an epic');
    expect(prompt.indexOf('Before assigning a contributor')).toBeLessThan(prompt.indexOf('git worktree add --no-track'));
    expect(prompt).toContain('Repeat the binding and require bound:true');
    expect(prompt).toContain('PortOS cleans up the managed worktree and branch automatically after completion');
    expect(prompt).not.toContain('branch-reconcile/checkouts/retire');
    expect(prompt).not.toContain('Run each LOCAL reviewer');
    expect(prompt).not.toContain('REVIEW_ATTEMPTED_HEAD=');
    expect(prompt).not.toContain('Required-review publication rule');
    expect(prompt).toContain('## PR Model Attribution');
    expect(prompt).toContain('self-review');
    if (tracker === 'github') {
      expect(prompt.indexOf('Before assigning a contributor')).toBeLessThan(prompt.indexOf('gh issue edit "${CANDIDATE}" --add-assignee'));
      expect(prompt).toContain('github-claim-pr-work.js');
      expect(prompt).toContain('--match-head-commit');
    } else {
      expect(prompt).toContain('If no claimant exists, set `NUM="$CANDIDATE"`');
      expect(prompt).toContain('ME="$(glab api user | jq -er .username)"');
      expect(prompt.indexOf('ME="$(glab api user | jq -er .username)"')).toBeLessThan(prompt.indexOf('CLAIMANT=$(jq'));
    }
  });

  it.each(['review-then-merge', 'leave-open', 'draft'])('renders only the %s publication policy on a resumed claim', async (policy) => {
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: policy });
    const prompt = renderAgent(claim, true);
    expect(prompt).toContain('Relaunch — finish the claim already started');
    expect(prompt).toContain(`Effective PR completion policy: ${policy === 'draft' ? 'draft (leave open)' : policy}`);
    expect(prompt).toContain('Run each LOCAL reviewer');
    expect(prompt).toContain('REVIEW_STATUS=review-blocked');
    if (policy === 'review-then-merge') {
      expect(prompt).toContain('--match-head-commit');
      expect(prompt).toContain('PortOS cleans up the managed worktree and branch automatically after completion');
      expect(prompt).not.toContain('branch-reconcile/checkouts/retire');
    } else {
      expect(prompt).toContain('leave the PR open for human handoff');
      expect(prompt).toContain('Continue to the human handoff when they pass');
      expect(prompt).not.toContain('Continue to the authorized merge when they pass');
      expect(prompt).not.toContain('gh pr merge');
      expect(prompt).not.toContain('gh issue close');
      expect(prompt).not.toContain('PortOS cleans up the managed worktree and branch automatically after completion');
      expect(prompt).not.toContain('branch-reconcile/checkouts/retire');
      if (policy === 'draft') {
        expect(prompt).toContain('gh pr create --draft');
        expect(prompt).toContain('gh pr view --json isDraft');
      }
    }
  });

  it.each([
    ['github', 'gh pr merge', 'gh pr diff <number> >'],
    ['gitlab', 'glab mr merge', 'glab mr diff <iid>'],
  ])('runs the configured %s reviewers only on the merged change under merge-then-review', async (tracker, merge, saveDiff) => {
    state.tracker = tracker;
    const claim = await buildClaimWorkTask(app, {
      target: '42', prCompletion: 'merge-then-review', reviewers: ['ollama', 'codex'], reviewerMaxRounds: { codex: 2 },
    });
    const prompt = renderAgent(claim);
    // Nothing before the merge runs a reviewer, waits for one, keeps a receipt for one or hands the merge to a run that would skip the review.
    for (const text of ['Run each LOCAL reviewer', 'REVIEW_ATTEMPTED_HEAD=', 'Required-review publication rule',
      'One-time local review lifecycle', '/api/cos/merge-handoff', '2 rounds']) expect(prompt).not.toContain(text);
    const phase6 = prompt.slice(prompt.indexOf('## Phase 6'), prompt.indexOf('## Phase 7'));
    expect(phase6.indexOf(merge)).toBeGreaterThan(0);
    expect(phase6.indexOf('follow **Review after the merge** before Phase 7')).toBeGreaterThan(phase6.indexOf(merge));
    // The local reviewers read the very file that the first step of the review saves.
    const saved = '"$(git rev-parse --git-path portos-merged-change.diff)"';
    const review = prompt.slice(prompt.indexOf('\n## Review after the merge\n'));
    expect(review.indexOf(saveDiff)).toBeGreaterThan(0);
    expect(review).toContain(`gh pr diff <number> > ${saved}`);
    expect(prompt.split(`cat ${saved}`)).toHaveLength(2);
    expect(prompt).toContain('codex');
    expect(prompt).toContain('Exception: a change that migrates or deletes stored user data, or handles credentials.');
  });

  it.each(['github', 'gitlab'])('resumes %s failed CI on the existing claim without bypassing an unsafe blocker', async tracker => {
    state.tracker = tracker;
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: 'review-then-merge' });
    const prompt = renderAgent(claim, true);
    expect(prompt).toContain('do not create a second PR/MR');
    expect(prompt).toContain('inspect the failing job logs');
    expect(prompt).toContain('Filing a follow-up alone is not an attempt');
    expect(prompt).toContain('recovery is unsafe');
    expect(prompt).toContain('Respect configured retry budgets');
    expect(prompt).toContain('exact current head');
    expect(prompt).toContain('Continue to the authorized merge when they pass.');
    expect(prompt).toContain('replace `CI_VERIFIED_HEAD` with that full verified SHA');
  });

  it.each(['github', 'gitlab'])('starts a verified non-epic %s claim inside the checkout PortOS provisions (#15517)', async (tracker) => {
    state.tracker = tracker;
    const claim = await buildClaimWorkTask(app, { target: '42', preverified: true, nonEpic: true });
    expect(claim.taskMetadata.claimServerCheckout).toBe(true);
    const prompt = renderAgent(claim);
    expect(prompt).toContain('## Phase 2 — Claim (already provisioned by PortOS)');
    expect(prompt).toContain('on `claim/issue-42`');
    expect(prompt).toContain('begin checking current need and implementing directly without re-verifying provisioning');
    expect(prompt).not.toContain('## Before claim mutation');
    expect(prompt).not.toContain('## Claim ownership binding');
    expect(prompt).toContain('do not call `/api/cos/claim-ownership` or `/api/cos/claim-selection`');
    expect(prompt).not.toContain('git worktree add');
    expect(prompt).not.toContain('link-worktree-deps.js');
    expect(prompt).toContain('Never remove this worktree or its branch yourself');
    expect(prompt).not.toContain('or you may remove your own merged claim worktree cleanly');
  });

  it('surfaces prefetched issue context near the top and drops redundant comment/timeline phases when preflighted', async () => {
    const claim = await buildClaimWorkTask(app, {
      target: '42',
      issueContext,
      preverified: true,
      nonEpic: true,
      commentsClear: true,
      linkedWorkClear: true,
      forgeContext: { repo: 'acme/widget', host: 'github.com', me: 'alice' },
      reviewers: ['ollama'],
    });
    const prompt = renderAgent(claim);
    expect(prompt.indexOf('<portos-prefetched-issue>')).toBeLessThan(prompt.indexOf('## Selection exit'));
    expect(prompt).toContain('`REPO="acme/widget"`, `GH_HOST="github.com"`, `ME="alice"`');
    expect(prompt).toContain('no third-party human comments; skip contributor-comment screening');
    expect(prompt).not.toContain('COMMENTS_FILE=');
    expect(prompt).not.toContain('## Tool-Free Public Comment Gate');
    expect(prompt).not.toContain('## Phase 3b — Check linked issues and PRs');
    expect(prompt).not.toContain('gh repo view --json nameWithOwner');
  });

  it('inlines prefetched linked items in Phase 3b instead of querying the timeline endpoint', async () => {
    const claim = await buildClaimWorkTask(app, {
      target: '42',
      preverified: true,
      nonEpic: true,
      linkedItems: [{ number: 99, state: 'open', repo: 'acme/widget', author: 'bob', isPullRequest: true, merged: false,
        closingIssueMatch: false, claimHeadMatch: false }],
    });
    expect(claim.prompt).toContain('## Phase 3b — Check linked issues and PRs');
    expect(claim.prompt).toContain('PortOS prefetched the cross-referenced items below');
    expect(claim.prompt).toContain('"number": 99');
    expect(claim.prompt).toContain('"closingIssueMatch": false');
    expect(claim.prompt).toContain('"claimHeadMatch": false');
    expect(claim.prompt).not.toContain('github-linked-claim-work.js');
  });

  it.each([[null], [[{ number: 99, state: 'open', isPullRequest: true }]]])(
    'uses the same conservative Phase 3b rules with or without prefetched evidence', async linkedItems => {
      const { prompt } = await buildClaimWorkTask(app, { target: '42', nonEpic: true, linkedItems });
      if (!linkedItems) {
        expect(prompt).toContain(`node "${PATHS.root}/scripts/github-linked-claim-work.js" "$GH_HOST" "$REPO" "$NUM"`);
        expect(prompt).toContain('If the lookup fails or returns null or unreadable data, stop via Phase 3');
      }
      expect(prompt).toContain('if either `closingIssueMatch` or `claimHeadMatch` is true for the selected repository and issue');
      expect(prompt).toContain('or either match is missing or null');
      expect(prompt).toContain('If both matches are explicitly false, continue with the PR as incidental context');
      expect(prompt).toContain('do not print or read that file yet. Screen it first');
    },
  );

  it('looks up the final issue when an epic may change the selected number', async () => {
    const { prompt } = await buildClaimWorkTask(app, {
      target: '42', preverified: true, linkedWorkClear: true,
    });
    expect(prompt).toContain('## Phase 1b');
    expect(prompt).toContain('github-linked-claim-work.js" "$GH_HOST" "$REPO" "$NUM"');
  });

  it('keeps the agent-cut checkout for an epic or an unverified target', async () => {
    const epic = await buildClaimWorkTask(app, { target: '42', preverified: true });
    const unverified = await buildClaimWorkTask(app, { target: '42', nonEpic: true });
    for (const claim of [epic, unverified]) {
      expect(claim.taskMetadata.claimServerCheckout).toBeUndefined();
      expect(claim.prompt).toContain('git worktree add --no-track -b "claim/issue-${NUM}"');
      expect(claim.prompt).not.toContain('already provisioned by PortOS');
    }
  });

  it('does not provision for a customized workflow that cuts its own checkout', async () => {
    state.prompts['claim-issue'] = { prompt: 'CUSTOM WORKFLOW', promptSource: 'user', promptCustomized: true };
    const claim = await buildClaimWorkTask(app, { target: '42', preverified: true, nonEpic: true });
    expect(claim.taskMetadata.claimServerCheckout).toBeUndefined();
  });

  it('creates and verifies a GitLab draft explicitly', async () => {
    state.tracker = 'gitlab';
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: 'draft' });
    expect(claim.prompt).toContain('--yes --draft');
    expect(claim.prompt).toContain('glab mr view --output json');
    expect(claim.prompt).toContain('draft: true');
  });

  it.each(['review-then-merge', 'leave-open', 'draft'])('keeps the selected GitLab epic child and its %s handoff policy', async (policy) => {
    state.tracker = 'gitlab';
    const { prompt } = await buildClaimWorkTask(app, { target: '42', prCompletion: policy });
    const epic = prompt.slice(prompt.indexOf('## Phase 1b'), prompt.indexOf('## Phase 2'));
    expect(prompt).toContain('set `CANDIDATE="$NUM"` and repeat the permitted contributor-comment check for that final issue');
    expect(prompt).toContain('Resolve every accepted finding before proceeding, regardless of severity.');
    if (policy === 'review-then-merge') {
      expect(epic).toContain('close #${EPIC} when it was the LAST open child');
    } else {
      expect(epic).toContain('leave the epic open for human reconciliation');
      expect(epic).not.toContain('close #${EPIC} when it was the LAST open child');
    }
  });

  it.each(['github', 'gitlab'])('keeps automatic %s selection while applying its effective policy', async (tracker) => {
    state.tracker = tracker;
    const type = tracker === 'github' ? 'claim-issue' : 'claim-issue-gitlab';
    const template = await getTaskPrompt(type, { claimFlow: true, claimIssueOptions: { prCompletion: 'merge-on-green' } });
    const prompt = await buildImprovementTaskDescription({ promptTemplate: template, app, promptTaskType: type,
      metadata: { prCompletion: 'merge-on-green' }, blocks: {} });
    expect(prompt).toContain(tracker === 'github' ? 'gh issue list --state open' : 'glab issue list');
    expect(prompt).toContain('Effective PR completion policy: merge-on-green');
    expect(prompt).not.toContain('Run each LOCAL reviewer');
    expect(prompt).toContain('Before assigning a contributor or decomposing an epic');
    if (tracker === 'github') {
      expect(prompt).toContain('5. Before assigning a contributor');
      const [, selection, recheck] = prompt.split(/## Phase 1 — Pick the target issue|## Before claim mutation/);
      const command = `node "${PATHS.root}/scripts/github-claim-pr-work.js" "$GH_HOST" "$REPO"`;
      expect(selection).toContain(command);
      expect(recheck).toContain(command);
      expect(recheck).toContain('stop if it fails, is incomplete or covers this issue');
    }
  });

  it('keeps a customized workflow intact while providing the resolved target and policy', async () => {
    const custom = 'CUSTOM START\n## Phase 1 — Pick the target issue\nDo the user-defined work.\nCUSTOM END';
    state.prompts['claim-issue'] = { prompt: custom, promptSource: 'user', promptCustomized: true };
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: 'leave-open' });
    expect(claim.prompt).toContain(custom);
    expect(claim.prompt.indexOf('Effective PR completion policy: leave-open')).toBeLessThan(claim.prompt.indexOf(custom));
    expect(claim.prompt).toContain('Target Issue Constraint');
    expect(claim.prompt).not.toContain('## Before claim mutation');
    expect(renderAgent(claim)).toContain('## PR Model Attribution');
    // A user's own claim prompt does not know this policy, so the completion contract has to bring the whole review.
    const afterMerge = await buildClaimWorkTask(app, { target: '42', prCompletion: 'merge-then-review' });
    expect(renderAgent(afterMerge)).toContain('\n## Review after the merge\n');
  });

  it.each(['github', 'gitlab'])('renders the configured %s reviewer budget and no hardcoded three-round cap', async (tracker) => {
    state.tracker = tracker;
    const { prompt } = await buildClaimWorkTask(app, {
      target: '42', prCompletion: 'review-then-merge', reviewers: ['codex'], optionalReviewers: ['codex'], reviewerMaxRounds: { codex: 2 },
    });
    expect(prompt).toContain('`codex` → 2 rounds');
    expect(prompt).not.toMatch(/capped at 3 rounds|after 3 rounds/);
    expect(prompt).toContain('never blocks opening');
  });

  it('keeps the target and policy first when optional reviewer preflight emits a notice', async () => {
    vi.mocked(preflightClaimReviewers).mockResolvedValueOnce('\n\n## Reviewer identity preflight\nOptional reviewer unavailable.\n');
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: 'review-then-merge' });
    expect(claim.prompt.indexOf('issue #42')).toBeLessThan(100);
    expect(claim.prompt.indexOf('Effective PR completion policy: review-then-merge')).toBeLessThan(claim.prompt.indexOf('Reviewer identity preflight'));
  });

  it('preserves a custom claim-work prompt instead of composing a tracker default', async () => {
    const custom = 'USER WORKFLOW\n## Phase 1 — Pick the target issue\nKeep this exact text.';
    state.prompts['claim-work'] = { prompt: custom, promptSource: 'user', promptCustomized: true };
    const claim = await buildClaimWorkTask(app, { target: '42', prCompletion: 'merge-on-green' });
    expect(claim.prompt).toContain(custom);
    expect(claim.prompt).toContain('Effective PR completion policy: merge-on-green');
    expect(claim.prompt).toContain('Target Issue Constraint');
    expect(renderAgent(claim)).toContain('## PR Model Attribution');
  });

  it('fetches the full issue when a direct claim snapshot is oversized', async () => {
    const body = `${'x'.repeat(12_001)}ACCEPTANCE_CRITERION_AT_TAIL`;
    const claim = await buildClaimWorkTask(app, { target: '42', issueContext: { ...issueContext, body } });
    expect(claim.prompt).toContain('Fetch the full live title and body of issue #42');
    expect(claim.prompt).not.toContain('## Prefetched Issue Context');
    expect(claim.prompt).not.toContain('ACCEPTANCE_CRITERION_AT_TAIL');
  });

  it('rejects oversized direct claim guidance instead of constructing a partial prompt', async () => {
    await expect(buildClaimWorkTask(app, { target: '42', overrideContext: 'x'.repeat(4_001) }))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });

  it('does not recompose an explicitly user-pinned body even if it equals the shipped default', async () => {
    state.prompts['claim-issue'] = { prompt: DEFAULT_TASK_PROMPTS['claim-issue'], promptSource: 'user', promptCustomized: true };
    const result = await getTaskPrompt('claim-issue', { claimFlow: true, withSource: true,
      claimIssueOptions: { target: '42', prCompletion: 'merge-on-green' } });
    expect(result.composed).toBe(false);
    expect(result.prompt).toContain('## Phase 1 — Pick the target issue');
    expect(result.prompt).toContain('Run each LOCAL reviewer');
  });
});

describe('assembled claim merge authority', () => {
  const render = async (providerType, options = {}) => {
    state.prompts['claim-work'] = { taskMetadata: { swarmCount: 6 } };
    const claim = await buildClaimWorkTask(app, options);
    return buildAgentPrompt({
      id: 'task-fixture', description: 'Claim the selected issues',
      metadata: {
        ...claim.taskMetadata, app: app.id, prompt: claim.prompt,
        forgeWorkflowScope: { status: 'unknown' },
      },
    }, {}, '/fixture', null, { providerType, providerId: 'codex', providerCommand: 'codex', agentId: 'agent-fixture' });
  };

  it.each([
    ['github', 'cli', 'gh pr merge <PR_URL> --match-head-commit <ci-verified-sha>'],
    ['github', 'api', 'gh pr merge <PR_URL> --match-head-commit <ci-verified-sha>'],
    ['gitlab', 'cli', 'glab mr merge <MR_IID> --sha <ci-verified-sha>'],
  ])('lets every child of a multi-issue claim merge its own change for %s with %s', async (tracker, providerType, mergeCommand) => {
    state.tracker = tracker;
    const prompt = await render(providerType);
    expect(prompt).toContain('--swarm=6');
    expect(prompt).toContain('Hosting-provider merge authority');
    expect(prompt).toContain('a child merges its own without waiting for a sibling');
    expect(prompt).toContain(mergeCommand);
    // The app setting reaches a swarm like any other claim; the one-PR receipt does not.
    expect(prompt).toContain('## Use auto-merge');
    expect(prompt).toContain('Do not hand pending merges to PortOS');
    expect(prompt).not.toMatch(/acquires the repository merge admission|releases its own lease|\/api\/cos\/merge-admission|\/api\/cos\/merge-handoff/);
  });

  it('keeps native auto-merge for a pinned GitHub claim with the same app setting', async () => {
    const prompt = await render('cli', { target: '42' });
    expect(prompt).not.toContain('## Phase C');
    expect(prompt).toContain('## Use auto-merge');
    expect(prompt).toContain('gh pr merge <PR_URL> --auto --merge --match-head-commit');
  });

  it.each([undefined, '42'])('renders no merge authority for a leave-open claim (target %s)', async target => {
    const prompt = await render('cli', { target, prCompletion: 'leave-open' });
    expect(prompt).toContain('PR completion policy: LEAVE OPEN');
    if (!target) expect(prompt).toContain('## Phase C — Verify open handoffs');
    expect(prompt).not.toMatch(/Hosting-provider merge authority|## Use auto-merge|Only the parent merges|gh pr merge|\/api\/cos\/merge-handoff/);
  });
});

// Measure independently of the checkout path, matching claimPromptSize.test.js.
describe('claim procedures on demand', () => {
  // Shrink-only cap for the largest file-capable claim that may land on an epic.
  const ON_DEMAND_CAP_BYTES = 50_000;
  const stagedPath = (name) => `/install/data/cos/slashdo-resolved/${name}-${'a'.repeat(64)}.md`;
  const bytes = (text) => Buffer.byteLength(text.replaceAll(PATHS.root, '<repo-root>'), 'utf8');
  const renderOnDemand = async (claim) => {
    const staged = [];
    const task = await deferClaimSections({ description: 'Claim the selected issue', metadata: { prompt: claim.prompt } },
      async (name, body) => { staged.push({ name, body }); return stagedPath(name); }, PATHS.installRoot);
    return { prompt: renderAgent({ ...claim, prompt: task.metadata.prompt }), staged };
  };

  it.each(['github', 'gitlab'])('stages the matching %s procedures for each target and completion policy', async (tracker) => {
    state.tracker = tracker;
    for (const target of [undefined, '42']) {
      for (const prCompletion of ['review-then-merge', 'merge-then-review', 'merge-on-green', 'leave-open', 'draft']) {
        const claim = await buildClaimWorkTask(app, { target, prCompletion });
        const { prompt, staged } = await renderOnDemand(claim);
        const leaveOpen = prCompletion === 'leave-open' || prCompletion === 'draft';
        const reviewsFirst = leaveOpen || prCompletion === 'review-then-merge';
        const names = [
          `claim-issue-filing-${tracker}`,
          `claim-epic-${tracker}`,
          ...(tracker === 'github' ? ['claim-handoff-github'] : []),
          `claim-release-paths-${tracker}`,
          `claim-comment-fallback-${tracker}`,
          ...(target ? [] : ['claim-blocked-reconcile']),
          ...(reviewsFirst ? [`claim-pr-side-review-${tracker}`] : []),
          'claim-stalled-suite',
          ...(tracker === 'github' ? ['claim-ci-late-registration'] : []),
          `claim-linked-screen-${tracker}`,
          `claim-ci-recovery-${tracker}`,
          ...(!leaveOpen ? [`claim-merge-${tracker}`, `claim-cleanup-${tracker}`] : []),
          ...(reviewsFirst ? ['claim-local-review'] : []),
        ];
        expect(staged.map(({ name }) => name)).toEqual(names);
        expect(bytes(prompt), `${tracker} ${target ?? 'unpinned'} ${prCompletion}`).toBeLessThanOrEqual(ON_DEMAND_CAP_BYTES);
        for (const { name, body } of staged) {
          expect(prompt).toContain(`READ \`${stagedPath(name)}\``);
          expect(prompt).not.toContain(body);
          expect(claim.prompt).toContain(body);
        }
        expect(prompt).toContain('Issue Filing Labels');
        expect(prompt).toContain('Do not treat an empty provider-required check set as a failure.');
        if (tracker === 'gitlab') expect(prompt).toContain('For a claimant, verify project assignment eligibility');
      }
    }
  });

  it('skips only the epic phase for a verified non-epic claim', async () => {
    const { staged } = await renderOnDemand(await buildClaimWorkTask(app, { target: '42', preverified: true, nonEpic: true }));
    expect(staged.map(({ name }) => name)).toEqual([
      'claim-issue-filing-github',
      'claim-handoff-github',
      'claim-release-paths-github',
      'claim-comment-fallback-github',
      'claim-pr-side-review-github',
      'claim-stalled-suite',
      'claim-ci-late-registration',
      'claim-linked-screen-github',
      'claim-ci-recovery-github',
      'claim-merge-github',
      'claim-cleanup-github',
      'claim-local-review',
    ]);
  });

  it('also defers Local Reviewer Procedure and skips comment/linked phases when preflighted', async () => {
    const { prompt, staged } = await renderOnDemand(await buildClaimWorkTask(app, {
      target: '42', preverified: true, nonEpic: true, commentsClear: true, linkedWorkClear: true, reviewers: ['ollama'],
    }));
    expect(staged.map(({ name }) => name)).toEqual([
      'claim-issue-filing-github',
      'claim-release-paths-github',
      'claim-pr-side-review-github',
      'claim-stalled-suite',
      'claim-ci-late-registration',
      'claim-ci-recovery-github',
      'claim-merge-github',
      'claim-cleanup-github',
      'claim-local-review',
      'claim-local-reviewer-procedure',
    ]);
    expect(prompt).toContain('When Phase 5 runs local reviewers, READ');
  });

  // #17471: the CLI-outcome report's own READ pointer used to keep the whole procedure inline.
  it('defers the procedure beside a CLI reviewer and keeps its run-id slot inline', async () => {
    const { prompt, staged } = await renderOnDemand(await buildClaimWorkTask(app, {
      target: '42', preverified: true, nonEpic: true, commentsClear: true, linkedWorkClear: true, reviewers: ['ollama', 'codex'],
    }));
    const procedure = staged.find(({ name }) => name === 'claim-local-reviewer-procedure');
    expect(procedure?.body).toContain('### ollama');
    expect(procedure.body).not.toContain(REVIEW_VERDICT_RUN_ID_TOKEN);
    expect(procedure.body).not.toContain('**CLI outcomes (orchestrator only):**');
    expect(prompt).toContain('When Phase 5 runs local reviewers, READ');
    expect(prompt).toContain('**CLI outcomes (orchestrator only):**');
    expect(prompt).not.toContain('### ollama');
  });

  it('defers the procedure of a review after the merge without tying it to Phase 5', async () => {
    const { prompt, staged } = await renderOnDemand(await buildClaimWorkTask(app, { target: '42', prCompletion: 'merge-then-review', reviewers: ['ollama'] }));
    expect(staged.map(({ name }) => name)).toContain('claim-local-reviewer-procedure');
    expect(prompt).toContain('When the configured reviewers read the merged change, READ');
    expect(prompt).not.toContain('When Phase 5 runs local reviewers, READ');
  });

  it('defers the tool-free comment gate and the fallback it replaces', async () => {
    const { prompt, staged } = await renderOnDemand(await buildClaimWorkTask(app, { target: '42', reviewers: ['ollama'] }));
    const gate = staged.find(({ name }) => name === 'claim-comment-gate');
    expect(gate?.body).toContain('## Tool-Free Public Comment Gate');
    expect(gate.body).toContain('COMMENT_REVIEW_SUSPICIOUS');
    expect(staged.map(({ name }) => name)).toContain('claim-comment-fallback-github');
    expect(prompt).toContain('When Phase 1 screens a candidate\'s comments, READ');
    expect(prompt).not.toContain('COMMENT_REVIEW_FAILED=');
    // A second pass finds only pointers and stages nothing more.
    const again = [];
    await deferClaimSections({ description: 'Claim the selected issue', metadata: { prompt } },
      async (name) => { again.push(name); return stagedPath(name); }, PATHS.installRoot);
    expect(again).toEqual([]);
  });
});
