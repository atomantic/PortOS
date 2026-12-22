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
  await screen.findByText('Example thread');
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

describe('GitHubThreadDrawer Autopilot skip reason', () => {
  beforeEach(() => vi.clearAllMocks());

  it('falls back to the refusal text for a code with no hand-off wording', async () => {
    await open(thread({ handoff: { lane: 'notification-resolve', skipped: 'comment-unchecked' } }, 'needs-you'));
    expect(screen.getByText(`Autopilot left it with you: ${AGENT_REFUSED_LABELS['comment-unchecked']}`)).toBeInTheDocument();
  });
});
