import { render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ManagedPackagesTab from './ManagedPackagesTab';

const { startUpdate } = vi.hoisted(() => ({ startUpdate: vi.fn() }));
vi.mock('../../../hooks/useAppOperation', () => ({ useAppOperation: () => ({ startUpdate, steps: [] }) }));

it('starts the scoped install and clears the notice when the refreshed app record matches', () => {
  const app = { id: 'example-app', name: 'Fixture', dependencyState: [{ path: 'client', status: 'absent', receiptAt: null }] };
  const view = render(<ManagedPackagesTab app={app} />);
  expect(screen.getByText('client')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Install packages' }));
  expect(startUpdate).toHaveBeenCalledWith(app.id, app.name, { installPackages: true });
  view.rerender(<ManagedPackagesTab app={{ ...app, dependencyState: [{ path: 'client', status: 'matching' }] }} />);
  expect(screen.queryByText('Installed packages are older than the lockfile')).toBeNull();
  view.rerender(<ManagedPackagesTab app={{ ...app, dependencyState: [] }} />);
  expect(screen.queryByRole('button')).toBeNull();
});
