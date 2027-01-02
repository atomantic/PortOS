import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import PermissionRequests from './PermissionRequests';

const { api, toast } = vi.hoisted(() => ({
  api: { getPermissionRequests: vi.fn(), decidePermissionRequest: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('../../services/apiPermissionRequests.js', () => api);
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true } }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const request = (overrides) => ({
  id: 'perm-1', fingerprint: 'f'.repeat(64), agentId: 'agent-example-1', taskId: 'sys-example',
  app: 'example-app', appName: 'Example App', taskTitle: 'Publish docs update',
  worktreePath: '/tmp/example-worktree',
  toolName: 'Bash', operation: 'curl https://example.com',
  status: 'pending', live: true, operatorCanAllow: true, redacted: false, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  advice: { risks: [{ id: 'external', label: 'Network or publication' }], impact: 'i', necessity: 'n', alternatives: 'a', recommendation: 'Allow once only if it matches.' },
  ...overrides,
});
const show = (...requests) => {
  api.getPermissionRequests.mockResolvedValue({ requests });
  return render(<MemoryRouter><PermissionRequests /></MemoryRouter>);
};
beforeEach(() => vi.clearAllMocks());

it('shows the exact operation, identity metadata, and sends the answer for that request', async () => {
  api.decidePermissionRequest.mockResolvedValue({});
  const shown = request();
  show(shown);
  expect(await screen.findByText('curl https://example.com')).toBeTruthy();
  expect(screen.getByText('Example App')).toBeTruthy();
  expect(screen.getByText('Publish docs update')).toBeTruthy();
  expect(screen.getByText('/tmp/example-worktree')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'agent-example-1' }).getAttribute('href')).toBe('/cos/agents/agent-example-1');
  expect(screen.getByRole('link', { name: 'View task' }).getAttribute('href')).toBe('/cos/tasks?task=sys-example&source=internal');
  expect(screen.getByText('Allow once only if it matches.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  await waitFor(() => expect(api.decidePermissionRequest).toHaveBeenCalledWith(shown, 'allow-once', { silent: true }));
  await waitFor(() => expect(api.getPermissionRequests).toHaveBeenCalledTimes(2));
});

it('says why an answer was refused and reads the current requests', async () => {
  api.decidePermissionRequest.mockRejectedValue(new Error('This request was already settled.'));
  show(request());
  fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This request was already settled.'));
  await waitFor(() => expect(api.getPermissionRequests).toHaveBeenCalledTimes(2));
});

it('offers only Deny for an operation that cannot be shown in full', async () => {
  show(request({ operatorCanAllow: false }));
  expect((await screen.findByRole('button', { name: 'Allow once' })).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Deny' }).disabled).toBe(false);
});

it('explains a held task without offering to approve the old request and guards missing taskId', async () => {
  show(request({ live: false, status: 'expired', taskId: null }));
  expect(await screen.findByText(/Nobody answered in time/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('link', { name: 'the task' })).toBeNull();
});

it('uses hoisted requests in controlled mode without issuing duplicate fetches', () => {
  const onRefresh = vi.fn();
  render(
    <MemoryRouter>
      <PermissionRequests requests={[request()]} onRefresh={onRefresh} compact embedded />
    </MemoryRouter>
  );
  expect(screen.getByText('curl https://example.com')).toBeTruthy();
  expect(api.getPermissionRequests).not.toHaveBeenCalled();
});
