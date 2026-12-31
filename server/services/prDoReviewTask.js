/**
 * Queue the bundled `/do:review` workflow against ONE open pull request: the
 * install's review roster pointed at any open GitHub PR, delivering an inline
 * review; a manually authorized managed-app run may also deliver fixes.
 *
 *  - **No checkout in the live app.** The ordinary invocation carries
 *    `--no-apply`. A managed-app delivery run uses an independent scratch clone,
 *    since slashdo's automatic write path checks out the existing PR head.
 *  - **Reviewers are NOT resolved here.** The task carries the bare command;
 *    `promptSections/slashdo.js` resolves the roster from task metadata over
 *    Code Review Defaults at prompt build. Rendering `--review-with` at queue
 *    time would take slashdo's precedence-1 path, making task-level reviewer
 *    pins unreachable and freezing a roster that may sit queued. A per-run
 *    override is persisted as metadata (`reviewerConfig`) instead.
 *    **Self-review is the exception**: it is slashdo's own opt-out, so it rides
 *    the invocation (`--review-with none`, `REVIEW_AGENTS=[]`), and
 *    `resolveSlashdoReviewContract` recognizes it and prunes delegated reviewer
 *    loops so the pruning and the run agree.
 *  - **No contributor prose enters the prompt.** Only the PR number and URL;
 *    title, body and diff stay on the forge as untrusted data.
 */

import { UNTRUSTED_PULL_REQUEST_NOTICE } from '../lib/promptFencing.js';
import { getSlashdoWorkflow } from '../lib/slashdoCatalog.js';
import { emitLog } from './cos/cosEvents.js';
import { ServerError } from '../lib/errorHandler.js';
import { notificationAgentAccountBinding } from '../lib/githubNotificationTriage.js';

/** The bundled slashdo workflow this task runs. */
const DO_REVIEW_COMMAND = 'review';

/**
 * A `/do:review` task pinned to one request. `targetPullRequest` is the shared
 * "this task targets PR #N" key (`pr-reviewer` runs use it too); the two are told
 * apart by `slashdoCommand` here versus `analysisType` there.
 */
export const isDoReviewTask = (metadata) => metadata?.slashdoCommand === DO_REVIEW_COMMAND
  && metadata?.targetPullRequest != null;

/**
 * The task's agent-facing framing: which request, and that it is evidence rather
 * than instruction. Procedure lives in the inlined `/do:review` body.
 */
function renderDeliveryContext(delivery) {
  const { repoSpec, headSha, login } = delivery;
  const host = repoSpec.split('/')[0];
  return [
    'This is a managed-app review and delivery run. The bundled workflow owns the review, any narrow fixes and the final merge. Do not open a new PR.',
    `Before running the review workflow, verify with \`gh api --hostname ${host} user --jq .login\` that gh is acting as \`${login}\` on this host and the PR is still open, not draft, same-repository, and at \`${headSha}\`. If any evidence is unavailable or has changed, stop and report the gate. Do not silently change accounts or targets.`,
    `Use a fresh, independent scratch clone: \`dir=$(mktemp -d) && gh repo clone ${repoSpec} "$dir/repo"\`. Run the entire slashdo workflow there, never in the managed checkout or a shared Git worktree. A scratch clone separates Git state, not host privileges.`,
    'The workflow must repeat the branch write-access probe. If its explicit --apply gate now refuses, do not change or merge the PR; if the same head is still current, rerun as --no-apply without --merge and post the findings instead. Push only the scoped, tested fixes to this exact PR head branch, following the workflow’s lease checks. On push refusal, preserve any unpushed fixes and post actionable findings; never guess another target.',
    'Review the complete final diff and verify the reviewed SHA before accepting it. Do not approve or merge with unresolved accepted findings, an incomplete review, or failing required checks. Merge only using normal protections on the exact reviewed head. Never request admin merge, change protections, or delete the PR branch.',
    'Report pushed commits, the exact-head review outcome and the verified merge status, or the first blocking gate. Retain the scratch clone if it contains unpushed fixes; otherwise remove it when done.',
  ].join('\n');
}

function renderContext({ number, url, repoLabel, selfReview, delivery }) {
  return [
    `Review pull request #${number} in ${repoLabel} (${url}) and publish the result as a review on that pull request.`,
    '',
    UNTRUSTED_PULL_REQUEST_NOTICE,
    '',
    delivery ? renderDeliveryContext(delivery) : 'This run is review-only. The invocation carries `--no-apply`: publish findings as an inline review and do not commit, push, check the branch out, or merge. Landing the PR is a separate action the user triggers themselves.',
    ...(selfReview ? [
      '',
      'The invocation also carries `--review-with none`: YOU are the reviewer. Do not spawn, shell out to, or request any other review agent — your own pass is the whole review, so read the diff with the care you would otherwise delegate.',
    ] : []),
  ].join('\n');
}

