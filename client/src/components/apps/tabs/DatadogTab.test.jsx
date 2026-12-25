import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ getDatadogInstances: vi.fn(), searchDatadogErrors: vi.fn() }));
vi.mock('../../../services/apiApps.js', () => api);

import DatadogTab from './DatadogTab';

const app = { datadog: { enabled: true, instanceId: 'dd', serviceName: 'svc', environment: 'prod' } };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DatadogTab states', () => {
  it('renders a loading skeleton while DataDog errors are fetching', () => {
    api.getDatadogInstances.mockReturnValue(new Promise(() => {}));
    api.searchDatadogErrors.mockReturnValue(new Promise(() => {}));
    render(<DatadogTab app={app} />);

    const status = screen.getByRole('status', { name: 'Loading DataDog errors' });
    expect(status).toHaveAttribute('aria-busy', 'true');
  });

  it('shows LoadFailedState with role="alert" and inline Retry that recovers', async () => {
    api.getDatadogInstances.mockResolvedValue({ instances: {} });
    api.searchDatadogErrors
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 502 }))
      .mockResolvedValueOnce({ errors: [] });
    render(<DatadogTab app={app} />);
    await act(async () => {});

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Failed to fetch errors')).toBeInTheDocument();
    expect(screen.getByText('Forbidden')).toBeInTheDocument();
    expect(screen.queryByText(/Could not reach DataDog/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('No errors found')).toBeInTheDocument());
    expect(api.searchDatadogErrors).toHaveBeenCalledTimes(2);
  });

  it('renders EmptyState with Open App Settings action when DataDog is not configured', () => {
    const onEditApp = vi.fn();
    render(<DatadogTab app={{ id: 'app-1', name: 'Test App' }} onEditApp={onEditApp} />);

    expect(screen.getByText('DataDog monitoring is not configured for this app.')).toBeInTheDocument();
    const editBtn = screen.getByRole('button', { name: 'Open App Settings' });
    fireEvent.click(editBtn);
    expect(onEditApp).toHaveBeenCalledTimes(1);
  });
});
