import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const retire = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const retireSuperseded = vi.hoisted(() => vi.fn());
const archivePrunable = vi.hoisted(() => vi.fn());
const loadOutcomes = vi.hoisted(() => vi.fn());
vi.mock('../../../../services/apiAgents.js', () => ({
  retireBranchReconcileCheckout: retire,
  retireSupersededBranchReconcileCheckout: retireSuperseded,
  archivePrunableBranchReconcileCheckout: archivePrunable,
  refreshBranchReconcileInventory: refresh,
  getBranchReconcileOutcomes: loadOutcomes,
}));

import BranchReconcileOutcome from './BranchReconcileOutcome';
import { formatDateTime } from '../../../../lib/formatters';

const held = {
  path: '/example/held', branch: 'fix/example', head: 'a'.repeat(40), locked: true, lockReason: 'owner handoff',
  managed: false, reason: 'worktree-locked',
};
const outcomes = { 'app-1': { status: 'incomplete', observedAt: '2026-10-01T00:00:00Z', remaining: [held, { branch: 'other', reason: 'actionable' }] } };

function open() {
  const view = render(<BranchReconcileOutcome outcomes={outcomes} apps={[{ id: 'app-1', name: 'Example App' }]} />);
  fireEvent.click(screen.getByText(/Example App · 2 remaining/));
  fireEvent.click(screen.getByRole('button', { name: 'Retire checkout…' }));
  return view;
}