/**
 * Queue and immediately start one `/do:review` run for an open pull request.
 *
 * Immediate dispatch because pressing the button IS the approval;
 * `suppressDequeue` keeps the autonomous dequeue from racing the force-spawn.
 * The result uses `spawnReviewLoopFollowUp`'s vocabulary (`duplicate` plus
 * `dispatch: { started, reason }`).
 *
 * `cos.js` is imported lazily to avoid its ~400-module closure in every test
 * that reaches this file (server/AGENTS.md, "Import scoping").
 *
 * `app` is null for a PR in a repo no app manages (PR mode reads through `gh`).
 * `reviewerConfig` is an already-sanitized override persisted for the prompt
 * layer; ignored under `selfReview`. `githubAccount` is the concrete viewer
 * selected (an implicit account may have a null login). `immediate: false`
 * leaves the task to the normal queue, for automation. `delivery` is a
 * server-verified managed-app allowance, never accepted from request JSON.
 * @returns {Promise<{task: Object|null, duplicate: boolean, dispatch: {started: boolean, reason: string|null}}>}
 */
export async function spawnPrDoReviewTask({
  app, pullRequest, repoFullName = '', provider, model, effort,
  selfReview = false, reviewerConfig = null, immediate = true,
  githubAccount = null, notificationAccount = null, notificationThreadId = null, notificationOrigin = 'user', delivery = null, forkAuthority = null,
} = {}) {
  const { addTask } = await import('./cos/cosTaskStore.js');
  const { forceSpawnTask } = await import('./cos/cos.js');
  const { number, url } = pullRequest;
  const managedDelivery = immediate && app && !notificationAccount && !githubAccount ? delivery : null;
  const appLabel = app ? String(app.name || app.id).replace(/\s+/g, ' ').trim() : repoFullName;
  const repoLabel = repoFullName || appLabel;

  const created = await addTask({
    description: `Review PR #${number} for ${appLabel}`,
    ...(app ? { app: app.id } : {}),
    priority: 'HIGH',
    context: renderContext({ number, url, repoLabel, selfReview, delivery: managedDelivery }),
    slashdoCommand: DO_REVIEW_COMMAND,
    // The URL selects PR mode. --apply is a second native write-access gate
    // at execution; --merge alone can otherwise merge a clean inline review.
    slashdoArgs: `${url} ${managedDelivery ? '--apply --merge' : '--no-apply'}${selfReview ? ' --review-with none' : ''}`,
    provider, model, effort,
    // Spread as top-level fields so `buildTaskMetadata` normalizes them like every
    // other dispatch surface; absent means the prompt layer uses Code Review Defaults.
    ...(selfReview ? {} : (reviewerConfig || {})),
    // The catalog's own posture for `review`, read so catalog changes reach here.
    ...getSlashdoWorkflow(DO_REVIEW_COMMAND).settings,
    // Historical report runs suppress commit/push guidance. Delivery instead
    // owns remote changes in its scratch clone, not in the app checkout.
    noCodeOutput: !managedDelivery,
    // Each `/do:*` body owns its own review sequence; a CoS loop on top would
    // review the review.
    reviewLoop: false,
    metadata: {
      targetPullRequest: number,
      ...(forkAuthority || {}),
      ...(managedDelivery ? { externalRepositoryOutput: true } : {}),
      ...(githubAccount ? { githubAccount } : {}),
      ...(notificationAccount ? { githubNotificationAccount: notificationAgentAccountBinding(notificationAccount, notificationOrigin) } : {}),
      ...(notificationAccount && notificationThreadId ? { githubNotificationReview: {
        accountId: notificationAccount.id, threadId: notificationThreadId, host: notificationAccount.host, repo: repoFullName, pullNumber: number,
      } } : {}),
    },
  }, 'user', { suppressDequeue: immediate });

  if (!created) return { task: null, duplicate: false, dispatch: { started: false, reason: null } };
  if (created.duplicate) {
    const existingAccount = created.metadata?.githubAccount || created.metadata?.githubNotificationAccount;
    const expectedAccount = githubAccount || (notificationAccount && notificationAgentAccountBinding(notificationAccount, notificationOrigin));
    if (expectedAccount && (!existingAccount
      || (existingAccount.id || existingAccount.accountId) !== (expectedAccount.id || expectedAccount.accountId)
      || existingAccount.host?.toLowerCase() !== expectedAccount.host.toLowerCase()
      || (existingAccount.login || '').toLowerCase() !== (expectedAccount.login || '').toLowerCase())) {
      throw new ServerError('A review for this PR is already queued under a different GitHub account; finish it before requesting this account', {
        status: 409, code: 'GITHUB_REVIEW_ACCOUNT_CONFLICT',
      });
    }
    emitLog('info', `🔍 /do:review for ${repoLabel} #${number} is already queued as ${created.id}`, {
      taskId: created.id, appId: app?.id || null, prNumber: number,
    });
    return { task: created, duplicate: true, dispatch: { started: false, reason: null } };
  }
  if (!immediate) return { task: created, duplicate: false, dispatch: { started: false, reason: null } };

  const spawn = await forceSpawnTask(created.id).catch(err => ({ error: err.message }));
  if (spawn?.error) {
    // Persisted and queued; report why it has not started.
    emitLog('warn', `⏳ Queued /do:review task ${created.id} for ${repoLabel} #${number} — ${spawn.error}`, {
      taskId: created.id, appId: app?.id || null, prNumber: number,
    });
    return { task: created, duplicate: false, dispatch: { started: false, reason: spawn.error } };
  }
  emitLog('info', `🔍 Started /do:review agent for task ${created.id} (${repoLabel} request #${number})`, {
    taskId: created.id, appId: app?.id || null, prNumber: number,
  });
  return { task: created, duplicate: false, dispatch: { started: true, reason: null } };
}
