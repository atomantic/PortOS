import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// A CoS action body is arbitrary agent-authored markdown — thousands of words,
// its own heading outline, and raw technical payloads. This is the shape that
// made the queue unscannable (issue #3282).
const LONG_BODY = [
  '## Task Prompt',
  '',
  'Investigate the **failing** request and file a follow-up.',
  '',
  '- url: https://example.com/a_b_c/d',
  '- user-agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ExampleBrowser/1.0',
  '',
  '### Stack',
  '',
  '```',
  'TypeError: x is not a function',
  '    at foo (/app/a.js:1:2)',
  '```'
].join('\n');

const ITEM = {
  id: 'item-1',
  type: 'alert',
  status: 'pending',
  title: 'Client error reported',
  description: LONG_BODY,
  createdAt: '2026-08-01T12:00:00.000Z',
  metadata: {}
};

// A body short enough to fit the clamp, but whose flattened preview is still
// lossy — the link survives only in the markdown.
const SHORT_ITEM = {
  id: 'item-2',
  type: 'todo',
  status: 'pending',
  title: 'Read the scan report',
  description: 'See the [scan report](/data/reports/x.html) for details.',
  createdAt: '2026-08-01T11:00:00.000Z',
  metadata: {}
};

const COMPLETED_ITEM = {
  ...ITEM,
  id: 'item-3',
  status: 'completed',
  title: 'Completed review item',
  description: 'Already completed.'
};

const CREATED_PENDING_ITEM = {
  ...ITEM,
  id: 'item-4',
  title: 'New pending review item',
  description: 'Created after the completed view loaded.'
};

const FEEDBACK_ITEM = {
  id: 'feedback:agent-example',
  source: 'feedback',
  sourceRef: 'agent-example',
  sourceLabel: 'CoS run feedback',
  title: 'Rate completed CoS run',
  summary: 'Review an example change',
  timestamp: '2026-08-01T12:00:00.000Z',
  drillTo: '/cos/agents/agent-example?feedback=needs-feedback',
  operations: [{
    id: 'rate',
    label: 'Rate',
    available: true,
    input: { type: 'rating', required: true, options: ['positive', 'negative', 'neutral'] },
  }],
};

const TRIAGE_RECOMMENDATION = {
  id: 'ask:conversation-example',
  source: 'ask',
  sourceLabel: 'Ask answers',
  title: 'Optional answer ready',
  summary: 'A recommendation to triage',
  triageOperations: [
    { id: 'snooze', label: 'Snooze', available: true },
    { id: 'dismiss', label: 'Dismiss', available: true },
  ],
};

vi.mock('../services/apiAgents.js', () => ({
  addCosTask: vi.fn(() => Promise.resolve({ id: 'task-1' })),
  getCosAgent: vi.fn(),
  submitCosAgentFeedback: vi.fn(),
}));
vi.mock('../services/apiBrainThreads.js', () => ({
  createThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'New action' })),
  getThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'New action', status: 'open' })),
  updateThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'Updated action', status: 'open' })),
}));
vi.mock('../services/apiBrain.js', () => ({
  normalizeBrainScanReportPath: vi.fn((p) => p),
}));
vi.mock('../services/apiGithub.js', () => ({
  applyGitHubNotificationAction: vi.fn(),
  setGitHubNotificationMute: vi.fn(),
  resolveGitHubNotificationWithAgent: vi.fn(),
  actOnGitHubNotificationPullRequest: vi.fn(),
  getGitHubDeploymentReview: vi.fn(),
  reviewGitHubDeployment: vi.fn(),
}));
vi.mock('../services/apiProviders.js', () => ({
  getProviders: vi.fn(() => Promise.resolve({ providers: [] })),
}));
vi.mock('../services/apiHarnesses.js', () => ({
  getHarnessUpdateReference: vi.fn(() => Promise.resolve({ state: 'unknown' })),
}));

vi.mock('../services/apiReview.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getReviewQueue: vi.fn(() => Promise.resolve({ items: [], sources: {}, partial: false })),
  getReviewItems: vi.fn(async ({ status, limit, offset } = {}) => {
    const items = [ITEM, SHORT_ITEM, COMPLETED_ITEM].filter(item => !status || item.status === status);
    return limit === undefined ? items : { items: items.slice(offset, offset + limit), total: items.length, limit, offset };
  }),
  getReviewCounts: vi.fn(),
  getReviewBriefing: vi.fn(() => Promise.resolve(null)),
  completeReviewItem: vi.fn(() => Promise.resolve({})),
  dismissReviewItem: vi.fn(() => Promise.resolve({})),
  deleteReviewItem: vi.fn(() => Promise.resolve({})),
  updateReviewItem: vi.fn(() => Promise.resolve({})),
  bulkUpdateReviewStatus: vi.fn(() => Promise.resolve({})),
  resolveReviewQueueItem: vi.fn(() => Promise.resolve({})),
  triageReviewQueueItem: vi.fn(() => Promise.resolve({})),
  promoteAskReviewQueueItem: vi.fn(() => Promise.resolve({})),
}));

vi.mock('../services/socket', () => ({
  onSocketReconnect: () => vi.fn(),
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }
}));

const routerState = vi.hoisted(() => ({
  navigate: vi.fn(),
  setSearchParams: vi.fn(),
  actionId: undefined,
  searchParams: new URLSearchParams(),
}));

vi.mock('../lib/router/index.js', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>,
  useNavigate: () => routerState.navigate,
  useParams: () => ({ actionId: routerState.actionId }),
  useSearchParams: () => [routerState.searchParams, routerState.setSearchParams]
}));

import Review from './Review';
import {
  getReviewCounts,
  getReviewQueue,
  resolveReviewQueueItem,
  triageReviewQueueItem,
  getReviewItems,
  getReviewBriefing,
  updateReviewItem,
} from '../services/apiReview.js';
import { getHarnessUpdateReference } from '../services/apiHarnesses.js';
import {
  applyGitHubNotificationAction,
  setGitHubNotificationMute,
  actOnGitHubNotificationPullRequest,
  getGitHubDeploymentReview,
  reviewGitHubDeployment,
} from '../services/apiGithub.js';
import { addCosTask, getCosAgent, submitCosAgentFeedback } from '../services/apiAgents.js';
import { createThread, getThread, updateThread } from '../services/apiBrainThreads.js';
import socket from '../services/socket';
import toast from '../components/ui/Toast';
import { __resetActionQueue } from '../hooks/useActionQueue';

const SUMMARY_COUNTS = { total: 8, alert: 3, todo: 1, briefing: 0, cos: 4 };

const summaryValue = (label) => {
  const labelNode = screen.getAllByText(label, { exact: true })
    .find(node => node.matches('span.text-xs'));
  return labelNode?.parentElement?.querySelector('span.text-sm')?.textContent;
};

// jsdom reports 0 for scrollHeight/clientHeight, so nothing measures as
// overflowing unless we force it.
const forceOverflow = () =>
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

beforeEach(() => {
  __resetActionQueue();
  vi.clearAllMocks();
  routerState.actionId = undefined;
  routerState.searchParams = new URLSearchParams();
  getReviewCounts.mockResolvedValue(SUMMARY_COUNTS);
});

// The items and counts resources each register a listener per event; fire all of them like the real socket.
const socketHandler = event => {
  const handlers = socket.on.mock.calls.filter(([name]) => name === event).map(([, fn]) => fn);
  return handlers.length ? payload => handlers.forEach(fn => fn(payload)) : undefined;
};

const actionQueueBody = () => document.getElementById(`review-item-body-action-queue-${ITEM.id}`);

