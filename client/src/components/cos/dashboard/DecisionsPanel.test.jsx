import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';
import DecisionsPanel from './DecisionsPanel';

vi.mock('../../../services/apiPermissionRequests.js', () => ({
  getPermissionRequests: vi.fn(),
  decidePermissionRequest: vi.fn(),
}));
vi.mock('../../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true },
}));
vi.mock('../../ui/Toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

const livePermission = (overrides = {}) => ({
  id: 'perm-dash-1',
  fingerprint: 'f'.repeat(64),
  agentId: 'agent-dash-1',
  taskId: 'task-dash-1',
  app: 'portos',
  appName: 'PortOS',
  taskTitle: 'Restart staging worker',
  worktreePath: '/tmp/portos-wt',
  toolName: 'Bash',
  operation: 'pm2 restart worker',
  status: 'pending',
  live: true,
  operatorCanAllow: true,
  redacted: false,
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  advice: {
    risks: [{ id: 'process', label: 'Process control' }],
    impact: 'Restarts worker',
    necessity: 'Needed after config update',
    alternatives: 'Restart manually',
    recommendation: 'Allow once if restart is expected.',
  },
  ...overrides,
});

describe('DecisionsPanel permission requests', () => {
  it('renders live permission requests in warning state and suppresses the empty state', () => {
    const { container } = render(
      <MemoryRouter>
        <DecisionsPanel
          insights={[]}
          permissionRequests={[livePermission()]}
          onPermissionSettled={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
    expect(screen.getByText('1 open')).toBeTruthy();
    expect(container.querySelector('.border-port-warning')).toBeTruthy();
    expect(screen.getByText('pm2 restart worker')).toBeTruthy();
    expect(screen.getByText('PortOS')).toBeTruthy();
    expect(screen.getByText('Restart staging worker')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
  });

  it('shows live permission requests above actionable insights and combines open counts', () => {
    render(
      <MemoryRouter>
        <DecisionsPanel
          insights={[{
            type: 'approval',
            priority: 'high',
            title: '1 task awaiting approval',
            tasks: [{ id: 'task-approve-1', description: 'Approve release note' }],
          }]}
          permissionRequests={[livePermission()]}
          onPermissionSettled={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('2 open')).toBeTruthy();
    const permHeading = screen.getByText(/An agent is waiting for permission: Bash/);
    const insightHeading = screen.getByText('1 task awaiting approval');
    expect(permHeading.compareDocumentPosition(insightHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the empty state only after both insights and permission requests succeed', () => {
    render(
      <MemoryRouter>
        <DecisionsPanel insights={[]} permissionRequests={[]} permissionRequestsLoaded />
      </MemoryRouter>
    );

    expect(screen.getByText('Nothing is waiting on you.')).toBeTruthy();
    expect(screen.getByText('0 open')).toBeTruthy();
  });

  it('shows checking state instead of empty when permission requests have not loaded yet', () => {
    render(
      <MemoryRouter>
        <DecisionsPanel insights={[]} permissionRequests={[]} permissionRequestsLoaded={false} />
      </MemoryRouter>
    );

    expect(screen.getByText('Checking what needs you…')).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
    expect(screen.queryByText('0 open')).toBeNull();
  });

  it('shows an error with a separate retry action when permission requests fail to load', () => {
    const onRetryPermissions = vi.fn();
    const onRetryInsights = vi.fn();
    render(
      <MemoryRouter>
        <DecisionsPanel
          insights={[]}
          permissionRequests={[]}
          permissionRequestsLoaded={false}
          permissionRequestsError={new Error('Network down')}
          onRetryPermissions={onRetryPermissions}
          onRetryInsights={onRetryInsights}
        />
      </MemoryRouter>
    );

    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
    expect(screen.queryByText('0 open')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Could not load permission requests — Network down');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryPermissions).toHaveBeenCalledTimes(1);
    expect(onRetryInsights).not.toHaveBeenCalled();
  });

  it('renders separate retryable errors when both insights and permission requests fail', () => {
    const onRetryPermissions = vi.fn();
    const onRetryInsights = vi.fn();
    render(
      <MemoryRouter>
        <DecisionsPanel
          insights={null}
          insightsFailed
          permissionRequests={[]}
          permissionRequestsLoaded={false}
          permissionRequestsError={new Error('Permissions unavailable')}
          onRetryPermissions={onRetryPermissions}
          onRetryInsights={onRetryInsights}
        />
      </MemoryRouter>
    );

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0].textContent).toContain('Could not load permission requests');
    expect(alerts[1].textContent).toContain('Could not load decisions');
    const retries = screen.getAllByRole('button', { name: 'Retry' });
    fireEvent.click(retries[0]);
    fireEvent.click(retries[1]);
    expect(onRetryPermissions).toHaveBeenCalledTimes(1);
    expect(onRetryInsights).toHaveBeenCalledTimes(1);
  });
});
