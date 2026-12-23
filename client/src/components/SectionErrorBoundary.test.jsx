import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../lib/staleChunkReload', async (importOriginal) => ({
  ...(await importOriginal()),
  reloadOnceForStaleChunk: vi.fn(),
}));

import SectionErrorBoundary from './SectionErrorBoundary';
import { reloadOnceForStaleChunk } from '../lib/staleChunkReload';

function CrashOnRender({ shouldThrow, message = 'Boom!' }) {
  if (shouldThrow) {
    throw new Error(message);
  }
  return <div data-testid="healthy-content">Healthy content</div>;
}

describe('SectionErrorBoundary', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('renders children directly when there is no error', () => {
    render(
      <SectionErrorBoundary variant="panel" label="Tasks" resetKey="tasks">
        <CrashOnRender shouldThrow={false} />
      </SectionErrorBoundary>,
    );

    expect(screen.getByTestId('healthy-content')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders the card variant fallback with label, collapsible details, and Retry button', () => {
    const onError = vi.fn();
    render(
      <SectionErrorBoundary variant="card" label="System Health" resetKey="default:system-health" onError={onError}>
        <CrashOnRender shouldThrow message="Widget render failure" />
      </SectionErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'card');
    expect(screen.getByText('System Health failed to load')).toBeInTheDocument();
    expect(screen.getByText('Error details')).toBeInTheDocument();
    expect(screen.getByText('Widget render failure')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe('Widget render failure');
  });

  it('renders the panel variant fallback with label, collapsible details, and Retry button', () => {
    render(
      <SectionErrorBoundary variant="panel" label="Brain Inbox" resetKey="inbox">
        <CrashOnRender shouldThrow message="Tab render failure" />
      </SectionErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(screen.getByText('Brain Inbox hit an error')).toBeInTheDocument();
    expect(screen.getByText('Error details')).toBeInTheDocument();
    expect(screen.getByText('Tab render failure')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('clears the error state automatically when resetKey changes', () => {
    const { rerender } = render(
      <SectionErrorBoundary variant="panel" label="Inbox" resetKey="inbox">
        <CrashOnRender shouldThrow message="Inbox crashed" />
      </SectionErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();

    rerender(
      <SectionErrorBoundary variant="panel" label="Notes" resetKey="notes">
        <CrashOnRender shouldThrow={false} />
      </SectionErrorBoundary>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('healthy-content')).toBeInTheDocument();
  });

  it('recovers on Retry for a transient error without reloading the page', () => {
    let fail = true;
    function TransientWidget() {
      if (fail) throw new Error('Transient glitch');
      return <div data-testid="recovered">Recovered widget</div>;
    }

    render(
      <SectionErrorBoundary variant="card" label="Quick Brain" resetKey="default:quick-brain">
        <TransientWidget />
      </SectionErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('recovered')).toBeInTheDocument();
    expect(reloadOnceForStaleChunk).not.toHaveBeenCalled();
  });

  it('calls reloadOnceForStaleChunk({ forceCachePurge: true }) on Retry for stale chunk errors', async () => {
    reloadOnceForStaleChunk.mockResolvedValue(true);
    const reloadSpy = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload: reloadSpy });

    render(
      <SectionErrorBoundary variant="card" label="Apps" resetKey="default:apps">
        <CrashOnRender shouldThrow message="Failed to fetch dynamically imported module: /assets/AppsWidget.js" />
      </SectionErrorBoundary>,
    );

    // ErrorBoundary.componentDidCatch calls reloadOnceForStaleChunk() automatically on mount.
    reloadOnceForStaleChunk.mockClear();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(reloadOnceForStaleChunk).toHaveBeenCalledWith({ forceCachePurge: true });
    });
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('falls back to window.location.reload() on stale chunk Retry if reloadOnceForStaleChunk returns false', async () => {
    reloadOnceForStaleChunk.mockResolvedValue(false);
    const reloadSpy = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload: reloadSpy });

    render(
      <SectionErrorBoundary variant="panel" label="Tasks" resetKey="tasks">
        <CrashOnRender shouldThrow message="Importing a module script failed." />
      </SectionErrorBoundary>,
    );

    reloadOnceForStaleChunk.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(reloadOnceForStaleChunk).toHaveBeenCalledWith({ forceCachePurge: true });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    });
  });
});