const GITHUB_NOTIFICATION = {
  accountId: 'example-account', accountLabel: 'Example account', threadId: '42',
  title: 'Example GitHub review', repoFullName: 'acme/app', subjectType: 'PullRequest',
  reason: 'review_requested', state: 'open', unread: true, readOnGithub: false,
  updatedAt: '2026-10-20T12:00:00.000Z', ruleKind: 'review-requested',
  agent: { refused: null, pin: null }, htmlUrl: 'https://github.com/acme/app/pull/42',
};
const githubQueue = (notification = GITHUB_NOTIFICATION) => ({
  items: [{
    id: 'github:example-account/42', source: 'github', sourceLabel: 'GitHub alerts', required: true,
    title: notification.title, revision: notification.updatedAt, operations: [],
    drillTo: '/devtools/github/inbox/example-account/42', githubNotification: notification,
  }], sources: { github: { label: 'GitHub alerts', total: 1 } }, partial: false,
});

it('opens a software update action in the existing guarded updater', async () => {
  routerState.actionId = 'updates:node';
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: 'updates:node', source: 'updates', sourceLabel: 'Software updates', required: true,
    title: 'Node.js security update needed', summary: 'Running v26.0.0; target v26.13.0. Restart required.',
    severity: 'high', operations: [], drillTo: '/apps/portos-default/update', drillLabel: 'Open PortOS update',
    triageOperations: [{ id: 'snooze', label: 'Snooze', available: true }],
  }] });
  render(<Review />);
  const drawer = await screen.findByRole('dialog');
  fireEvent.click(within(drawer).getByRole('button', { name: 'Open PortOS update' }));
  expect(routerState.navigate).toHaveBeenCalledWith('/apps/portos-default/update');
  expect(resolveReviewQueueItem).not.toHaveBeenCalled();
});

it('starts the offered Node.js update in place and shows the restart status', async () => {
  const request = vi.fn(async (url) => Response.json(url.endsWith('/node-runtime')
    ? { started: true, restart: true } : { version: '1.7.1', uptime: 60 }));
  vi.stubGlobal('fetch', request);
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: 'updates:node', source: 'updates', title: 'Node.js update available', operations: [],
    nodeUpdateVersion: 'v26.13.0', drillTo: '/apps/portos-default/update',
  }] });
  render(<Review />);
  const update = await screen.findByRole('button', { name: 'Update Node.js to v26.13.0 and restart' });
  fireEvent.click(update);
  expect(update).toBeDisabled();
  await waitFor(() => expect(request).toHaveBeenCalledWith('/api/update/node-runtime', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ version: 'v26.13.0' }),
  })));
  expect(screen.getByText('Updating Node.js. This page reloads when PortOS is back.')).toBeInTheDocument();
  expect(routerState.navigate).not.toHaveBeenCalled();
});

it('shows the harness update destination beside snooze in the action row', async () => {
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: 'updates:harness:example', source: 'updates', sourceLabel: 'Software updates', required: true,
    title: 'Example CLI update available', operations: [], drillTo: '/ai/harnesses/example', drillLabel: 'Open harness',
    triageOperations: [{ id: 'snooze', label: 'Snooze', available: true }],
  }] });
  render(<Review />);
  expect(await screen.findByRole('combobox', { name: 'Snooze Example CLI update available' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open harness' }));
  expect(routerState.navigate).toHaveBeenCalledWith('/ai/harnesses/example');
  expect(resolveReviewQueueItem).not.toHaveBeenCalled();
});

it.each([
  ['example', 'Example CLI', false, 'unknown'],
  ['grok', 'Grok Build CLI', true, 'managed-grok'],
])('starts the guarded %s update from the action row without navigating away', async (id, label, managedGrok, state) => {
  const request = vi.fn(async () => new Response(JSON.stringify({ error: 'Agent work is active.' }), { status: 409, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', request);
  getHarnessUpdateReference.mockResolvedValueOnce({ state, ticket: '00000000-0000-4000-8000-000000000001' });
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: `updates:harness:${id}`, source: 'updates', sourceLabel: 'Software updates', required: true,
    title: `${label} update available`, operations: [], drillTo: `/ai/harnesses/${id}`,
    harnessUpdate: { id, label, installedVersion: '1.2.3', candidateVersion: '1.2.4', updatable: true, managedGrok },
  }] });
  render(<Review />);
  fireEvent.click(await screen.findByRole('button', { name: `Update ${label}` }));
  if (managedGrok) expect(screen.getByText('PortOS will verify the checksum and install Grok Unified 1.2.4.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Start update' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith(`/api/harnesses/review-update?runtime=${id}&expectedVersion=1.2.3&candidateVersion=1.2.4&ticket=00000000-0000-4000-8000-000000000001`, expect.objectContaining({ method: 'POST' })));
  expect(routerState.navigate).not.toHaveBeenCalled();
  expect(await screen.findByText('Agent work is active.')).toBeInTheDocument();
});

it('shows unverified update checks as background status instead of an action', async () => {
  getReviewQueue.mockResolvedValueOnce({ partial: true, items: [], sources: {
    updates: { label: 'Software updates', availability: 'partial', available: true, incomplete: true },
  } });
  render(<Review />);
  expect(await screen.findByText('Some checks for Software updates are unverified; automatic checks will retry.')).toBeInTheDocument();
  expect(screen.getByText('Checks incomplete')).toHaveClass('text-port-text-muted');
  expect(screen.queryByText('Nothing needs you today')).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: /^Snooze/ })).not.toBeInTheDocument();
});

it.each([
  [true, 2, 'At least 2 required'],
  [false, 0, '0 required'],
])('keeps the existing count when partial is %s and %i actions are required', async (partial, count, label) => {
  const items = Array.from({ length: count }, (_, idx) => ({
    id: `health:example-${idx}`, source: 'health', required: true, title: `Example action ${idx}`, operations: [],
  }));
  getReviewQueue.mockResolvedValueOnce({ partial, items, sources: {} });
  render(<Review />);
  expect(await screen.findByText(label, { exact: false })).toBeInTheDocument();
});

it('uses the source destination instead of sending a semantic review descriptor as a mutation', async () => {
  routerState.actionId = 'x:draft-example';
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: 'x:draft-example', source: 'x', sourceLabel: 'X drafts', required: true,
    title: 'Draft awaiting review', drillTo: '/x/example/drafts',
    operations: [{ id: 'review', label: 'Review', available: true }],
    triageOperations: [{ id: 'snooze', label: 'Snooze', available: true }],
  }] });
  render(<Review />);
  const drawer = await screen.findByRole('dialog');
  expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'Open source' })).toHaveLength(2);
  fireEvent.click(within(drawer).getByRole('button', { name: 'Open source' }));
  expect(routerState.navigate).toHaveBeenCalledWith('/x/example/drafts');
  expect(resolveReviewQueueItem).not.toHaveBeenCalled();
});

