import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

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
}));
vi.mock('../services/apiBrainThreads.js', () => ({
  createThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'New action' })),
  getThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'New action', status: 'open' })),
  updateThread: vi.fn(() => Promise.resolve({ id: 'thread-1', title: 'Updated action', status: 'open' })),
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
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../services/apiReview.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getReviewQueue: vi.fn(() => Promise.resolve({ items: [], sources: {}, partial: false })),
  updateReviewItem: vi.fn(() => Promise.resolve({})),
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
  getReviewQueue,
  resolveReviewQueueItem,
  promoteAskReviewQueueItem,
  triageReviewQueueItem,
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
import { addCosTask } from '../services/apiAgents.js';
import { createThread, getThread, updateThread } from '../services/apiBrainThreads.js';
import socket from '../services/socket';
import toast, { Toaster } from '../components/ui/Toast';
import { __resetActionQueue } from '../hooks/useActionQueue';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

beforeEach(() => {
  __resetActionQueue();
  vi.clearAllMocks();
  routerState.actionId = undefined;
  routerState.searchParams = new URLSearchParams();
});

// Fire each listener registered for the event, as the socket does.
const socketHandler = event => {
  const handlers = socket.on.mock.calls.filter(([name]) => name === event).map(([, fn]) => fn);
  return handlers.length ? payload => handlers.forEach(fn => fn(payload)) : undefined;
};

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

const blenderAlert = (overrides = {}) => ({
  id: 'updates:software:blender', source: 'updates', sourceLabel: 'Software updates',
  title: 'Blender update available', summary: 'Installed 5.2.5; target 5.2.6.', required: true,
  drillTo: '/settings/software', drillLabel: 'Open Software', blenderUpdateVersion: '5.2.6', ...overrides,
});

it('starts the exact Blender offer inside the drawer and matches the job result', async () => {
  routerState.actionId = blenderAlert().id;
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [blenderAlert()] });
  const response = Promise.withResolvers();
  const write = vi.fn(() => response.promise);
  vi.stubGlobal('fetch', write);
  render(<Review />);
  const drawer = await screen.findByRole('dialog');
  const update = within(drawer).getByRole('button', { name: 'Update Blender to 5.2.6' });
  fireEvent.click(update);
  expect(update).toBeDisabled();
  expect(write).toHaveBeenCalledWith('/api/update/software/blender', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ expectedVersion: '5.2.6' }),
  }));
  await act(async () => {
    const notify = socketHandler('software:blender');
    const event = { kind: 'blender-install', event: 'complete', version: '5.2.6' };
    notify({ ...event, jobId: 'other-job', message: 'Unrelated result' });
    notify({ ...event, jobId: 'my-job', message: 'Blender 5.2.6 passed the execution check.' });
    response.resolve(Response.json({ started: true, jobId: 'my-job', version: '5.2.6' }, { status: 202 }));
  });
  expect(within(drawer).getByText('Blender 5.2.6 passed the execution check.')).toBeInTheDocument();
  expect(within(drawer).queryByText('Unrelated result')).not.toBeInTheDocument();
  expect(resolveReviewQueueItem).not.toHaveBeenCalled();
  expect(routerState.navigate).not.toHaveBeenCalled();
});

it('keeps the Software link and refuses an inline update on unverified evidence', async () => {
  routerState.actionId = blenderAlert().id;
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [blenderAlert({ unverified: true })] });
  render(<Review />);
  const drawer = await screen.findByRole('dialog');
  expect(within(drawer).queryByRole('button', { name: /Update Blender/ })).not.toBeInTheDocument();
  fireEvent.click(within(drawer).getByRole('button', { name: 'Open Software' }));
  expect(routerState.navigate).toHaveBeenCalledWith('/settings/software');
});