describe('BranchReconcileOutcome checkout retirement', () => {
  beforeEach(() => { retire.mockReset(); refresh.mockReset(); retireSuperseded.mockReset(); archivePrunable.mockReset(); });

  it('requires explicit archive confirmation for a broken registration and does not offer ordinary retirement', async () => {
    const row = { path: '/fixture/broken', branch: 'fix/widget', head: 'b'.repeat(40), locked: false, lockReason: null, reason: 'worktree-prunable' };
    archivePrunable.mockResolvedValue({ ok: true, archiveDir: '/fixture/archive', branchDeleted: false });
    render(<BranchReconcileOutcome apps={[]} outcomes={{ app: { status: 'incomplete', remaining: [row] } }} />);
    fireEvent.click(screen.getByText('app · 1 remaining'));
    expect(screen.queryByRole('button', { name: 'Retire checkout…' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Archive broken checkout…' }));
    expect(archivePrunable).not.toHaveBeenCalled();
    expect(screen.getByText(/Its branch, if any, is kept/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, archive broken checkout' }));
    await waitFor(() => expect(archivePrunable).toHaveBeenCalledWith({ appId: 'app', path: row.path, head: row.head, branch: row.branch, locked: false, lockReason: null, directoryPresent: true }, { silent: true }));
    expect(retire).not.toHaveBeenCalled();
  });

  it('offers no retirement action for a broken registration that is locked', () => {
    const row = { path: '/fixture/locked', branch: 'fix/widget', head: 'b'.repeat(40), locked: true, lockReason: 'owner', reason: 'worktree-prunable' };
    render(<BranchReconcileOutcome apps={[]} outcomes={{ app: { status: 'incomplete', remaining: [row] } }} />);
    fireEvent.click(screen.getByText('app · 1 remaining'));
    expect(screen.queryByRole('button', { name: 'Retire checkout…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive broken checkout…' })).toBeNull();
  });

  it('binds absence explicitly for an inventoried missing prunable registration', async () => {
    const row = { path: '/fixture/absent', detached: true, head: 'b'.repeat(40), locked: false, reason: 'worktree-prunable', checkoutMissing: true };
    archivePrunable.mockResolvedValue({ ok: true, archiveDir: '/fixture/archive', branchDeleted: false });
    render(<BranchReconcileOutcome apps={[]} outcomes={{ app: { status: 'incomplete', remaining: [row] } }} />);
    fireEvent.click(screen.getByText(/app · Incomplete · 0 remaining · 1 unresolved missing checkouts/));
    fireEvent.click(screen.getByText('Missing checkouts · 1 unresolved'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive missing registration…' }));
    expect(screen.getByText(/original directory is not currently present/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, archive missing registration' }));
    await waitFor(() => expect(archivePrunable).toHaveBeenCalledWith({ appId: 'app', path: row.path, head: row.head, branch: null, locked: false, lockReason: null, directoryPresent: false }, { silent: true }));
  });

  it('keeps recovery archive history discoverable even after the last checkout is retired', () => {
    render(<BranchReconcileOutcome apps={[]} outcomes={{ app: { status: 'drained', observedAt: '2026-10-01T00:00:00Z',
      remaining: [], retired: [{ path: '/fixture/broken', retiredAt: '2026-10-01T00:00:00Z', archiveDir: '/fixture/archive' }] } }} />);
    fireEvent.click(screen.getByText(/app · No remaining work in last scan · 0 remaining · 1 recovery archives/));
    fireEvent.click(screen.getByText('Recently retired · 1'));
    expect(screen.getByText('Recovery archive: /fixture/archive')).toBeVisible();
  });

  describe('superseded dirty checkout (#21425)', () => {
    const superseded = {
      path: '/example/superseded', branch: 'fix/superseded', head: 'b'.repeat(40), locked: false, lockReason: null,
      reason: 'worktree-dirty', delivery: 'superseded',
      supersededVerdict: { replacedBy: ['c'.repeat(40)], replacedByNote: 'server/example.js was rewritten on the default branch' },
    };
    const view = row => {
      render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', observedAt: '2026-10-01T00:00:00Z', remaining: [row] } }} apps={[{ id: 'app-1', name: 'Example App' }]} />);
      fireEvent.click(screen.getByText(/Example App · 1 remaining/));
    };

    it('shows the verdict and sends the exact release to the back-up-and-retire action only after confirmation', async () => {
      retireSuperseded.mockResolvedValue({ ok: true, branchDeleted: true, archiveDir: '/example/backup' });
      view(superseded);
      expect(screen.getByText(/Replaced by: c{40}/)).toBeInTheDocument();
      expect(screen.getByText('server/example.js was rewritten on the default branch')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retire checkout…' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Back up and retire…' }));
      expect(retireSuperseded).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Yes, back up and retire' }));
      await waitFor(() => expect(retireSuperseded).toHaveBeenCalledWith(
        { appId: 'app-1', path: superseded.path, head: superseded.head, branch: superseded.branch, locked: false, lockReason: null }, { silent: true }));
      expect(retire).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByText('fix/superseded: worktree-dirty')).toBeNull());
    });

    it('keeps the row and shows the refusal when the server refuses', async () => {
      retireSuperseded.mockRejectedValue(new Error('Checkout kept: worktree-changed-since-backup'));
      view(superseded);
      fireEvent.click(screen.getByRole('button', { name: 'Back up and retire…' }));
      fireEvent.click(screen.getByRole('button', { name: 'Yes, back up and retire' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('worktree-changed-since-backup');
      expect(screen.getByText('fix/superseded: worktree-dirty')).toBeInTheDocument();
    });

    it('offers only the ordinary retirement to a dirty checkout without a verdict', () => {
      view({ ...superseded, delivery: undefined, supersededVerdict: undefined });
      expect(screen.getByRole('button', { name: 'Retire checkout…' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Back up and retire/ })).toBeNull();
    });
  });

  it('says when a branch somebody still works on is checked again', () => {
    const retryAt = '2026-10-01T10:30:00.000Z';
    render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', remaining: [
      { branch: 'fix/active', reason: 'checkout-recently-touched', inUse: true, retryAt },
      { branch: 'fix/person', reason: 'manual-handoff' },
    ] } }} apps={[]} />);
    expect(screen.getByText('fix/active: checkout-recently-touched').closest('li')).toHaveTextContent(`In use. A run after ${formatDateTime(retryAt)} checks it again.`);
    expect(screen.getByText('fix/person: manual-handoff').closest('li')).not.toHaveTextContent('In use');
  });

  it('shows the retained branch reason, delivery blockers and pull request together', () => {
    const nextAction = 'The original owner task is missing. Failed checks: CI Gate (FAILURE).';
    render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', remaining: [{
      branch: 'fix/retained', reason: 'review-task-missing', nextAction, prUrl: 'https://github.com/example/repo/pull/9',
    }] } }} apps={[]} />);
    expect(screen.getByText('fix/retained: review-task-missing')).toBeInTheDocument();
    expect(screen.getByText(nextAction)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pull request' })).toHaveAttribute('href', 'https://github.com/example/repo/pull/9');
    expect(retire).not.toHaveBeenCalled();
  });

  it('presents checkout retirement as a visible action before asking for confirmation', () => {
    render(<BranchReconcileOutcome outcomes={outcomes} apps={[{ id: 'app-1', name: 'Example App' }]} />);
    fireEvent.click(screen.getByText(/Example App · 2 remaining/));
    const button = screen.getByRole('button', { name: 'Retire checkout…' });
    expect(button).toHaveClass('rounded', 'border', 'border-port-border');
    fireEvent.click(button);
    expect(screen.getByRole('button', { name: 'Yes, retire checkout' })).toBeVisible();
    expect(retire).not.toHaveBeenCalled();
  });

  it('shows peer remote inventory separately from local work without counting it or offering retirement', () => {
    render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', remaining: [{ branch: 'fix/local', reason: 'actionable' }], remoteInventory: {
      reported: [{ branch: 'feature/peer-only', reason: 'unmerged-remote-only' }],
    } } }} apps={[{ id: 'app-1', name: 'Example App' }]} />);
    expect(screen.getByText(/Example App · 1 remaining/)).toBeInTheDocument();
    expect(screen.getByText('Remote-only inventory · 1 informational')).toBeInTheDocument();
    expect(screen.getByText('feature/peer-only: unmerged-remote-only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retire checkout/ })).toBeNull();
    expect(retire).not.toHaveBeenCalled();
  });

  it('sends the exact inventory row as the scoped release and hides the row until a fresh inventory arrives', async () => {
    let finishRetirement;
    retire.mockImplementation(() => new Promise(resolve => { finishRetirement = resolve; }));
    const { rerender } = open();
    expect(screen.getByText(/Retire this exact merged checkout and its lock\?/)).toHaveTextContent('No checkout archive is created. Uncommitted and untracked files go with it only when its PR merged at this exact HEAD; otherwise a dirty checkout stays in place, as does unmerged work.');
    fireEvent.click(screen.getByRole('button', { name: 'Yes, retire checkout' }));
    expect(screen.getByRole('button', { name: 'Retiring…' })).toBeDisabled();
    await act(async () => finishRetirement({ ok: true, branchDeleted: true }));

    await waitFor(() => expect(screen.queryByText('/example/held')).toBeNull());
    expect(retire).toHaveBeenCalledWith({
      appId: 'app-1', path: held.path, head: held.head, branch: held.branch, locked: true, lockReason: 'owner handoff',
    }, { silent: true });
    expect(screen.getByText(/Example App · 1 remaining/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retire checkout…' })).toBeNull();

    // A checkout recreated at the same path is new evidence, not the retired row.
    rerender(<BranchReconcileOutcome outcomes={{ ...outcomes }} apps={[{ id: 'app-1', name: 'Example App' }]} />);
    expect(screen.getByText('/example/held')).toBeVisible();
  });

  it('keeps the row and shows why the server kept the checkout', async () => {
    retire.mockRejectedValue(new Error('Checkout kept: checkout-lock-changed'));
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, retire checkout' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Checkout kept: checkout-lock-changed');
    expect(screen.getByText('/example/held')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retire checkout…' })).toBeVisible();
  });

  it('retires a review-required row in one step with no PR URL, digest or supersession input', async () => {
    retire.mockResolvedValue({ ok: true, branchDeleted: true });
    render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', remaining: [{ ...held, reason: 'pr-completion-review-required' }] } }} apps={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retire checkout…' }));
    expect(screen.queryByLabelText('Merged pull request URL')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, retire checkout' }));
    await waitFor(() => expect(retire).toHaveBeenCalledWith({
      appId: 'app-1', path: held.path, head: held.head, branch: held.branch, locked: true, lockReason: 'owner handoff',
    }, { silent: true }));
  });
});