describe('GitHub alerts in central Actions', () => {
  beforeEach(() => getReviewQueue.mockReset().mockResolvedValue({ items: [], sources: {}, partial: false }));
  afterEach(() => getReviewQueue.mockReset().mockResolvedValue({ items: [], sources: {}, partial: false }));
  it('uses the inbox controls and clears a handled alert immediately while the queue refresh is pending', async () => {
    getReviewQueue.mockResolvedValueOnce(githubQueue()).mockImplementationOnce(() => new Promise(() => {}));
    applyGitHubNotificationAction.mockResolvedValue({ ...GITHUB_NOTIFICATION, state: 'done', unread: false });
    render(<Review />);
    const title = await screen.findByRole('link', { name: GITHUB_NOTIFICATION.title });
    expect(title).toHaveAttribute('href', '/review/github%3Aexample-account%2F42?view=today');
    expect(screen.getByText('GitHub alerts')).toBeInTheDocument();
    expect(screen.getByText(/1 required/)).toBeInTheDocument();
    const card = title.closest('article');
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', GITHUB_NOTIFICATION.htmlUrl);
    fireEvent.click(within(card).getByRole('button', { name: /More actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Mute' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Unsubscribe' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Add automation rule/ })).toHaveAttribute('href', expect.stringContaining('/devtools/github/automations?'));
    fireEvent.click(within(card).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: GITHUB_NOTIFICATION.title })).not.toBeInTheDocument());
    expect(applyGitHubNotificationAction).toHaveBeenCalledWith('example-account', '42', 'done');
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();
  });

  it('mutes only the notification type in PortOS and allows the same row back after unmute', async () => {
    getReviewQueue.mockResolvedValueOnce(githubQueue());
    setGitHubNotificationMute.mockResolvedValue({ muted: true });
    render(<Review />);
    await screen.findByRole('link', { name: GITHUB_NOTIFICATION.title });
    fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mute "Review requested" for acme/app in PortOS' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: GITHUB_NOTIFICATION.title })).not.toBeInTheDocument());
    expect(setGitHubNotificationMute).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'example-account', repoFullName: 'acme/app', reason: 'review_requested', muted: true,
    }));
    expect(applyGitHubNotificationAction).not.toHaveBeenCalled();

    getReviewQueue.mockResolvedValueOnce(githubQueue());
    await act(async () => socketHandler('github:notifications:changed')?.({ accountId: 'example-account' }));
    expect(await screen.findByRole('link', { name: GITHUB_NOTIFICATION.title })).toBeInTheDocument();
  });

  it('keeps failed actions visible and preserves the server refusal for suspicious alerts', async () => {
    getReviewQueue.mockResolvedValueOnce(githubQueue({ ...GITHUB_NOTIFICATION, suspect: true, agent: { refused: 'suspect' } }));
    applyGitHubNotificationAction.mockRejectedValueOnce(new Error('Unavailable'));
    render(<Review />);
    await screen.findByRole('link', { name: GITHUB_NOTIFICATION.title });
    expect(screen.getByRole('button', { name: 'Resolve with agent' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(applyGitHubNotificationAction).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: GITHUB_NOTIFICATION.title })).toBeInTheDocument();
  });

  it('offers PR review and merge controls and applies their response in place', async () => {
    const notification = { ...GITHUB_NOTIFICATION,
      pullRequest: { number: 42, mergeEligible: true, doReviewEligible: true, reviewEligible: false },
    };
    getReviewQueue.mockResolvedValueOnce(githubQueue(notification)).mockImplementationOnce(() => new Promise(() => {}));
    actOnGitHubNotificationPullRequest.mockResolvedValue({ merged: true,
      notification: { ...notification, pullRequest: null, decision: 'suggest-mark-read' },
    });
    render(<Review />);
    expect(await screen.findByRole('button', { name: 'Do:Review' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve with agent' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge #42' }));
    await waitFor(() => expect(actOnGitHubNotificationPullRequest).toHaveBeenCalledWith('example-account', '42',
      { action: 'merge', method: 'merge', deleteBranch: false }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Mark done' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge' })).not.toBeInTheDocument();
  });

  it('offers the full deployment review from a notification deep link', async () => {
    routerState.actionId = 'github:example-account/42';
    const notification = { ...GITHUB_NOTIFICATION, deployment: { name: 'Example deployment', runId: 12 } };
    getReviewQueue.mockResolvedValueOnce(githubQueue(notification));
    getGitHubDeploymentReview.mockResolvedValue({ environments: [{ environmentId: 7, name: 'Staging', canApprove: true, reviewers: [] }] });
    reviewGitHubDeployment.mockResolvedValue({ ...notification, state: 'done', unread: false });
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and deploy' }));
    await waitFor(() => expect(reviewGitHubDeployment).toHaveBeenCalledWith('example-account', '42', { state: 'approved', environmentIds: [7] }));
    expect(routerState.navigate).toHaveBeenCalledWith('/review?view=today', { replace: true });
  });
});

// Wait for the toggle that controls one specific element. `findAllByRole`
// alone is not enough: a forceToggle card renders its toggle on the first
// paint, so the query resolves before the overflow-measuring passive effects
// that reveal the other cards' toggles have flushed.
const findToggleFor = async (controlsId) => {
  let toggle;
  await waitFor(() => {
    toggle = screen.getAllByRole('button', { name: /Show more/ })
      .find(b => b.getAttribute('aria-controls') === controlsId);
    expect(toggle).toBeTruthy();
  });
  return toggle;
};