it('rebuilds SuperCollider from its alert and follows the job', async () => {
  routerState.actionId = undefined;
  getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [{
    id: 'updates:software:supercollider', source: 'updates', sourceLabel: 'Software updates', superColliderRebuild: true,
    title: 'SuperCollider runtime needs a rebuild', summary: 'The image is out of date.', operations: [],
    drillTo: '/music/generate/render?engine=code&lang=supercollider', drillLabel: 'Open SuperCollider',
  }] });
  const write = vi.fn(async () => Response.json({ started: true, jobId: 'my-job' }, { status: 202 }));
  vi.stubGlobal('fetch', write);
  render(<Review />);
  const rebuild = await screen.findByRole('button', { name: 'Rebuild SuperCollider' });
  await act(async () => { fireEvent.click(rebuild); });
  expect(write).toHaveBeenCalledWith('/api/update/software/supercollider', expect.objectContaining({ method: 'POST' }));
  expect(rebuild).toBeDisabled();
  const notify = (frame) => act(async () => socketHandler('software:supercollider')({ kind: 'supercollider-rebuild', jobId: 'my-job', ...frame }));
  await notify({ event: 'progress', message: '#7 [build 3/5] RUN cmake' });
  expect(screen.getByText('#7 [build 3/5] RUN cmake')).toBeInTheDocument();
  await notify({ event: 'error', message: 'Docker stopped.' });
  expect(screen.getByRole('alert')).toHaveTextContent('Docker stopped.');
  expect(rebuild).toBeEnabled();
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
  fireEvent.click(screen.getByRole('button', { name: 'Open harness: Example CLI update available' }));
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
  expect(screen.getByRole('button', { name: 'Open source' })).toBe(within(drawer).getByRole('button', { name: 'Open source' }));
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
    expect(within(card).getByRole('link', { name: 'Open: Example GitHub review' })).toHaveAttribute('href', GITHUB_NOTIFICATION.htmlUrl);
    fireEvent.click(within(card).getByRole('button', { name: /More actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Mute' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Unsubscribe' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Add automation rule/ })).toHaveAttribute('href', expect.stringContaining('/devtools/github/automations?'));
    fireEvent.click(within(card).getByRole('button', { name: 'Done: Example GitHub review' }));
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
    expect(screen.getByRole('button', { name: 'Resolve with agent: Example GitHub review' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Done: Example GitHub review' }));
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
    expect(await screen.findByRole('button', { name: 'Do:Review: Example GitHub review' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve with agent: Example GitHub review' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Example GitHub review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge #42' }));
    await waitFor(() => expect(actOnGitHubNotificationPullRequest).toHaveBeenCalledWith('example-account', '42',
      { action: 'merge', method: 'merge', deleteBranch: false }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Mark done: Example GitHub review' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge: Example GitHub review' })).not.toBeInTheDocument();
  });

  it('offers the full deployment review from a notification deep link', async () => {
    routerState.actionId = 'github:example-account/42';
    const notification = { ...GITHUB_NOTIFICATION, deployment: { name: 'Example deployment', runId: 12 } };
    getReviewQueue.mockResolvedValueOnce(githubQueue(notification));
    getGitHubDeploymentReview.mockResolvedValue({ environments: [{ environmentId: 7, name: 'Staging', canApprove: true, reviewers: [] }] });
    reviewGitHubDeployment.mockResolvedValue({ ...notification, state: 'done', unread: false });
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment: Example GitHub review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and deploy' }));
    await waitFor(() => expect(reviewGitHubDeployment).toHaveBeenCalledWith('example-account', '42', { state: 'approved', environmentIds: [7] }, { silent: true }));
    expect(routerState.navigate).toHaveBeenCalledWith('/review?view=today', { replace: true });
  });
});

