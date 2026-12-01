import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import IntegrationInstancesPage from '../components/integrations/IntegrationInstancesPage';
import { MemoryRouter } from '../lib/router/index.js';
import api from '../services/apiCore.js';
import * as historyApi from '../services/apiHistory.js';
import * as mediaApi from '../services/apiMedia.js';
import { HistoryPage } from './HistoryPage';
import Uploads from './Uploads';

afterEach(() => vi.restoreAllMocks());

describe('full-width Dev Tools loading skeletons', () => {
  it.each([
    {
      label: 'Loading uploads',
      page: <Uploads />,
      mockFetch: promise => vi.spyOn(mediaApi, 'listUploads').mockReturnValue(promise),
    },
    {
      label: 'Loading Example Integration',
      page: <IntegrationInstancesPage title="Example Integration" apiBase="/example" />,
      mockFetch: promise => vi.spyOn(api, 'get').mockReturnValue(promise),
    },
  ])('renders a full-height loading bar and padded scroll body for $label', ({ label, page, mockFetch }) => {
    const { promise } = Promise.withResolvers();
    const request = mockFetch(promise);
    render(page);

    expect(request).toHaveBeenCalledOnce();
    const skeleton = screen.getByRole('status', { name: label });
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    expect(skeleton).toHaveClass('h-full');
    expect(skeleton.firstElementChild).toHaveClass('border-b', 'border-port-border');
    expect(skeleton.lastElementChild).toHaveClass('overflow-y-auto', 'p-3', 'sm:p-4');
  });

  it('keeps the Action History header and tabs available while the process panel loads', () => {
    const { promise } = Promise.withResolvers();
    vi.spyOn(historyApi, 'getHistoryActions').mockReturnValue(promise);
    vi.spyOn(historyApi, 'getHistoryStats').mockReturnValue(promise);
    const request = vi.spyOn(historyApi, 'getHistory').mockReturnValue(promise);
    render(<MemoryRouter><HistoryPage /></MemoryRouter>);

    expect(request).toHaveBeenCalledOnce();
    expect(screen.getByRole('heading', { name: 'Action History' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Operator Ledger' })).toBeEnabled();
    const panel = screen.getByRole('tabpanel', { name: 'Process History' });
    expect(panel).toHaveClass('overflow-auto', 'p-4', 'md:p-6');
    const skeleton = screen.getByRole('status', { name: 'Loading history' });
    expect(panel).toContainElement(skeleton);
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
  });
});