describe('Review Hub queue-card triage (#3282)', () => {
  it('previews the body as clamped plain text instead of full markdown', async () => {
    render(<Review />);

    const body = await waitFor(() => {
      const el = actionQueueBody();
      expect(el).toBeTruthy();
      return el;
    });

    // Three-line clamp on the element that actually carries the text — a clamp
    // on a wrapper around block-level markdown does not clamp at all.
    expect(body).toHaveClass('line-clamp-3');
    // Flattened: heading/list/fence markers stripped, words kept.
    expect(body.textContent).toContain('Task Prompt');
    expect(body.textContent).toContain('Investigate the failing request');
    expect(body.textContent).not.toContain('##');
    expect(body.textContent).not.toContain('**');
    // Technical payloads survive the flatten byte-for-byte — a preview that
    // rewrites `10_15_7` to `10157` is worse than one that shows a marker.
    expect(body.textContent).toContain('Mac OS X 10_15_7');
    expect(body.textContent).toContain('https://example.com/a_b_c/d');
    // The foreign body contributes no headings to this page's outline.
    expect(screen.queryByRole('heading', { name: 'Task Prompt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Stack' })).not.toBeInTheDocument();
  });

  it('keeps the per-card decisions available without expanding', async () => {
    render(<Review />);
    await waitFor(() => expect(actionQueueBody()).toBeTruthy());

    // Source-owned alerts cannot be silently accepted or deleted. Dismissal
    // remains available as the explicit triage action.
    expect(screen.queryByTitle('Accept')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Reject').length).toBeGreaterThan(0);
    expect(screen.getAllByTitle('Delete')).toHaveLength(2);
  });

  it('queues an app-scoped investigation without resolving the alert', async () => {
    const investigation = { app: 'example-app', description: 'Fix process failure', prompt: 'Inspect example-worker logs and verify recovery.' };
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
      id: 'health:process_errored:7', source: 'health', sourceLabel: 'Health anomalies',
      title: 'Errored process: example-worker', investigation,
      operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
    }] });
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Queue agent to investigate' }));
    await waitFor(() => expect(addCosTask).toHaveBeenCalledWith({ ...investigation, isInvestigation: true }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Agent queued' })).toBeDisabled();
    expect(screen.getByText('Errored process: example-worker')).toBeInTheDocument();
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();
  });

  it('lets a corrected health issue be resolved from its card', async () => {
    const item = {
      id: 'health:success_drop:example', source: 'health', sourceLabel: 'Health anomalies',
      title: 'Low success rate: example', summary: '3% success across the last 30 runs',
      operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
    };
    getReviewQueue.mockResolvedValueOnce({ partial: false, items: [item], sources: {} });
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark resolved' }));
    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledWith(item.id, { operation: 'complete' }));
    await waitFor(() => expect(screen.queryByText(item.title)).not.toBeInTheDocument());
  });

  it('forwards an explicit source operation for source-owned queue actions', async () => {
    getReviewQueue.mockResolvedValueOnce({
      partial: false,
      items: [{
        id: 'memory:memory-1',
        source: 'review',
        sourceLabel: 'Stored review obligations',
        title: 'Memory approval',
        summary: 'Approve a memory',
        timestamp: '2026-09-20T00:00:00.000Z',
        drillTo: '/cos/memory',
        operations: [
          { id: 'approve', label: 'Approve', available: true },
          { id: 'reject', label: 'Reject', available: true },
        ],
      }],
      sources: {},
    });

    render(<Review />);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    fireEvent.click(approve);

    await waitFor(() => expect(resolveReviewQueueItem).toHaveBeenCalledWith(
      'memory:memory-1',
      { operation: 'approve' },
    ));
  });

  it('shows linked app and blocked task context with a direct PR link', async () => {
    const item = {
      id: 'threads:pr-follow-up',
      source: 'threads',
      sourceLabel: 'Brain commitments',
      title: 'PR follow-up needs attention',
      summary: 'Fix the merge follow-up or merge the PR manually. Still blocked: Repository path is unavailable.',
      timestamp: '2026-09-24T20:00:00.000Z',
      drillTo: '/brain/threads?thread=pr-follow-up',
      operations: [{ id: 'complete', label: 'Complete', available: true }],
      meta: {
        localStatus: 'open',
        taskStatus: 'blocked',
        blockedCategory: 'app-unresolved',
        appLabel: 'Example Repo',
        reviewLoopPRUrl: 'https://github.com/example-org/example-repo/pull/9',
      },
    };
    getReviewQueue.mockResolvedValueOnce({ items: [item], sources: {}, partial: false });

    render(<Review />);

    expect(await screen.findByText(item.summary)).toBeInTheDocument();
    expect(screen.getByText('App: Example Repo')).toBeInTheDocument();
    expect(screen.getByText('Task: blocked')).toBeInTheDocument();
    expect(screen.getByText('Block: app-unresolved')).toBeInTheDocument();
    const openPr = screen.getByRole('link', { name: 'Open pull request' });
    expect(openPr).toHaveAttribute('href', item.meta.reviewLoopPRUrl);
    expect(openPr).toHaveAttribute('target', '_blank');
    expect(openPr).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows durable snooze and recommendation-dismiss controls', async () => {
    getReviewQueue.mockResolvedValueOnce({ items: [TRIAGE_RECOMMENDATION], sources: {}, partial: false });

    render(<Review />);
    const snooze = await screen.findByRole('combobox', { name: 'Snooze Optional answer ready' });
    expect(screen.getByRole('button', { name: 'Dismiss this recommendation' })).toBeInTheDocument();

    fireEvent.change(snooze, { target: { value: String(60 * 60 * 1000) } });

    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledWith(
      TRIAGE_RECOMMENDATION.id,
      { operation: 'snooze', snoozedUntil: expect.any(String) },
    ));
  });

  it('persists dismissal only for an optional recommendation', async () => {
    getReviewQueue.mockResolvedValueOnce({ items: [TRIAGE_RECOMMENDATION], sources: {}, partial: false });

    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss this recommendation' }));

    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledWith(
      TRIAGE_RECOMMENDATION.id,
      { operation: 'dismiss' },
    ));
  });

  it('renders the agent run card inline in the queue and submits feedback without opening the drawer', async () => {
    getReviewQueue.mockResolvedValueOnce({ items: [FEEDBACK_ITEM], sources: {}, partial: false });
    getCosAgent.mockResolvedValue({
      id: 'agent-example', status: 'completed', taskId: 'user-example',
      startedAt: '2026-08-01T11:00:00Z', completedAt: '2026-08-01T12:00:00Z',
      metadata: { taskDescription: 'Full example task context', taskType: 'user' },
      output: [{ line: 'Example diagnostic output', timestamp: '2026-08-01T12:00:00Z' }],
    });
    submitCosAgentFeedback.mockResolvedValue({ success: true, agent: { id: 'agent-example', feedback: { rating: 'positive' } } });
    render(<Review />);
    expect(await screen.findByText('Full example task context')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review run and give feedback' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark as helpful: agent-example' }));
    await waitFor(() => expect(submitCosAgentFeedback).toHaveBeenCalledWith('agent-example', { rating: 'positive', comment: undefined }, { silent: true }));
    expect(routerState.navigate).not.toHaveBeenCalled();
  });

  it.each([['positive', 'Mark as helpful'], ['negative', 'Mark as not helpful']])('reviews the completed run and submits %s feedback using the shared agent card', async (rating, label) => {
    routerState.actionId = FEEDBACK_ITEM.id;
    getReviewQueue.mockResolvedValueOnce({ items: [FEEDBACK_ITEM], sources: {}, partial: false });
    getCosAgent.mockResolvedValue({
      id: 'agent-example', status: 'completed', taskId: 'user-example',
      startedAt: '2026-08-01T11:00:00Z', completedAt: '2026-08-01T12:00:00Z',
      metadata: { taskDescription: 'Full example task context', taskType: 'user' },
      output: [{ line: 'Example diagnostic output', timestamp: '2026-08-01T12:00:00Z' }],
    });
    submitCosAgentFeedback.mockResolvedValue({ success: true, agent: { id: 'agent-example', feedback: { rating } } });
    render(<Review />);
    expect(await screen.findByText('Full example task context')).toBeInTheDocument();
    expect(await screen.findByText('No completion summary was saved. The runner transcript is available separately.')).toBeInTheDocument();
    expect(screen.queryByText('Example diagnostic output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
    expect(await screen.findByText('Example diagnostic output')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: `${label}: agent-example` }));
    await waitFor(() => expect(submitCosAgentFeedback).toHaveBeenCalledWith('agent-example', { rating, comment: undefined }, { silent: true }));
    await waitFor(() => expect(routerState.navigate).toHaveBeenCalledWith('/review?view=today', { replace: true }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();
  });

  it('keeps failed run loads retryable without exposing a separate rating form', async () => {
    routerState.actionId = FEEDBACK_ITEM.id;
    getReviewQueue.mockResolvedValueOnce({ items: [FEEDBACK_ITEM], sources: {}, partial: false });
    getCosAgent.mockRejectedValueOnce(new Error('Unavailable'));
    render(<Review />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this agent run');
    expect(screen.queryByRole('button', { name: 'Mark as helpful: agent-example' })).not.toBeInTheDocument();
    getCosAgent.mockResolvedValue({ id: 'agent-example', status: 'completed', metadata: { taskType: 'user' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Mark as helpful: agent-example' })).toBeInTheDocument();
  });

  it('renders the full markdown behind Show more, height-capped', async () => {
    forceOverflow();
    render(<Review />);
    await waitFor(() => expect(actionQueueBody()).toBeTruthy());

    const toggle = await findToggleFor(`review-item-body-action-queue-${ITEM.id}`);
    fireEvent.click(toggle);

    expect(screen.getByRole('heading', { name: 'Task Prompt' })).toBeInTheDocument();
    expect(actionQueueBody()).toHaveClass('max-h-80', 'overflow-y-auto');
  });

  it('still offers Show more when a short body loses markup to the flatten', async () => {
    // No forced overflow: this body fits the 3-line clamp. Without the lossy
    // check the link would be stranded as inert text with no way to reach it.
    render(<Review />);
    const shortBodyId = `review-item-body-action-queue-${SHORT_ITEM.id}`;
    await waitFor(() => expect(document.getElementById(shortBodyId)).toBeTruthy());

    expect(document.getElementById(shortBodyId).textContent).toBe('See the scan report for details.');
    expect(screen.queryByRole('link', { name: 'scan report' })).not.toBeInTheDocument();

    const toggle = await findToggleFor(shortBodyId);
    fireEvent.click(toggle);
    expect(screen.getAllByRole('link', { name: 'scan report' }).length).toBeGreaterThan(0);
  });

  it('gives a clamped title a real disclosure rather than a hover-only tooltip', async () => {
    // `title` never fires on touch, and the issue measures this page at 375px
    // wide — a two-line-clamped title needs a control, not a tooltip.
    forceOverflow();
    render(<Review />);
    const titleId = `review-item-title-action-queue-${ITEM.id}`;
    await waitFor(() => expect(document.getElementById(titleId)).toBeTruthy());

    expect(document.getElementById(titleId)).toHaveClass('line-clamp-2');
    expect(await findToggleFor(titleId)).toBeTruthy();
  });

  it('scopes the body id per placement so the duplicate card is not an id collision', async () => {
    render(<Review />);
    await waitFor(() => expect(actionQueueBody()).toBeTruthy());

    // The same actionable item renders twice: Action Queue + its Alerts section.
    expect(document.getElementById(`review-item-body-section-alert-${ITEM.id}`)).toBeTruthy();
    expect(document.querySelectorAll(`[id="review-item-body-action-queue-${ITEM.id}"]`)).toHaveLength(1);
  });
});

describe.each([
  ['resolve', resolveReviewQueueItem, 'Mark resolved', 'complete'],
  ['triage', triageReviewQueueItem, 'Dismiss this recommendation', 'dismiss'],
])('Review Hub %s navigation', (_kind, mutate, button, operation) => {
  const action = {
    ...TRIAGE_RECOMMENDATION,
    operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
  };
  const commitment = {
    id: 'todo:example',
    source: 'todo',
    sourceRef: 'example',
    title: 'Another commitment',
    summary: 'Original notes',
    operations: [],
  };
  const queue = (...items) => ({ items, sources: {}, partial: false });

  async function startOperation() {
    const mutation = Promise.withResolvers();
    routerState.actionId = action.id;
    getReviewQueue.mockResolvedValueOnce(queue(action, commitment));
    mutate.mockReturnValueOnce(mutation.promise);
    const page = render(<Review />);
    const drawer = within(await screen.findByRole('dialog', { name: action.title }));
    fireEvent.click(drawer.getByRole('button', { name: button }));
    expect(mutate).toHaveBeenCalledWith(action.id, { operation });
    return { ...page, mutation };
  }

  it('preserves a newer action and its unsaved draft when the mutation finishes', async () => {
    const { rerender, mutation } = await startOperation();
    routerState.actionId = commitment.id;
    rerender(<Review />);
    const drawer = within(await screen.findByRole('dialog', { name: commitment.title }));
    fireEvent.change(drawer.getByLabelText('Notes'), { target: { value: 'Unsaved notes' } });

    getReviewQueue.mockResolvedValueOnce(queue(commitment));
    await act(async () => mutation.resolve({}));

    expect(getReviewQueue).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(action.title)).not.toBeInTheDocument();
    expect(routerState.navigate).not.toHaveBeenCalled();
    expect(drawer.getByLabelText('Notes')).toHaveValue('Unsaved notes');
  });

  it('preserves a newer view of the same action when the queue refresh finishes', async () => {
    const { rerender, mutation } = await startOperation();
    const refresh = Promise.withResolvers();
    getReviewQueue.mockReturnValueOnce(refresh.promise);
    await act(async () => mutation.resolve({}));
    expect(getReviewQueue).toHaveBeenLastCalledWith({ view: 'today', silent: true });

    routerState.searchParams = new URLSearchParams('view=all');
    getReviewQueue.mockResolvedValueOnce(queue(action, commitment));
    rerender(<Review />);
    await screen.findByRole('dialog', { name: action.title });
    await act(async () => refresh.resolve(queue(commitment)));

    expect(getReviewQueue).toHaveBeenCalledTimes(3);
    expect(getReviewQueue).toHaveBeenLastCalledWith({ view: 'all', silent: true });
    expect(routerState.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: action.title })).toBeInTheDocument();
  });

  it('closes the originating route even when the refreshed queue removes its action', async () => {
    const { mutation } = await startOperation();
    getReviewQueue.mockResolvedValueOnce(queue(commitment));
    await act(async () => mutation.resolve({}));

    expect(getReviewQueue).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog', { name: action.title })).not.toBeInTheDocument();
    expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=today', { replace: true });
  });
});

describe('Actions commitments workspace (#7739)', () => {
  it.each([
    ['threads', updateThread, 'notes', ['Local status', 'Priority', 'Next action', 'Due date']],
    ['todo', updateReviewItem, 'description', []],
  ])('locks %s commitment fields during saves and preserves the draft on failure', async (source, update, notesKey, extraFields) => {
    const item = {
      id: `${source}:example`,
      source,
      sourceRef: 'example',
      title: 'Example commitment',
      summary: 'Original notes',
      operations: [],
    };
    const fields = ['Title', 'Notes', ...extraFields];
    const detail = Promise.withResolvers();
    if (source === 'threads') {
      getThread.mockReturnValueOnce(detail.promise).mockResolvedValueOnce({ id: item.sourceRef, title: item.title, notes: item.summary });
    }
    const queue = { partial: false, sources: {}, items: [item] };
    getReviewQueue.mockResolvedValueOnce(queue);
    routerState.actionId = item.id;

    render(<Review />);
    const drawer = within(await screen.findByRole('dialog'));
    if (source === 'threads') {
      expect(drawer.getByLabelText('Notes')).toBeDisabled();
      await act(async () => detail.reject(new Error('Example detail read failed')));
      expect(drawer.getByRole('alert')).toHaveTextContent('Commitment details could not be loaded');
      expect(drawer.getByRole('button', { name: 'Save changes' })).toBeDisabled();
      fireEvent.click(drawer.getByRole('button', { name: 'Retry' }));
    }
    await waitFor(() => expect(drawer.getByLabelText('Notes')).toHaveValue(item.summary));
    fireEvent.change(drawer.getByLabelText('Notes'), { target: { value: 'Draft notes' } });

    const failed = Promise.withResolvers();
    const successful = Promise.withResolvers();
    update.mockReturnValueOnce(failed.promise).mockReturnValueOnce(successful.promise);
    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    expect(drawer.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    for (const field of fields) expect(drawer.getByLabelText(field)).toBeDisabled();

    await act(async () => failed.reject(new Error('Example save failed')));
    expect(drawer.getByLabelText('Notes')).toHaveValue('Draft notes');
    for (const field of fields) expect(drawer.getByLabelText(field)).toBeEnabled();

    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    expect(update).toHaveBeenLastCalledWith(
      item.sourceRef,
      expect.objectContaining({ [notesKey]: 'Draft notes' }),
      { silent: true },
    );
    expect(drawer.getByLabelText('Notes')).toBeDisabled();
    getReviewQueue.mockResolvedValueOnce(queue);
    await act(async () => successful.resolve({ title: item.title, [notesKey]: 'Saved notes' }));
    expect(drawer.getByLabelText('Notes')).toHaveValue('Saved notes');
    for (const field of fields) expect(drawer.getByLabelText(field)).toBeEnabled();
    expect(drawer.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('keeps stored-item filters and bulk actions out of the canonical queue header', async () => {
    const canonicalItem = {
      id: 'health:required-example', source: 'health', sourceLabel: 'Health anomalies',
      title: 'Required health action', summary: 'Review this action',
      operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
    };
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [canonicalItem] });

    render(<Review />);

    expect(await screen.findByText(canonicalItem.title)).toBeInTheDocument();
    expect(screen.queryByLabelText('Filter review items by status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Complete All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Stored review items' })).not.toBeInTheDocument();
  });

  it('keeps stored-item controls inside the named legacy fallback section', async () => {
    render(<Review />);

    const heading = await screen.findByRole('heading', { name: 'Stored review items' });
    const section = heading.closest('section');
    expect(section).toContainElement(screen.getByLabelText('Filter review items by status'));
    expect(section).toContainElement(screen.getByRole('button', { name: 'Complete all 1' }));
    expect(section).toContainElement(screen.getByRole('button', { name: 'Dismiss all 2 pending' }));
  });

  it('hides stored-item controls when the canonical queue is degraded or partial', async () => {
    const degradedQueue = {
      partial: true,
      sources: { health: { label: 'Health anomalies', error: 'source unavailable' } },
      items: [],
    };
    getReviewQueue.mockResolvedValueOnce(degradedQueue);

    render(<Review />);

    expect(await screen.findByText(/This bounded view may omit additional actions/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Filter review items by status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Complete All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Stored review items' })).not.toBeInTheDocument();
  });

  it('renders the canonical Actions workspace while stored review items are pending', async () => {
    let resolveLegacyItems;
    getReviewItems.mockReturnValueOnce(new Promise((resolve) => { resolveLegacyItems = resolve; }));
    getReviewQueue.mockResolvedValueOnce({
      partial: false,
      sources: {},
      items: [],
    });

    render(<Review />);
    const input = await screen.findByLabelText('Quick add action');
    expect(input).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('Loading stored review items');

    await act(async () => resolveLegacyItems([ITEM]));

    expect(await screen.findByLabelText('Quick add action')).toBe(input);
    expect(screen.getAllByText(ITEM.title)).toHaveLength(2);
  });

  it('shows and retries a canonical queue failure while stored review items are pending', async () => {
    getReviewItems.mockReturnValueOnce(new Promise(() => {}));
    getReviewQueue.mockRejectedValueOnce(new Error('synthetic queue failure'));

    render(<Review />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Actions unavailable');
    expect(screen.getByLabelText('Quick add action')).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(getReviewQueue).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Actions unavailable')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Quick add action')).toBeEnabled();
  });

  it('shows a local retry when stored review items fail to load', async () => {
    getReviewItems
      .mockRejectedValueOnce(new Error('synthetic legacy read failure'))
      .mockResolvedValueOnce([ITEM]);

    render(<Review />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('alert')).toHaveTextContent('Stored review items are unavailable');

    fireEvent.click(retry);

    expect(await screen.findAllByText(ITEM.title)).toHaveLength(2);
    expect(screen.queryByText('Stored review items are unavailable')).not.toBeInTheDocument();
  });

  it('uses Brain threads for quick-add instead of the legacy todo endpoint', async () => {
    render(<Review />);
    const input = await screen.findByLabelText('Quick add action');
    fireEvent.change(input, { target: { value: 'Track the example follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(createThread).toHaveBeenCalledWith(
      { title: 'Track the example follow-up' },
    ));
  });

  it('shows the failure and keeps the typed action when the create fails', async () => {
    const real = await vi.importActual('../services/apiBrainThreads');
    createThread.mockImplementationOnce(real.createThread);
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'Server refused the save' }) }));
    render(<Review />);
    const input = await screen.findByLabelText('Quick add action');
    fireEvent.change(input, { target: { value: 'Track the example follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Server refused the save'));
    expect(input).toHaveValue('Track the example follow-up');
    expect(routerState.navigate).not.toHaveBeenCalled();
    toastError.mockRestore();
    vi.unstubAllGlobals();
  });

  it('opens a newly added thread in a view where an open commitment is visible', async () => {
    routerState.searchParams = new URLSearchParams('view=waiting');
    render(<Review />);
    const input = await screen.findByLabelText('Quick add action');
    fireEvent.change(input, { target: { value: 'Track the example follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(routerState.navigate).toHaveBeenCalledWith(
      '/review/threads%3Athread-1?view=today',
    ));
  });
});

describe('Review thread drawer', () => {
  const firstThread = { id: 'first-thread', title: 'First thread', status: 'waiting', priority: 'high', nextAction: 'Review the example', notes: 'Keep these notes' };
  const secondThread = { id: 'second-thread', title: 'Second thread', status: 'open', priority: 'normal', nextAction: 'Check the result', notes: 'Second thread notes' };
  const queueItem = (thread) => ({ id: `threads:${thread.id}`, source: 'threads', sourceRef: thread.id, title: thread.title, operations: [] });
  const showThreads = (threads) => {
    const items = threads.map(queueItem);
    const queue = { items, sources: {}, partial: false };
    getReviewQueue.mockResolvedValueOnce(queue);
    routerState.actionId = items[0].id;
    return queue;
  };

  it('blocks editing and saving until a failed detail request is retried successfully', async () => {
    const firstRead = Promise.withResolvers();
    const retryRead = Promise.withResolvers();
    const dueAt = new Date(2026, 10, 26).toISOString();
    const full = { ...firstThread, dueAt };
    const queue = showThreads([firstThread]);
    getThread.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(retryRead.promise);
    getReviewQueue.mockResolvedValueOnce(queue);
    updateThread.mockResolvedValueOnce({ ...full, title: 'Updated thread' });
    render(<Review />);

    const drawer = within(await screen.findByRole('dialog', { name: firstThread.title }));
    const save = drawer.getByRole('button', { name: 'Save changes' });
    const expectEditingBlocked = () => {
      for (const name of ['Title', 'Local status', 'Priority', 'Next action', 'Due date', 'Notes']) {
        expect(drawer.getByLabelText(name)).toBeDisabled();
      }
      expect(save).toBeDisabled();
      fireEvent.click(save);
      expect(updateThread).not.toHaveBeenCalled();
    };

    expect(drawer.getByRole('status')).toHaveTextContent('Loading thread details');
    expectEditingBlocked();
    await act(async () => firstRead.reject(new Error('Read failed')));
    expect(drawer.queryByRole('status')).not.toBeInTheDocument();
    expect(drawer.getByRole('alert')).toHaveTextContent('Commitment details could not be loaded');
    expectEditingBlocked();

    fireEvent.click(drawer.getByRole('button', { name: 'Retry' }));
    expect(getThread).toHaveBeenCalledTimes(2);
    expect(getThread).toHaveBeenLastCalledWith(firstThread.id, { silent: true });
    expect(drawer.queryByRole('alert')).not.toBeInTheDocument();
    expect(drawer.getByRole('status')).toHaveTextContent('Loading thread details');
    expectEditingBlocked();

    await act(async () => retryRead.resolve(full));
    expect(drawer.queryByRole('status')).not.toBeInTheDocument();
    expect(drawer.getByLabelText('Notes')).toHaveValue(full.notes);
    expect(save).toBeEnabled();
    fireEvent.change(drawer.getByLabelText('Title'), { target: { value: 'Updated thread' } });
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    expect(updateThread).toHaveBeenCalledExactlyOnceWith(firstThread.id, {
      title: 'Updated thread',
      status: full.status,
      priority: full.priority,
      nextAction: full.nextAction,
      dueAt,
      notes: full.notes,
    }, { silent: true });
  });

  it('keeps a new drawer editable during an earlier save and ignores the earlier completion', async () => {
    const firstSave = Promise.withResolvers();
    const secondSave = Promise.withResolvers();
    const queue = showThreads([firstThread, secondThread]);
    getThread.mockResolvedValueOnce(firstThread).mockResolvedValueOnce(secondThread);
    getReviewQueue.mockResolvedValueOnce(queue);
    updateThread.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise);
    const { rerender } = render(<Review />);

    const first = within(await screen.findByRole('dialog', { name: firstThread.title }));
    await waitFor(() => expect(first.getByLabelText('Notes')).toHaveValue(firstThread.notes));
    fireEvent.click(first.getByRole('button', { name: 'Save changes' }));

    routerState.actionId = queueItem(secondThread).id;
    rerender(<Review />);
    const second = within(await screen.findByRole('dialog', { name: secondThread.title }));
    await waitFor(() => expect(second.getByLabelText('Notes')).toHaveValue(secondThread.notes));
    fireEvent.change(second.getByLabelText('Notes'), { target: { value: 'Second thread edit' } });
    fireEvent.click(second.getByRole('button', { name: 'Save changes' }));
    expect(updateThread.mock.calls.map(([id]) => id)).toEqual([firstThread.id, secondThread.id]);

    await act(async () => firstSave.resolve({ ...firstThread, notes: 'First saved notes' }));
    expect(second.getByLabelText('Notes')).toHaveValue('Second thread edit');
    expect(second.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(getReviewQueue).toHaveBeenCalledTimes(1);

    await act(async () => secondSave.resolve({ ...secondThread, notes: 'Second saved notes' }));
    expect(second.getByLabelText('Notes')).toHaveValue('Second saved notes');
    expect(second.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(getReviewQueue).toHaveBeenCalledTimes(2);
  });

  it('discards a thread detail response that arrives after switching records', async () => {
    const firstRead = Promise.withResolvers();
    showThreads([firstThread, secondThread]);
    getThread.mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce(secondThread);
    const { rerender } = render(<Review />);
    const first = within(await screen.findByRole('dialog', { name: firstThread.title }));
    expect(first.getByRole('status')).toHaveTextContent('Loading thread details');

    routerState.actionId = queueItem(secondThread).id;
    rerender(<Review />);
    const second = within(await screen.findByRole('dialog', { name: secondThread.title }));
    await waitFor(() => expect(second.getByLabelText('Notes')).toHaveValue(secondThread.notes));

    await act(async () => firstRead.resolve(firstThread));
    expect(second.getByLabelText('Notes')).toHaveValue(secondThread.notes);
    expect(second.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });
});

describe('Review status request ownership (#9447)', () => {
  const dismissedItem = { ...SHORT_ITEM, status: 'dismissed', title: 'Example dismissed action' };
  const page = (item) => ({ items: [item], total: 1, limit: 50, offset: 0 });

  it('keeps the latest selected status results when an older success arrives last', async () => {
    let resolveCompleted;
    getReviewItems
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(new Promise(resolve => { resolveCompleted = resolve; }))
      .mockResolvedValueOnce(page(dismissedItem));

    render(<Review />);
    await waitFor(() => expect(screen.queryByText('Loading stored review items…')).not.toBeInTheDocument());
    const selector = screen.getByRole('combobox', { name: 'Filter review items by status' });
    fireEvent.change(selector, { target: { value: 'completed' } });
    // The resource hook starts a read one microtask after the key changes.
    await act(async () => {});
    fireEvent.change(selector, { target: { value: 'dismissed' } });
    expect(await screen.findByText(dismissedItem.title)).toBeInTheDocument();

    await act(async () => resolveCompleted(page(COMPLETED_ITEM)));

    expect(selector).toHaveValue('dismissed');
    expect(screen.getByText(dismissedItem.title)).toBeInTheDocument();
    expect(screen.queryByText('No review items in this view')).not.toBeInTheDocument();
  });

  it.each(['success', 'failure'])('ignores an obsolete %s while the selected status is still loading', async (outcome) => {
    let resolveCompleted;
    let rejectCompleted;
    let resolveDismissed;
    getReviewItems
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(new Promise((resolve, reject) => { resolveCompleted = resolve; rejectCompleted = reject; }))
      .mockReturnValueOnce(new Promise(resolve => { resolveDismissed = resolve; }));

    render(<Review />);
    await waitFor(() => expect(screen.queryByText('Loading stored review items…')).not.toBeInTheDocument());
    const selector = screen.getByRole('combobox', { name: 'Filter review items by status' });
    fireEvent.change(selector, { target: { value: 'completed' } });
    // The resource hook starts a read one microtask after the key changes.
    await act(async () => {});
    fireEvent.change(selector, { target: { value: 'dismissed' } });

    await act(async () => {
      if (outcome === 'success') resolveCompleted(page(COMPLETED_ITEM));
      else rejectCompleted(new Error('synthetic obsolete failure'));
    });

    expect(screen.getByRole('status')).toHaveTextContent('Loading stored review items');
    expect(screen.queryByText(/Stored review items are unavailable/)).not.toBeInTheDocument();
    await act(async () => resolveDismissed(page(dismissedItem)));
    expect(screen.getByText(dismissedItem.title)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

it('pages stored history and refreshes only the active page on review events', async () => {
  render(<Review />);
  await screen.findByText('Action Queue');
  const older = { ...COMPLETED_ITEM, id: 'older', title: 'Older completed item' };
  const refreshed = { ...older, title: 'Updated older item' };
  getReviewItems
    .mockResolvedValueOnce({ items: [COMPLETED_ITEM], total: 51, limit: 50, offset: 0 })
    .mockResolvedValueOnce({ items: [older], total: 51, limit: 50, offset: 50 })
    .mockResolvedValueOnce({ items: [refreshed], total: 51, limit: 50, offset: 50 });

  fireEvent.change(screen.getByLabelText('Filter review items by status'), { target: { value: 'completed' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
  expect(await screen.findByText(older.title)).toBeInTheDocument();
  expect(screen.queryByText(COMPLETED_ITEM.title)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

  await act(async () => socketHandler('review:item:updated')?.(refreshed));
  expect(await screen.findByText(refreshed.title)).toBeInTheDocument();
  expect(getReviewItems.mock.calls.slice(1).map(([query]) => query)).toEqual([
    { status: 'completed', limit: 50, offset: 0 },
    { status: 'completed', limit: 50, offset: 50 },
    { status: 'completed', limit: 50, offset: 50 },
  ]);

  fireEvent.change(screen.getByLabelText('Filter review items by status'), { target: { value: 'dismissed' } });
  await waitFor(() => expect(getReviewItems.mock.lastCall[0]).toEqual({ status: 'dismissed', limit: 50, offset: 0 }));
});

describe('Review Hub bulk status updates (#6853)', () => {
  it('applies a review:items:bulk-updated event to every affected item in one update', async () => {
    render(<Review />);
    await waitFor(() => expect(actionQueueBody()).toBeTruthy());
    await waitFor(() => expect(document.getElementById(`review-item-body-action-queue-${SHORT_ITEM.id}`)).toBeTruthy());

    const handler = socketHandler('review:items:bulk-updated');
    expect(handler).toBeTypeOf('function');

    // The event invalidates the stored list; the server's answer is the new truth.
    getReviewItems.mockResolvedValueOnce([{ ...ITEM, status: 'dismissed' }, { ...SHORT_ITEM, status: 'dismissed' }]);
    await act(async () => {
      handler({ ids: [ITEM.id, SHORT_ITEM.id], status: 'dismissed', updatedAt: new Date().toISOString() });
    });

    // Both items are no longer pending, so — in the same render — both drop
    // out of the Action Queue, which is built from pendingItems.
    await waitFor(() => {
      expect(actionQueueBody()).toBeFalsy();
      expect(document.getElementById(`review-item-body-action-queue-${SHORT_ITEM.id}`)).toBeFalsy();
      expect(screen.queryByText(ITEM.title)).not.toBeInTheDocument();
      expect(screen.queryByText(SHORT_ITEM.title)).not.toBeInTheDocument();
    });
  });

  it('subscribes to and unsubscribes from review:items:bulk-updated', async () => {
    const { unmount } = render(<Review />);
    await waitFor(() => expect(actionQueueBody()).toBeTruthy());

    expect(socket.on.mock.calls.some(([name]) => name === 'review:items:bulk-updated')).toBe(true);

    unmount();
    expect(socket.off.mock.calls.some(([name]) => name === 'review:items:bulk-updated')).toBe(true);
  });
});

describe('Review Hub status-filtered socket items (#6925)', () => {
  it('removes individually updated items from the active status list', async () => {
    render(<Review />);
    await waitFor(() => expect(screen.getAllByText(ITEM.title).length).toBeGreaterThan(0));

    const handler = socketHandler('review:item:updated');
    expect(handler).toBeTypeOf('function');

    getReviewItems.mockResolvedValueOnce([]);
    await act(async () => {
      handler({ ...ITEM, status: 'completed' });
    });

    await waitFor(() => {
      expect(screen.queryByText(ITEM.title)).not.toBeInTheDocument();
      expect(screen.queryByText(COMPLETED_ITEM.title)).not.toBeInTheDocument();
    });
  });

  it('keeps socket-created pending items out of the completed view', async () => {
    render(<Review />);
    const filterSelect = await screen.findByLabelText('Filter review items by status');
    fireEvent.change(filterSelect, { target: { value: 'completed' } });

    await waitFor(() => expect(screen.getByText(COMPLETED_ITEM.title)).toBeInTheDocument());

    const handler = socketHandler('review:item:created');
    expect(handler).toBeTypeOf('function');

    act(() => {
      handler(CREATED_PENDING_ITEM);
    });

    await waitFor(() => {
      expect(screen.getByText(COMPLETED_ITEM.title)).toBeInTheDocument();
      expect(document.getElementById(`review-item-title-section-alert-${CREATED_PENDING_ITEM.id}`)).not.toBeInTheDocument();
    });
  });
});

describe('Review Hub triage summary (#6926)', () => {
  it('keeps global pending counts when the list filter changes', async () => {
    render(<Review />);
    await waitFor(() => expect(summaryValue('Pending')).toBe('8'));

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter review items by status' }), {
      target: { value: 'completed' }
    });
    await waitFor(() => expect(getReviewItems).toHaveBeenLastCalledWith({ status: 'completed', limit: 50, offset: 0 }, { silent: true, signal: expect.any(AbortSignal) }));

    expect(summaryValue('Pending')).toBe('8');
    expect(summaryValue('Alerts')).toBe('3');
    expect(summaryValue('CoS')).toBe('4');
    expect(summaryValue('Todos')).toBe('1');
  });

  it('refreshes global pending counts when a review item changes', async () => {
    const updatedCounts = { total: 7, alert: 2, todo: 1, briefing: 0, cos: 4 };
    getReviewCounts
      .mockReset()
      .mockResolvedValueOnce(SUMMARY_COUNTS)
      .mockResolvedValueOnce(updatedCounts);

    render(<Review />);
    await waitFor(() => expect(summaryValue('Pending')).toBe('8'));

    const handler = socketHandler('review:item:updated');
    expect(handler).toBeTypeOf('function');

    await act(async () => {
      handler({ ...ITEM, status: 'completed' });
      await Promise.resolve();
    });

    await waitFor(() => expect(summaryValue('Pending')).toBe('7'));
    expect(summaryValue('Alerts')).toBe('2');
    expect(getReviewCounts).toHaveBeenCalledTimes(2);
  });

  it('discards an obsolete count read when an event invalidates it mid-flight', async () => {
    let resolveInitial;
    let resolveRefresh;
    getReviewCounts
      .mockReset()
      .mockImplementationOnce(() => new Promise(resolve => { resolveInitial = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));

    render(<Review />);
    await waitFor(() => expect(resolveInitial).toBeTypeOf('function'));

    const handler = socketHandler('review:item:updated');
    expect(handler).toBeTypeOf('function');
    act(() => handler({ ...ITEM, status: 'completed' }));
    // Reads are single-flight: the follow-up read starts once the obsolete one settles.
    await act(async () => {
      resolveInitial(SUMMARY_COUNTS);
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveRefresh).toBeTypeOf('function'));
    expect(screen.queryByText('8')).not.toBeInTheDocument();

    await act(async () => {
      resolveRefresh({ total: 7, alert: 2, todo: 1, briefing: 0, cos: 4 });
      await Promise.resolve();
    });
    expect(summaryValue('Pending')).toBe('7');
    expect(summaryValue('Alerts')).toBe('2');
  });
});

describe('Review Hub all-clear Today tab (#13005)', () => {
  const historyDisclosure = () => screen.getByText(/Daily briefing ·/).closest('details');

  it('counts loaded pending rows in the triage summary when global counts are unavailable', async () => {
    getReviewCounts.mockRejectedValue(new Error('synthetic counts failure'));
    render(<Review />);

    expect(await screen.findByText(/2 stored items still pending/)).toBeInTheDocument();
  });

  it('states the all-clear and shows the pending stored items ahead of a stale briefing', async () => {
    getReviewItems.mockResolvedValueOnce([SHORT_ITEM]);
    getReviewCounts.mockResolvedValue({ total: 1, todo: 1 });
    getReviewBriefing.mockResolvedValueOnce({ source: 'test', generatedAt: '2026-04-05T12:00:00Z', content: 'Old briefing body' });
    render(<Review />);

    expect(await screen.findByText('Nothing needs you today')).toBeInTheDocument();
    expect(await screen.findByText(/1 stored item still pending/)).toBeInTheDocument();
    const item = (await screen.findAllByText(SHORT_ITEM.title))[0];
    const details = historyDisclosure();
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('Apr 5, 2026');
    // The pending item renders before the collapsed briefing in document order.
    expect(item.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dismiss all 1 pending' })).toBeInTheDocument();
  });

  it('opens the briefing automatically when it was generated within the last day', async () => {
    getReviewBriefing.mockResolvedValueOnce({ source: 'test', generatedAt: new Date().toISOString(), content: 'Fresh briefing body' });
    render(<Review />);

    await screen.findByText('Fresh briefing body');
    await waitFor(() => expect(historyDisclosure()).toHaveAttribute('open'));
  });

  it('opens a briefing dated today and shows its day without an invented time', async () => {
    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    getReviewBriefing.mockResolvedValueOnce({ source: 'cos', generatedAt: today, content: 'Dated briefing body' });
    render(<Review />);

    await screen.findByText('Dated briefing body');
    await waitFor(() => expect(historyDisclosure()).toHaveAttribute('open'));
    expect(historyDisclosure()).not.toHaveTextContent('12:00');
  });

  it('keeps the all-clear line off a non-empty canonical queue', async () => {
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
      id: 'health:example', source: 'health', sourceLabel: 'Health anomalies', title: 'Required health action',
      summary: 'x', required: true, operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
    }] });
    render(<Review />);

    expect(await screen.findByText('1 required')).toBeInTheDocument();
    expect(screen.queryByText('Nothing needs you today')).not.toBeInTheDocument();
  });
});

describe('Review Hub Daily Briefing fullscreen dialog (#9121)', () => {
  it('acts as a focus-trapped, Escape-dismissable dialog and returns focus to the toggle', async () => {
    getReviewBriefing.mockResolvedValueOnce({ source: 'test', generatedAt: '2026-09-29T00:00:00Z', content: 'Briefing body' });
    render(<Review />);

    const toggle = await screen.findByRole('button', { name: 'Fullscreen' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    toggle.focus();
    fireEvent.click(toggle);

    const dialog = await screen.findByRole('dialog', { name: 'Daily Briefing' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // Tab from the last (only) focusable wraps inside instead of escaping to the page behind.
    const exit = screen.getByRole('button', { name: 'Exit fullscreen' });
    exit.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Fullscreen' })).toHaveFocus();
  });
});

describe('Actions view tabs wiring', () => {
  it.each(['today', 'waiting'])('points the selected %s tab at a tabpanel it labels', async (view) => {
    routerState.searchParams = new URLSearchParams(`view=${view}`);
    render(<Review />);
    const tab = await screen.findByRole('tab', { selected: true });
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    expect(panel).toBeTruthy();
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
    expect(tab.id).toBe(`tab-${view}`);
  });
});

describe('Legacy review-item fetch gating (#16924)', () => {
  it('does not fetch legacy review items on mount or review:item:* events when canonical actions exist', async () => {
    getReviewQueue.mockResolvedValue({
      partial: false,
      sources: {},
      items: [{
        id: 'threads:thread-1',
        source: 'threads',
        sourceRef: 'thread-1',
        sourceLabel: 'Commitment',
        title: 'Canonical action',
        summary: 'Active item',
        required: true,
        operations: [{ id: 'complete', label: 'Complete', available: true }],
      }],
    });

    try {
      render(<Review />);
      expect(await screen.findByText('Canonical action')).toBeInTheDocument();
      expect(getReviewItems).not.toHaveBeenCalled();

      await act(async () => socketHandler('review:item:created')?.({ ...CREATED_PENDING_ITEM }));
      expect(getReviewItems).not.toHaveBeenCalled();
    } finally {
      getReviewQueue.mockResolvedValue({ items: [], sources: {}, partial: false });
    }
  });

  it('fetches legacy review items only after the canonical queue resolves empty', async () => {
    let resolveQueue;
    getReviewQueue.mockReturnValueOnce(new Promise((resolve) => { resolveQueue = resolve; }));

    render(<Review />);
    expect(getReviewItems).not.toHaveBeenCalled();

    await act(async () => resolveQueue({ partial: false, sources: {}, items: [] }));
    await waitFor(() => expect(getReviewItems).toHaveBeenCalledTimes(1));
  });
});