// Wait for the toggle that controls one specific element. `findAllByRole`
// alone is not enough: a forceToggle card renders its toggle on the first
// paint, so the query resolves before the overflow-measuring passive effects
// that reveal the other cards' toggles have flushed.
describe('Review queue-card actions', () => {
  it.each([false, true])('marks a music video notification done, including from its details (%s)', async (openDetails) => {
    const item = {
      id: 'music-video:example:run', source: 'music-video', sourceLabel: 'Music Video',
      title: 'Music video needs you', summary: 'Waiting for review', required: true,
      occurrence: null, revision: '2026-09-20T10:00:00.000Z', operations: [],
      triageOperations: [{ id: 'mark-done', label: 'Mark done', available: true }],
    };
    if (openDetails) routerState.actionId = item.id;
    getReviewQueue.mockResolvedValueOnce({ partial: false, items: [item], sources: {} });
    render(<Review />);
    const controls = openDetails ? within(await screen.findByRole('dialog', { name: item.title })) : screen;
    fireEvent.click(await controls.findByRole('button', { name: 'Mark done: Music video needs you' }));
    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledWith(item.id, {
      operation: 'mark-done', observed: { occurrence: null, revision: item.revision },
    }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(item.title)).not.toBeInTheDocument());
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
    fireEvent.click(await screen.findByRole('button', { name: 'Mark resolved: Low success rate: example' }));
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
    const approve = await screen.findByRole('button', { name: 'Approve: Memory approval' });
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
    expect(screen.getByRole('button', { name: 'Dismiss Optional answer ready' })).toBeInTheDocument();

    fireEvent.change(snooze, { target: { value: String(60 * 60 * 1000) } });

    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledWith(
      TRIAGE_RECOMMENDATION.id,
      { operation: 'snooze', snoozedUntil: expect.any(String) },
    ));
  });

  it('shows a snoozed item again on the same view once the server returns it', async () => {
    getReviewQueue.mockResolvedValueOnce({ items: [TRIAGE_RECOMMENDATION], sources: {}, partial: false });
    render(<Review />);
    const snooze = await screen.findByRole('combobox', { name: 'Snooze Optional answer ready' });
    fireEvent.change(snooze, { target: { value: String(60 * 60 * 1000) } });
    await waitFor(() => expect(screen.queryByText(TRIAGE_RECOMMENDATION.title)).not.toBeInTheDocument());

    getReviewQueue.mockResolvedValueOnce({ items: [TRIAGE_RECOMMENDATION], sources: {}, partial: false });
    await act(async () => socketHandler('review:queue:changed')?.());
    expect(await screen.findByText(TRIAGE_RECOMMENDATION.title)).toBeInTheDocument();
  });

  it('persists dismissal only for an optional recommendation', async () => {
    getReviewQueue.mockResolvedValueOnce({ items: [TRIAGE_RECOMMENDATION], sources: {}, partial: false });

    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Optional answer ready' }));

    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledWith(
      TRIAGE_RECOMMENDATION.id,
      { operation: 'dismiss' },
    ));
  });
});

