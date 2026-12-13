import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({ getDatadogInstances: vi.fn(), searchDatadogErrors: vi.fn() }));
vi.mock('../../../services/apiDatadog.js', () => api);

import DatadogTab from './DatadogTab';

const app = { datadog: { enabled: true, instanceId: 'dd', serviceName: 'svc', environment: 'prod' } };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DatadogTab failed reads', () => {
  it('shows the server message for a failed search instead of a fixed "could not reach" guess', async () => {
    api.getDatadogInstances.mockResolvedValue({ instances: {} });
    api.searchDatadogErrors.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 502 }));
    render(<DatadogTab app={app} />);
    await act(async () => {});

    expect(screen.getByText('Failed to fetch errors')).toBeInTheDocument();
    expect(screen.getByText('Forbidden')).toBeInTheDocument();
    expect(screen.queryByText(/Could not reach DataDog/)).not.toBeInTheDocument();
  });
});
