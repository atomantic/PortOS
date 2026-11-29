import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from '../lib/router/index.js';
import RouteErrorFallback from './RouteErrorFallback';
import { isStaleChunkError, reloadOnceForStaleChunk } from '../utils/staleChunkReload';

vi.mock('../utils/staleChunkReload', () => ({
  isStaleChunkError: vi.fn(),
  reloadOnceForStaleChunk: vi.fn(),
}));

function BrokenPage({ error }) {
  throw error;
}

// The route error the fallback sees is a page throwing during render, as in
// main.jsx where it is the root route's errorElement.
const renderRouteError = async (error) => {
  const router = createMemoryRouter([
    {
      path: '/',
      errorElement: <RouteErrorFallback />,
      element: <Outlet />,
      children: [
        { index: true, element: <div>Loaded page</div> },
        { path: 'broken', element: <BrokenPage error={error} /> },
      ],
    },
  ], { initialEntries: ['/broken'] });

  let view;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  return view;
};

describe('RouteErrorFallback', () => {
  // React reports every caught render error to the console.
  let errorLog;
  beforeEach(() => {
    vi.clearAllMocks();
    isStaleChunkError.mockReturnValue(false);
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { errorLog.mockRestore(); });

  it('triggers stale-chunk recovery for a render-phase dynamic import failure', async () => {
    const error = new Error('Failed to fetch dynamically imported module');
    isStaleChunkError.mockReturnValue(true);
    reloadOnceForStaleChunk.mockReturnValue(true);

    await renderRouteError(error);

    expect(isStaleChunkError).toHaveBeenCalledWith(error, { duringRender: true });
    expect(reloadOnceForStaleChunk).toHaveBeenCalledOnce();
  });

  it('explains that the page failed and offers recovery actions', async () => {
    await renderRouteError(new Error('Importing a module script failed'));

    expect(screen.getByRole('heading', { name: 'PortOS could not load this page' })).toBeInTheDocument();
    expect(screen.getByText('Importing a module script failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to dashboard' })).toBeInTheDocument();
  });

  it('returns to the dashboard without reloading', async () => {
    const user = userEvent.setup();
    await renderRouteError(new Error('Server unavailable'));
    expect(screen.getByText(/unexpected app error/)).toBeInTheDocument();
    expect(screen.queryByText(/server may still be restarting/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Go to dashboard' }));

    expect(screen.getByText('Loaded page')).toBeInTheDocument();
  });

  it('handles a route error response', async () => {
    await renderRouteError({ status: 503, statusText: 'Service Unavailable', internal: false, data: null });

    expect(screen.getByText('Service Unavailable')).toBeInTheDocument();
    expect(screen.getByText(/server may still be restarting/)).toBeInTheDocument();
  });

  it('reloads when retry is clicked', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const user = userEvent.setup();
    await renderRouteError(new Error('Server unavailable'));

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('requests a cached-asset purge when retrying a stale runtime error', async () => {
    const error = new Error('The superclass is not a constructor.');
    isStaleChunkError.mockReturnValue(true);
    reloadOnceForStaleChunk.mockResolvedValue(false);
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const user = userEvent.setup();
    await renderRouteError(error);

    reloadOnceForStaleChunk.mockResolvedValue(true);
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(reloadOnceForStaleChunk).toHaveBeenLastCalledWith({ forceCachePurge: true });
    expect(reload).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