it('offers a return from a stale action link after the queue loads', async () => {
  routerState.actionId = 'ask:missing';
  routerState.searchParams = new URLSearchParams('view=all');
  const read = Promise.withResolvers();
  getReviewQueue.mockReturnValueOnce(read.promise);
  render(<Review />);
  expect(screen.queryByRole('button', { name: 'Back to Actions' })).not.toBeInTheDocument();
  await act(async () => read.resolve({ items: [], sources: {}, partial: false }));

  expect(screen.getByText('Action unavailable in this view')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Back to Actions' }));
  expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=all', { replace: true });
});

it('reconciles an Ask promotion from its deep-linked drawer', async () => {
  const item = { ...TRIAGE_RECOMMENDATION, promoteTargets: ['brain'] };
  routerState.actionId = item.id;
  const promotion = Promise.withResolvers();
  promoteAskReviewQueueItem.mockReturnValueOnce(promotion.promise);
  getReviewQueue.mockResolvedValueOnce({ items: [item], sources: {}, partial: false });
  render(<Review />);
  const drawer = within(await screen.findByRole('dialog', { name: item.title }));
  const promote = drawer.getByRole('button', { name: 'Brain: Optional answer ready' });
  act(() => {
    fireEvent.click(promote);
    fireEvent.click(promote);
  });
  expect(promote).toBeDisabled();
  expect(promoteAskReviewQueueItem).toHaveBeenCalledExactlyOnceWith(item.id, 'brain', {});
  await act(async () => promotion.resolve({}));
  expect(screen.queryByRole('dialog', { name: item.title })).not.toBeInTheDocument();
  expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=today', { replace: true });
});

it('keeps unsaved commitment edits when Esc is pressed', async () => {
  const item = { id: 'todo:example', source: 'todo', sourceRef: 'example', title: 'Example commitment' };
  routerState.actionId = item.id;
  getReviewQueue.mockResolvedValueOnce({ items: [item], sources: {}, partial: false });
  render(<Review />);
  const { getByLabelText } = within(await screen.findByRole('dialog', { name: item.title }));
  const notes = getByLabelText('Notes');

  fireEvent.change(notes, { target: { value: 'Unsaved draft' } });
  fireEvent.keyDown(notes, { key: 'Escape' });
  expect(notes).toHaveValue('Unsaved draft');
  expect(routerState.navigate).not.toHaveBeenCalled();

  fireEvent.change(notes, { target: { value: '' } });
  fireEvent.keyDown(notes, { key: 'Escape' });
  expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=today', { replace: true });
});

describe('unsaved commitment edits guard the drawer exits', () => {
  const item = { id: 'todo:example', source: 'todo', sourceRef: 'example', title: 'Example commitment', drillTo: '/brain/todos' };

  async function openDirtyDrawer() {
    routerState.actionId = item.id;
    getReviewQueue.mockResolvedValueOnce({ items: [item], sources: {}, partial: false });
    render(<Review />);
    const dialog = await screen.findByRole('dialog', { name: item.title });
    const drawer = within(dialog);
    const notes = drawer.getByLabelText('Notes');
    fireEvent.change(notes, { target: { value: 'Unsaved draft' } });
    return { drawer, notes, backdrop: dialog.previousElementSibling };
  }

  it('ignores the backdrop and Close while a save is in flight or edits are unsaved', async () => {
    const write = Promise.withResolvers();
    updateReviewItem.mockReturnValueOnce(write.promise);
    const { drawer, notes, backdrop } = await openDirtyDrawer();

    fireEvent.click(backdrop);
    expect(notes).toHaveValue('Unsaved draft');

    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    fireEvent.click(backdrop);
    fireEvent.click(drawer.getByRole('button', { name: 'Close action' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Open source' }));
    expect(drawer.queryByText('Discard unsaved commitment edits?')).not.toBeInTheDocument();
    expect(routerState.navigate).not.toHaveBeenCalled();
    await act(async () => write.resolve({ title: item.title, description: 'Unsaved draft' }));
  });

  it('keeps edits on Keep editing and closes on Discard', async () => {
    const { drawer, notes } = await openDirtyDrawer();

    fireEvent.click(drawer.getByRole('button', { name: 'Close action' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Keep editing' }));
    expect(notes).toHaveValue('Unsaved draft');
    expect(routerState.navigate).not.toHaveBeenCalled();

    fireEvent.click(drawer.getByRole('button', { name: 'Close action' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Discard' }));
    expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=today', { replace: true });
  });

  it('opens the source only after Discard', async () => {
    const { drawer } = await openDirtyDrawer();

    fireEvent.click(drawer.getByRole('button', { name: 'Open source' }));
    expect(routerState.navigate).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'Discard' }));
    expect(routerState.navigate).toHaveBeenLastCalledWith(item.drillTo);
  });
});

describe.each([
  ['resolve', resolveReviewQueueItem, 'Mark resolved', 'complete'],
  ['triage', triageReviewQueueItem, 'Dismiss Optional answer ready', 'dismiss'],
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
    const trigger = drawer.getByRole('button', { name: button });
    act(() => {
      fireEvent.click(trigger);
      fireEvent.click(trigger);
    });
    expect(trigger).toBeDisabled();
    expect(mutate).toHaveBeenCalledExactlyOnceWith(action.id, { operation });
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
    await waitFor(() => expect(screen.queryByText(action.title)).not.toBeInTheDocument());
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

describe('Review queue keyboard focus (#24035)', () => {
  const rows = ['first', 'second', 'third'].map(name => ({
    ...TRIAGE_RECOMMENDATION, id: `ask:${name}`, title: `${name} recommendation`,
  }));
  const wrapperOf = title => screen.getByRole('button', { name: `Open action ${title}` }).closest('[tabindex="-1"]');
  const dismiss = title => {
    const button = within(wrapperOf(title)).getByRole('button', { name: `Dismiss ${title}` });
    button.focus();
    fireEvent.click(button);
  };

  it('moves focus to the next, previous, then list container as focused rows leave', async () => {
    // Each re-read already lacks the dismissed rows, so only the exit keeps them mounted.
    getReviewQueue
      .mockResolvedValueOnce({ items: rows, sources: {}, partial: false })
      .mockResolvedValueOnce({ items: [rows[0], rows[2]], sources: {}, partial: false })
      .mockResolvedValueOnce({ items: [rows[0]], sources: {}, partial: false })
      .mockResolvedValueOnce({ items: [], sources: {}, partial: false });
    render(<Review />);
    await screen.findByRole('button', { name: `Open action ${rows[0].title}` });
    const list = screen.getByRole('group', { name: 'Action list' });

    for (const [leaving, destination] of [
      [rows[1], () => wrapperOf(rows[2].title)],
      [rows[2], () => wrapperOf(rows[0].title)],
      [rows[0], () => list],
    ]) {
      dismiss(leaving.title);
      await waitFor(() => expect(screen.queryByText(leaving.title)).not.toBeInTheDocument());
      expect(document.activeElement).toBe(destination());
    }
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
      meta: { description: 'Original notes' },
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

  it('opens a todo that has no description with empty Notes and saves only the changed title', async () => {
    const item = {
      id: 'todo:bare', source: 'todo', sourceRef: 'bare', title: 'Bare commitment',
      summary: 'Bare commitment', meta: { description: '' }, operations: [],
    };
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [item] });
    routerState.actionId = item.id;
    updateReviewItem.mockResolvedValueOnce({ title: 'Renamed commitment' });

    render(<Review />);
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByLabelText('Notes')).toHaveValue('');
    fireEvent.change(drawer.getByLabelText('Title'), { target: { value: 'Renamed commitment' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateReviewItem).toHaveBeenLastCalledWith(
      'bare', { title: 'Renamed commitment' }, { silent: true },
    ));
  });

  it('saves only the changed todo notes', async () => {
    const item = { id: 'todo:example', source: 'todo', sourceRef: 'example', title: 'Example commitment', meta: { description: 'Original notes' } };
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [item] });
    routerState.actionId = item.id;
    render(<Review />);
    const drawer = within(await screen.findByRole('dialog'));

    fireEvent.change(drawer.getByLabelText('Notes'), { target: { value: 'New notes ' } });
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    expect(updateReviewItem).toHaveBeenCalledExactlyOnceWith('example', { description: 'New notes' }, { silent: true });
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

  it('shows and retries a canonical queue failure', async () => {
    getReviewQueue.mockRejectedValueOnce(new Error('synthetic queue failure'));

    render(<Review />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Actions unavailable');
    expect(screen.getByLabelText('Quick add action')).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(getReviewQueue).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Actions unavailable')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Quick add action')).toBeEnabled();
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
    expect(updateThread).toHaveBeenCalledExactlyOnceWith(firstThread.id, { title: 'Updated thread' }, { silent: true });
  });

  // Local-time constructors keep the 18:00 assertions true in every time zone.
  const dueEvening = new Date(2027, 0, 5, 18, 0).toISOString();

  it.each([
    ['only the changed priority', dueEvening, [['Priority', 'low']], { priority: 'low' }],
    ['only the changed notes, trimmed fields untouched', dueEvening, [['Notes', 'New notes']], { notes: 'New notes' }],
    ['a moved day at its stored local time', dueEvening, [['Due date', '2027-01-09']], { dueAt: new Date(2027, 0, 9, 18, 0).toISOString() }],
    ['an explicit null for a cleared date', dueEvening, [['Due date', '']], { dueAt: null }],
    ['local midnight for a first date', undefined, [['Due date', '2027-01-09']], { dueAt: new Date(2027, 0, 9).toISOString() }],
    ['nothing for a whitespace-only text edit', dueEvening, [['Title', 'First thread '], ['Next action', ' Review the example'], ['Priority', 'low']], { priority: 'low' }],
  ])('saves %s', async (_case, dueAt, edits, patch) => {
    const full = { ...firstThread, dueAt };
    showThreads([firstThread]);
    getThread.mockResolvedValueOnce(full);
    render(<Review />);
    const drawer = within(await screen.findByRole('dialog', { name: firstThread.title }));
    await waitFor(() => expect(drawer.getByLabelText('Notes')).toBeEnabled());

    for (const [label, value] of edits) fireEvent.change(drawer.getByLabelText(label), { target: { value } });
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    expect(updateThread).toHaveBeenCalledExactlyOnceWith(firstThread.id, patch, { silent: true });
  });

  it('sends no request and drops the draft when no field has a real change', async () => {
    showThreads([firstThread]);
    getThread.mockResolvedValueOnce(firstThread);
    render(<Review />);
    const drawer = within(await screen.findByRole('dialog', { name: firstThread.title }));
    await waitFor(() => expect(drawer.getByLabelText('Notes')).toBeEnabled());

    fireEvent.change(drawer.getByLabelText('Title'), { target: { value: 'First thread ' } });
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    expect(updateThread).not.toHaveBeenCalled();
    expect(drawer.getByLabelText('Title')).toHaveValue(firstThread.title);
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
    fireEvent.change(first.getByLabelText('Notes'), { target: { value: 'First thread edit' } });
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

describe('Saving a commitment from the Actions drawer (#28226)', () => {
  const thread = { id: 'saved-thread', title: 'Saved thread', status: 'open', priority: 'normal', nextAction: 'Check it', notes: 'Notes' };
  const threadItem = { id: `threads:${thread.id}`, source: 'threads', sourceRef: thread.id, sourceLabel: 'Brain threads', title: thread.title, operations: [] };
  const otherTodo = { id: 'todo:other', source: 'todo', sourceRef: 'other', sourceLabel: 'Todos', title: 'Other todo', operations: [] };
  const queue = (items, sources = {}) => ({ items, sources, partial: false });

  // Opens the thread, applies the edits and saves. `refresh` makes the queue read that the save triggers.
  async function saveThread(edits, response, refresh = () => Promise.resolve(queue([otherTodo]))) {
    routerState.actionId = threadItem.id;
    getReviewQueue.mockResolvedValueOnce(queue([threadItem, otherTodo]));
    getThread.mockResolvedValueOnce({ ...thread });
    updateThread.mockResolvedValueOnce({ ...thread, ...response });
    getReviewQueue.mockImplementationOnce(refresh);
    const page = render(<Review />);
    const drawer = within(await screen.findByRole('dialog', { name: thread.title }));
    await waitFor(() => expect(drawer.getByLabelText('Notes')).toBeEnabled());
    for (const [label, value] of edits) fireEvent.change(drawer.getByLabelText(label), { target: { value } });
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));
    return { ...page, drawer };
  }

  it.each([
    ['Done', [['Local status', 'done']], { status: 'done' }],
    ['Waiting', [['Local status', 'waiting']], { status: 'waiting' }],
    ['Someday', [['Local status', 'someday']], { status: 'someday' }],
    ['a later due date', [['Due date', '2027-01-09']], { dueAt: new Date(2027, 0, 9).toISOString() }],
  ])('returns to the list after saving as %s from Today', async (_case, edits, response) => {
    const success = vi.spyOn(toast, 'success');
    const { rerender } = await saveThread(edits, response);

    await waitFor(() => expect(routerState.navigate).toHaveBeenCalledExactlyOnceWith('/review?view=today', { replace: true }));
    expect(success).toHaveBeenCalledWith('Commitment saved');
    routerState.actionId = undefined;
    rerender(<Review />);
    expect(screen.queryByText('Action unavailable in this view')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: thread.title })).not.toBeInTheDocument();
  });

  it('keeps the drawer open and confirms a save that leaves the commitment in the view', async () => {
    const success = vi.spyOn(toast, 'success');
    const { drawer } = await saveThread([['Notes', 'Fresh notes']], { notes: 'Fresh notes' }, () => Promise.resolve(queue([threadItem, otherTodo])));

    await waitFor(() => expect(success).toHaveBeenCalledWith('Commitment saved'));
    expect(drawer.getByLabelText('Notes')).toHaveValue('Fresh notes');
    expect(routerState.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['the refresh failed', () => Promise.reject(new Error('Read failed'))],
    ['the threads source could not be read', () => Promise.resolve(queue([otherTodo], {
      threads: { label: 'Brain threads', error: 'Threads unavailable', available: false, availability: 'unavailable', total: null, shown: 0 },
    }))],
  ])('stays on the drawer when %s', async (_case, refresh) => {
    await saveThread([['Local status', 'done']], { status: 'done' }, refresh);

    await waitFor(() => expect(getReviewQueue).toHaveBeenCalledTimes(2));
    expect(routerState.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['another action', (page) => { routerState.actionId = otherTodo.id; page.rerender(<Review />); }],
    ['another view', (page) => { routerState.searchParams = new URLSearchParams('view=all'); page.rerender(<Review />); }],
  ])('leaves the page alone when the user moved to %s before the refresh finished', async (_case, move) => {
    const refresh = Promise.withResolvers();
    const page = await saveThread([['Local status', 'done']], { status: 'done' }, () => refresh.promise);
    move(page);

    await act(async () => refresh.resolve(queue([otherTodo])));
    expect(routerState.navigate).not.toHaveBeenCalled();
  });
});

describe('Review Hub all-clear Today tab (#13005)', () => {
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

describe('Actions view tabs wiring', () => {
  it.each(['today', 'waiting'])('points the selected %s tab at a tabpanel it labels', async (view) => {
    routerState.searchParams = new URLSearchParams(`view=${view}`);
    render(<Review />);
    const tab = await screen.findByRole('tab', { selected: true });
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    expect(panel).toBeTruthy();
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
    expect(tab.id).toBe(`actions-view-tab-${view}`);
  });
});

describe('Stored items in Actions', () => {
  const storedAction = {
    id: 'review:stored-example',
    source: 'review',
    sourceRef: 'stored-example',
    title: 'Older review item',
    required: false,
    operations: [
      { id: 'complete', label: 'Mark resolved', available: true },
      { id: 'dismiss', label: 'Dismiss', available: true },
    ],
  };

  it('shows the empty state with the pending count', async () => {
    render(<Review />);

    expect(await screen.findByText('Nothing needs you today')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Stored review items' })).not.toBeInTheDocument();
    expect(screen.getByText('0 pending')).toBeInTheDocument();
    expect(screen.getByLabelText('Quick add action')).toBeEnabled();
  });

  it.each([['Mark resolved', 'complete', 'Mark resolved: Older review item'], ['Dismiss', 'dismiss', 'Dismiss: Older review item']])('shows a stored item once and can %s it', async (_label, operation, name) => {
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [storedAction] });
    render(<Review />);

    expect(await screen.findByText(storedAction.title)).toBeInTheDocument();
    expect(screen.getAllByText(storedAction.title)).toHaveLength(1);
    expect(screen.getByText('1 pending')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name }));

    expect(resolveReviewQueueItem).toHaveBeenCalledWith(storedAction.id, { operation });
    expect(triageReviewQueueItem).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(storedAction.title)).not.toBeInTheDocument());
  });

  it('keeps the stored item’s own link available with queued actions', async () => {
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [
      { ...storedAction, drillTo: 'https://example.com/report' },
    ] });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<Review />);

    fireEvent.click(await screen.findByRole('button', { name: 'Open source: Older review item' }));
    expect(open).toHaveBeenCalledWith('https://example.com/report', '_blank', 'noopener,noreferrer');
  });

  it('keeps terminal stored records available on the History tab', async () => {
    routerState.searchParams = new URLSearchParams('view=history');
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [
      { ...storedAction, id: 'history:done', source: 'history', title: 'Completed item', operations: [], meta: { status: 'completed' } },
      { ...storedAction, id: 'history:dismissed', source: 'history', title: 'Dismissed alert', operations: [], meta: { status: 'dismissed' } },
    ] });
    render(<Review />);

    expect(await screen.findByText('Completed item')).toBeInTheDocument();
    expect(screen.getByText('Dismissed alert')).toBeInTheDocument();
    expect(getReviewQueue).toHaveBeenCalledWith({ view: 'history', silent: true });
    expect(screen.queryByText(/pending$/)).not.toBeInTheDocument();
  });
});

describe('the Brain’s daily question', () => {
  const QUESTION = {
    id: 'brain-question:idea:brain.idea:i1', source: 'brain-question', sourceLabel: 'Brain question', required: false, isRecommendation: true,
    title: 'Make something from “Paper boats”?', summary: 'Boats of folded letters', drillTo: '/brain/ideas/ideas/i1', drillLabel: 'Open it',
    operations: [{ id: 'drop', label: 'Drop', available: true }],
    triageOperations: [{ id: 'snooze', label: 'Snooze', available: true }, { id: 'dismiss', label: 'Dismiss', available: true }],
  };
  const ORDER = ['Develop as…', 'Not now', 'Open it', 'Drop'];
  const orderIn = (container) => [...container.querySelectorAll('button')].map((button) => button.textContent).filter((label) => ORDER.includes(label));
  const queue = (items) => ({ items, sources: { 'brain-question': { label: 'Brain question', total: items.length } }, partial: false });

  it('has its own buttons in its own order in the list and in the opened action', async () => {
    routerState.actionId = QUESTION.id;
    getReviewQueue.mockResolvedValue(queue([QUESTION]));
    render(<Review />);
    const drawer = await screen.findByRole('dialog', { name: QUESTION.title });
    expect(orderIn(drawer)).toEqual(ORDER);
    expect(orderIn(document.body)).toEqual([...ORDER, ...ORDER]);
    expect(screen.queryByRole('combobox', { name: `Snooze ${QUESTION.title}` })).toBeNull();
    expect(screen.queryByRole('button', { name: `Dismiss ${QUESTION.title}` })).toBeNull();
  });

  it('offers Undo after Drop, which brings the question back', async () => {
    getReviewQueue.mockResolvedValueOnce(queue([QUESTION])).mockResolvedValueOnce(queue([])).mockResolvedValue(queue([QUESTION]));
    render(<><Review /><Toaster /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Drop' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(resolveReviewQueueItem.mock.calls).toEqual([[QUESTION.id, { operation: 'drop' }], [QUESTION.id, { operation: 'undo-drop' }]]));
  });
});

describe('POST drill return path', () => {
  const DAILY_POST = {
    id: 'product:daily-post',
    source: 'product',
    sourceLabel: 'Product recommendations',
    required: false,
    isRecommendation: true,
    title: 'Daily POST',
    summary: 'Practice today',
    drillTo: '/post/launcher?start=one&from=review',
    drillLabel: 'One drill, about a minute',
    operations: [],
  };

  it('appends the active Review Hub route as returnTo when starting a POST drill', async () => {
    routerState.searchParams = new URLSearchParams('view=all');
    getReviewQueue.mockResolvedValueOnce({ partial: false, sources: {}, items: [DAILY_POST] });
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'One drill, about a minute: Daily POST' }));
    expect(routerState.navigate).toHaveBeenCalledWith(
      '/post/launcher?start=one&from=review&returnTo=%2Freview%3Fview%3Dall',
    );
  });
});

