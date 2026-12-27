import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

const catalogHook = vi.hoisted(() => ({
  catalog: null,
  refresh: vi.fn(),
  refreshing: false,
}));

vi.mock('../../hooks/useVivixCatalog.js', () => ({
  useVivixCatalog: () => catalogHook,
}));

const { default: VivixCatalogStatus } = await import('./VivixCatalogStatus.jsx');

function renderStatus() {
  const router = createMemoryRouter([{ path: '/', element: <VivixCatalogStatus /> }], { initialEntries: ['/'] });
  return render(<RouterProvider router={router} />);
}

beforeEach(() => {
  catalogHook.catalog = null;
  catalogHook.refresh.mockReset();
  catalogHook.refreshing = false;
});

describe('VivixCatalogStatus', () => {
  it('renders a single setup notice linking to /settings/credentials when keyConfigured is false', () => {
    catalogHook.catalog = {
      keyConfigured: false,
      bundled: true,
      balances: [],
      error: 'no Vivix API key is configured (Settings → Credentials)',
    };
    renderStatus();

    const statuses = screen.getAllByRole('status');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent('No Vivix API key is configured.');
    const link = screen.getByRole('link', { name: 'Open Settings → Credentials' });
    expect(link).toHaveAttribute('href', '/settings/credentials');
  });

  it('keeps plain status copy without a credentials link for generic catalog errors', () => {
    catalogHook.catalog = {
      available: null,
      balances: [],
      stale: true,
      error: 'Vivix API returned 503',
    };
    renderStatus();

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Vivix API returned 503');
    expect(screen.queryByRole('link', { name: 'Open Settings → Credentials' })).not.toBeInTheDocument();
  });

  it('renders A/W credit balances and enabled models for a configured key', () => {
    catalogHook.catalog = {
      keyConfigured: true,
      bundled: false,
      balances: [
        { scope: 'A', available: 120 },
        { scope: 'W', available: 45.5 },
      ],
      models: [{ name: 'vivix-a1-stream' }],
      unsupported: [],
    };
    renderStatus();

    expect(screen.getByText('A credits (avatar): 120')).toBeInTheDocument();
    expect(screen.getByText('W credits (W1.2 video): 45.5')).toBeInTheDocument();
    expect(screen.getByText('Enabled for this key: vivix-a1-stream')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
