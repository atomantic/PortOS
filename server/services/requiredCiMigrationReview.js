/** Store proposals in the machine-local notification ledger; agents submit only a read-only proof. */
import { getOriginInfo } from '../lib/gitRemote.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { NOTIFICATION_TYPES } from '../lib/notificationTypes.js';
import { ServerError } from '../lib/errorHandler.js';
import { logSecurityEvent } from '../lib/securityAuditLog.js';
import { getAppById } from './apps.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { getNotifications, replaceByMetadata, completeNotificationActions } from './notifications.js';
import { applyVerifiedRequiredCiMigration, isRequiredCiMigrationEnabled, verifyRequiredCiMigration } from './github/requiredCiMigration.js';

const type = NOTIFICATION_TYPES.REQUIRED_CI_MIGRATION;
const serialize = createFileWriteQueue();
const stale = () => new ServerError('The proposal is no longer current. Ask the agent to submit a fresh preview.', {
  status: 409, code: 'CI_CHECK_MIGRATION_STALE',
});

async function prepare(input, { forApply = false } = {}) {
  const app = await getAppById(input.appId);
  const origin = app?.repoPath && !app.archived ? await getOriginInfo(app.repoPath) : null;
  if (!origin || !['github.com', 'ssh.github.com'].includes(origin.host?.toLowerCase())
    || !/^[\w.-]+\/[\w.-]+$/.test(origin.fullName || '') || origin.fullName.split('/').some(part => part === '.' || part === '..')) {
    throw new ServerError('Choose an active, locally managed GitHub.com repository.', { status: 422, code: 'CI_CHECK_REPO_UNSUPPORTED' });
  }
  const repository = origin.fullName.toLowerCase();
  const applyEnabled = isRequiredCiMigrationEnabled(repository);
  if (forApply && !applyEnabled) {
    throw new ServerError('Enable this repository in PORTOS_GITHUB_RULESET_MIGRATION_REPOS on the PortOS host before applying.',
      { status: 403, code: 'CI_CHECK_MIGRATION_NOT_ENABLED' });
  }
  const { execGh } = await import('./github/github.js');
  const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  const api = async (endpoint, { method = 'GET', body } = {}) => {
    const args = ['api', '--hostname', 'github.com', '--method', method, endpoint];
    if (body) args.push('--input', '-');
    try {
      return JSON.parse(await execGh(args, 15_000, { cwd, env, ...(body ? { input: JSON.stringify(body) } : {}) }));
    } catch (err) {
      // Do not return arbitrary CLI errors or log a serialized request body.
      if (method === 'GET' && /^gh: (Branch not protected|Required status checks not enabled) \(HTTP 404\)$/i.test(err.ghStderr || err.message)) throw err;
      throw new ServerError(method === 'PUT'
        ? 'GitHub did not confirm the ruleset update. Verify current policy before retrying; the app account needs repository Administration write.'
        : 'GitHub could not verify the pull request, checks or branch policy with this app’s account.',
      { status: 502, code: 'CI_CHECK_MIGRATION_FORGE' });
    }
  };
  return { api, applyEnabled, verified: await verifyRequiredCiMigration(api, { ...input, repository }) };
}

export function proposeRequiredCiMigration(input) {
  return serialize(async () => {
    const { verified: { preview } } = await prepare(input);
    const { repository, pullNumber, remove, add, revision, prUrl } = preview;
    const key = `${repository}:${pullNumber}:${preview.rulesetId}:${remove}`;
    const existing = (await getNotifications({ type, includeHidden: true }))
      .find(entry => !entry.actionCompleted && entry.metadata?.ciMigrationKey === key && entry.metadata.revision === revision);
    const notification = existing || await replaceByMetadata('ciMigrationKey', key, {
      type, title: `Review required CI check change for ${repository} #${pullNumber}`,
      description: `Replace “${remove}” with ${add.map(name => `“${name}”`).join(', ')}. The new checks passed; no rules were changed.`,
      link: prUrl, priority: 'HIGH', metadata: { ciMigrationKey: key, revision, input },
    });
    return { queued: true, notificationId: notification.id, reviewPath: `/review/${encodeURIComponent(`ci-rules:${revision}`)}` };
  });
}

async function findPending(id) {
  const records = await getNotifications({ type, includeHidden: true });
  return records.find(record => record.id === id && !record.actionCompleted) ?? null;
}

export async function getRequiredCiMigrationPreview(id) {
  const entry = await findPending(id);
  if (!entry) throw stale();
  const { applyEnabled, verified: { preview } } = await prepare(entry.metadata.input);
  if (preview.revision !== entry.metadata.revision) throw stale();
  return { ...preview, applyEnabled };
}

export function approveRequiredCiMigration(notificationId, revision) {
  return serialize(async () => {
    const entry = await findPending(notificationId);
    if (!entry || entry.metadata.revision !== revision) throw stale();
    const { api, verified } = await prepare(entry.metadata.input, { forApply: true });
    if (verified.preview.revision !== revision) throw stale();

    // Current-head change requests remain a blocker; an approval here
    // authorizes only the rule edit and is never a GitHub review or merge.
    const preview = verified.preview;
    const reviews = await api(`repos/${preview.repository}/pulls/${preview.pullNumber}/reviews?per_page=100`);
    if (!Array.isArray(reviews) || reviews.length >= 100) throw stale();
    const decisions = new Map();
    for (const review of reviews) {
      if (review.user?.login && ['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(review.state)) {
        decisions.set(review.user.login, review);
      }
    }
    if ([...decisions.values()].some(review => review.state === 'CHANGES_REQUESTED')) {
      throw new ServerError('Resolve outstanding GitHub change requests before applying the migration.', {
        status: 409, code: 'CI_CHECK_MIGRATION_REVIEW_BLOCKED',
      });
    }
    const result = await applyVerifiedRequiredCiMigration(api, verified);
    logSecurityEvent('ci-check-migration.applied', { repository: preview.repository, rulesetId: preview.rulesetId,
      pullNumber: preview.pullNumber, head: preview.head, revision });
    await completeNotificationActions(candidate => candidate.id === notificationId && candidate.type === type);
    return result;
  });
}