describe('Review queue row names and result announcements', () => {
  const queueItem = (title, overrides = {}) => ({
    id: `ask:${title.replace(/\s+/g, '-').toLowerCase()}`, source: 'ask', sourceLabel: 'Ask answers',
    required: true, title, summary: 'Example summary', operations: [],
    triageOperations: [
      { id: 'mark-done', label: 'Mark done', available: true },
      { id: 'dismiss', label: 'Dismiss', available: true },
    ],
    drillTo: '/example/source', drillLabel: 'Open source',
    ...overrides,
  });
  const queueOf = (items) => ({ partial: false, sources: {}, items });
  // The live region is the only sr-only status; the page's other status paragraphs are visible.
  const liveStatus = () => screen.getAllByRole('status').find(el => el.classList.contains('sr-only'));

  it('gives every row button a name that starts with its visible text and names its item', async () => {
    const items = ['Example action one', 'Example action two', 'Example action three'].map(title => queueItem(title, {
      operations: [{ id: 'complete', label: 'Mark resolved', available: true }], promoteTargets: ['brain', 'task'],
    }));
    getReviewQueue.mockResolvedValueOnce(queueOf(items));
    render(<Review />);
    const list = await screen.findByRole('group', { name: 'Action list' });
    for (const item of items) {
      for (const name of [`Mark done: ${item.title}`, `Dismiss ${item.title}`, `Open source: ${item.title}`]) {
        expect(within(list).getAllByRole('button', { name })).toHaveLength(1);
      }
    }
    const named = within(list).getAllByRole('button').map(button => [button.getAttribute('aria-label'), button.textContent.trim()]);
    expect(new Set(named.map(([label, text]) => label || text)).size).toBe(named.length);
    // The row's own opener covers the whole card, so its text is not a label.
    const actions = named.filter(([label, text]) => label && text && !label.startsWith('Open action '));
    expect(actions.filter(([label, text]) => !label.startsWith(text))).toEqual([]);
  });

  it('announces the outcome and the count left after the user clears one of several items', async () => {
    const [one, two, three] = ['Example action one', 'Example action two', 'Example action three'].map(title => queueItem(title));
    getReviewQueue.mockResolvedValueOnce(queueOf([one, two, three]));
    // The refresh after the dismissal no longer carries the cleared item.
    getReviewQueue.mockResolvedValueOnce(queueOf([two, three]));
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Example action one' }));
    await waitFor(() => expect(liveStatus()).toHaveTextContent('Example action one dismissed. 2 required.'));
  });

  it('announces that nothing needs the user after clearing the last item in Today', async () => {
    const only = queueItem('Example action one');
    getReviewQueue.mockResolvedValueOnce(queueOf([only]));
    getReviewQueue.mockResolvedValueOnce(queueOf([]));
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Example action one' }));
    await waitFor(() => expect(liveStatus()).toHaveTextContent('Example action one dismissed. Nothing needs you today'));
  });

  it('announces nothing when a live refresh changes the queue', async () => {
    const [one, two] = ['Example action one', 'Example action two'].map(title => queueItem(title));
    getReviewQueue.mockResolvedValueOnce(queueOf([one, two]));
    getReviewQueue.mockResolvedValueOnce(queueOf([two]));
    render(<Review />);
    await screen.findByRole('button', { name: 'Dismiss Example action one' });
    await act(async () => socketHandler('review:queue:changed')?.());
    await screen.findByText('1 required');
    expect(liveStatus().textContent.trim()).toBe('');
  });

  it('announces nothing when the action fails and the item stays', async () => {
    const [one, two] = ['Example action one', 'Example action two'].map(title => queueItem(title));
    getReviewQueue.mockResolvedValueOnce(queueOf([one, two]));
    triageReviewQueueItem.mockRejectedValueOnce(new Error('Example failure'));
    render(<Review />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Example action one' }));
    await waitFor(() => expect(triageReviewQueueItem).toHaveBeenCalledTimes(1));
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(screen.getByRole('button', { name: 'Dismiss Example action one' })).toBeInTheDocument();
    expect(liveStatus().textContent.trim()).toBe('');
  });
});
