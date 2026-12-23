import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SyncBadge from './SyncBadge';

describe('SyncBadge', () => {
  it('renders nothing when every peer is in parity', () => {
    const { container } = render(<SyncBadge status="in-parity" configuredPeerCount={2} reportedPeerCount={2} onClick={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing for in-parity when no peer count is supplied', () => {
    const { container } = render(<SyncBadge status="in-parity" onClick={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('keeps the icon for partial parity, named by the count', () => {
    render(<SyncBadge status="in-parity" configuredPeerCount={2} reportedPeerCount={1} onClick={() => {}} />);
    const btn = screen.getByRole('button', { name: 'In sync with 1 of 2 peers' });
    expect(btn).toHaveAttribute('title', 'In sync with 1 of 2 peers');
    expect(btn.textContent).toBe('');
    expect(btn.className).toMatch(/port-success/);
  });

  it.each([
    ['diverged', 'Diverged', /port-warning/],
    ['assets-missing', 'Asset differences', /port-warning/],
    ['metadata-missing', 'Metadata missing', /port-warning/],
    ['local-only', 'Local only', /port-warning/],
    ['peer-only', 'On peer only', /port-warning/],
    ['not-syncing', 'Not syncing', /gray/],
    ['unknown', 'Sync unknown', /gray/],
    ['peer-unreachable', 'Peer offline', /gray/],
    ['peer-too-old', 'Peer update needed', /gray/],
    ['fetch-failed', 'Sync check failed', /gray/],
  ])('shows an icon-only %s badge named and titled "%s"', (status, label, colorPattern) => {
    render(<SyncBadge status={status} onClick={() => {}} />);
    const btn = screen.getByRole('button', { name: label });
    expect(btn).toHaveAttribute('title', label);
    expect(btn).toHaveAttribute('aria-label', label);
    expect(btn.textContent).toBe('');
    expect(btn.className).toMatch(colorPattern);
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it('keeps a 44px coarse-pointer hit area for the icon-only button', () => {
    render(<SyncBadge status="diverged" onClick={() => {}} />);
    expect(screen.getByRole('button', { name: 'Diverged' }).className).toMatch(/pointer-coarse:min-h-11/);
    expect(screen.getByRole('button', { name: 'Diverged' }).className).toMatch(/pointer-coarse:min-w-11/);
  });

  it('shows an unknown badge for a status from a newer server', () => {
    render(<SyncBadge status="future-status" onClick={() => {}} />);
    expect(screen.getByRole('button', { name: 'Sync unknown' })).toBeInTheDocument();
  });

  it('renders nothing for null status', () => {
    const { container } = render(<SyncBadge status={null} onClick={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing for undefined status', () => {
    const { container } = render(<SyncBadge onClick={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('calls onClick when a non-parity badge is clicked', () => {
    const onClick = vi.fn();
    render(<SyncBadge status="diverged" onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: 'Diverged' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