it('separates missing historical checkouts from current work without offering retirement or claiming completion', () => {
  render(<BranchReconcileOutcome outcomes={{ 'app-1': { status: 'incomplete', remaining: [{ ...held, checkoutMissing: true, reason: 'retirement-receipt-unverified' }] } }} apps={[{ id: 'app-1', name: 'Example App' }]} />);
  expect(screen.getByText(/Example App · Incomplete · 0 remaining · 1 unresolved missing checkouts/)).toBeTruthy();
  expect(screen.getByText('Missing checkouts · 1 unresolved')).toBeTruthy();
  expect(screen.getByText(/until retirement evidence explains it/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retire checkout…' })).toBeNull();
});

it('refreshes one app immediately, excludes legacy remote holds, and restores authoritative props on the next event', async () => {
  let finish;
  refresh.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const stale = { 'app-1': { status: 'incomplete', remaining: [held, { branch: 'peer-only', reason: 'remote-branch-held' }] } };
  const { rerender } = render(<BranchReconcileOutcome outcomes={stale} apps={[]} />);
  fireEvent.click(screen.getByText(/app-1 · 1 remaining/));
  expect(screen.getByText('Remote-only inventory · 1 informational')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  expect(screen.getByRole('button', { name: 'Refreshing inventory…' })).toBeDisabled();
  await act(async () => finish({ appId: 'app-1', outcome: { status: 'drained', remaining: [], observedAt: '2026-10-02T00:00:00Z' } }));
  expect(screen.queryByText(/app-1 ·/)).toBeNull();
  expect(screen.queryByText('/example/held')).toBeNull();
  expect(refresh).toHaveBeenCalledWith('app-1', { silent: true });
  rerender(<BranchReconcileOutcome outcomes={{ ...stale }} apps={[]} />);
  expect(screen.getByText('/example/held')).toBeInTheDocument();
});

it('keeps the previous inventory and permits retry when a refresh fails', async () => {
  refresh.mockRejectedValue(new Error('Repository scan unavailable'));
  render(<BranchReconcileOutcome outcomes={outcomes} apps={[]} />);
  fireEvent.click(screen.getByText(/app-1 · 2 remaining/));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Repository scan unavailable');
  expect(screen.getByText('/example/held')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Refresh inventory' })).toBeEnabled();
});

it('ignores a late refresh from an older schedule generation without discarding another app’s new result', async () => {
  let finishOld;
  let finishNew;
  refresh.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
  const source = { ...outcomes, 'app-2': outcomes['app-1'] };
  const { rerender } = render(<BranchReconcileOutcome outcomes={source} apps={[]} />);
  fireEvent.click(within(screen.getByText(/app-1 · 2 remaining/).closest('details')).getByRole('button', { name: 'Refresh inventory', hidden: true }));
  rerender(<BranchReconcileOutcome outcomes={{ ...source }} apps={[]} />);
  fireEvent.click(within(screen.getByText(/app-2 · 2 remaining/).closest('details')).getByRole('button', { name: 'Refresh inventory', hidden: true }));
  await act(async () => finishNew({ appId: 'app-2', outcome: { status: 'incomplete', remaining: [held] } }));
  expect(screen.getByText(/app-2 · 1 remaining/)).toBeInTheDocument();
  await act(async () => finishOld({ appId: 'app-1', outcome: { status: 'incomplete', remaining: [held] } }));
  expect(screen.getByText(/app-2 · 1 remaining/)).toBeInTheDocument();
  expect(screen.getByText(/app-1 · 2 remaining/)).toBeInTheDocument();
});

describe('BranchReconcileOutcome on-demand inventory', () => {
  it('lists only apps with branches or unresolved missing checkouts to reconcile', () => {
    const summary = { status: 'incomplete', updatedAt: 'u1', observedAt: '2026-10-01T00:00:00Z', remainingCount: 0, historicalCount: 0 };
    const { container } = render(<BranchReconcileOutcome apps={[]} outcomes={{
      drained: { ...summary, status: 'drained' },
      interrupted: { ...summary, reason: 'agent-failed' },
      busy: { ...summary, remainingCount: 5 },
      missing: { ...summary, historicalCount: 1 },
      unknown: { ...summary, remainingCount: null },
    }} />);
    expect([...container.querySelectorAll('summary')].map(row => row.textContent)).toEqual([
      'busy · 5 remaining',
      'missing · Incomplete · 0 remaining · 1 unresolved missing checkouts',
      'unknown · Incomplete',
    ]);
  });

  it('groups detached checkout paths behind a separate disclosure and keeps individual recovery available', () => {
    const detached = { path: '/example/review', detached: true, locked: false, head: 'b'.repeat(40), reason: 'worktree-unmanaged-location' };
    render(<BranchReconcileOutcome apps={[]} outcomes={{ app: { status: 'incomplete', remaining: [detached] } }} />);
    fireEvent.click(screen.getByText('app · 1 remaining'));
    expect(screen.getByText(detached.path)).not.toBeVisible();
    fireEvent.click(screen.getByText('Detached checkouts · 1'));
    expect(screen.getByText(detached.path)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retire checkout…' })).toBeEnabled();
  });

  it('shows counts from the compact list row and loads the full inventory when opened', async () => {
    const summary = { status: 'incomplete', updatedAt: 'u1', observedAt: '2026-10-01T00:00:00Z', remainingCount: 1, historicalCount: 0, remoteCount: 0, retiredCount: 0 };
    loadOutcomes.mockResolvedValue({ outcomes: { 'app-1': { ...summary, remaining: [{ branch: 'fix/loaded', reason: 'actionable' }] } } });
    render(<BranchReconcileOutcome outcomes={{ 'app-1': summary }} apps={[{ id: 'app-1', name: 'Example App' }]} />);
    expect(loadOutcomes).not.toHaveBeenCalled();
    const details = screen.getByText(/Example App · 1 remaining/).closest('details');
    // jsdom dispatches `toggle` on a later task; settle it and the load inside act.
    await act(async () => { details.open = true; await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(await screen.findByText(/fix\/loaded: actionable/)).toBeTruthy();
    expect(loadOutcomes).toHaveBeenCalledWith('app-1', { silent: true });
  });
});
