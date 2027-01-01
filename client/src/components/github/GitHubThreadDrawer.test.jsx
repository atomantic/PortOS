import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ getGitHubNotification: vi.fn() }));
vi.mock('../../services/apiGithub.js', () => ({ getGitHubNotification: api.getGitHubNotification }));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

import { AGENT_REFUSED_LABELS } from './githubTriageLabels';

const GitHubThreadDrawer = (await import('./GitHubThreadDrawer')).default;

const thread = (evidence, decision = 'suggest-done') => ({
  accountId: 'acct-1', threadId: 'thread-1', repoFullName: 'example-org/example-repo', title: 'Example thread',
  decision, trust: 'trusted', signals: [], events: [], evidence,
});
const open = async (detail) => {
  api.getGitHubNotification.mockResolvedValue(detail);
  render(<MemoryRouter><GitHubThreadDrawer accountId="acct-1" threadId="thread-1" /></MemoryRouter>);
  await screen.findByRole('dialog', { name: 'Example thread' });
};
const CLASSIFIER_LINE = 'Sorted by a local decision classifier, not the chat model';

describe('GitHubThreadDrawer Assist evidence', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says when a local decision classifier sorted the thread', async () => {
    await open(thread({ rule: 'ai-done', ai: { verdict: 'done', engine: 'jev' } }));
    expect(screen.getByText('Assist read it and found nothing for you to do')).toBeInTheDocument();
    expect(screen.getByText(CLASSIFIER_LINE)).toBeInTheDocument();
  });

  it('does not credit a classifier for a verdict the chat model gave', async () => {
    await open(thread({ rule: 'ai-done', ai: { verdict: 'done' } }));
    expect(screen.getByText('Assist read it and found nothing for you to do')).toBeInTheDocument();
    expect(screen.queryByText(CLASSIFIER_LINE)).not.toBeInTheDocument();
  });

  it('explains a thread the local-only classifier could not sort', async () => {
    await open(thread({ rule: 'default', ai: { skipped: 'untrusted-content-jev-abstained' } }, 'needs-you'));
    expect(screen.getByText('Assist did not sort it: The local classifier could not tell, and this source is set to never ask a chat model')).toBeInTheDocument();
    expect(screen.queryByText(CLASSIFIER_LINE)).not.toBeInTheDocument();
  });
});

describe('GitHubThreadDrawer title', () => {
  it('announces loading, then takes the thread title as its name', async () => {
    let resolve;
    api.getGitHubNotification.mockReturnValue(new Promise((done) => { resolve = done; }));
    render(<MemoryRouter><GitHubThreadDrawer accountId="acct-1" threadId="thread-1" /></MemoryRouter>);
    expect(screen.getByRole('dialog', { name: 'Notification' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    resolve(thread({}));
    expect(await screen.findByRole('dialog', { name: 'Example thread' })).toBeInTheDocument();
  });
});

describe('GitHubThreadDrawer Autopilot skip reason', () => {
  beforeEach(() => vi.clearAllMocks());

  it('falls back to the refusal text for a code with no hand-off wording', async () => {
    await open(thread({ handoff: { lane: 'notification-resolve', skipped: 'comment-unchecked' } }, 'needs-you'));
    expect(screen.getByText(`Autopilot left it with you: ${AGENT_REFUSED_LABELS['comment-unchecked']}`)).toBeInTheDocument();
  });
});

describe('GitHubThreadDrawer history wording', () => {
  beforeEach(() => vi.clearAllMocks());

  // One row per kind the server writes (githubNotifications.js, githubNotificationPullRequest.js,
  // githubNotificationAutopilot.js, githubNotificationResolveTask.js, githubNotificationDeployment.js).
  const at = '2026-12-22T10:00:00.000Z';
  const rows = [
    [{ kind: 'triaged', actor: 'automation', detail: { decision: 'suggest-done' } }, 'Triaged: Suggest done'],
    [{ kind: 'read', actor: 'operator' }, 'Marked read by you'],
    [{ kind: 'done', actor: 'automation' }, 'Done by Assist'],
    [{ kind: 'reopen', actor: 'operator' }, 'Back to inbox by you'],
    [{ kind: 'mute', actor: 'operator' }, 'Muted by you'],
    [{ kind: 'unsubscribe', actor: 'operator' }, 'Unsubscribed by you'],
    [{ kind: 'resubscribe', actor: 'operator' }, 'Resubscribed by you'],
    [{ kind: 'handed-off', actor: 'automation', detail: { lane: 'pr-reviewer' } }, 'Handed off to Untrusted:Review by Autopilot'],
    [{ kind: 'handed-off', actor: 'automation', detail: { action: 'do-review', taskId: 'task-1' } }, 'Handed off to Do:Review by Autopilot'],
    [{ kind: 'handed-off', actor: 'automation', detail: { action: 'untrusted-review' } }, 'Handed off to Untrusted:Review by Autopilot'],
    [{ kind: 'handed-off', actor: 'automation', detail: {} }, 'Handed off by Autopilot'],
    [{ kind: 'handed-off', actor: 'operator', detail: { action: 'do-review' } }, 'Handed off to Do:Review by you'],
    [{ kind: 'merged', actor: 'automation', detail: { method: 'squash' } }, 'Merged the pull request by Autopilot'],
    [{ kind: 'merged', actor: 'operator', detail: { method: 'squash' } }, 'Merged the pull request by you'],
    [{ kind: 'agent-failed', actor: 'automation', detail: {} }, 'Agent run failed by Autopilot'],
    [{ kind: 'deployment-approved', actor: 'operator', detail: {} }, 'Approved the deployment by you'],
    [{ kind: 'deployment-rejected', actor: 'operator', detail: {} }, 'Rejected the deployment by you'],
  ];

  it.each(rows)('describes %j', async (event, text) => {
    await open({ ...thread({}, 'needs-you'), events: [{ ...event, at }] });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
  });
});
