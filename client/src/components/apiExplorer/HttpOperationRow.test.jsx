import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock('../../lib/clipboard', () => ({ copyToClipboard }));

import HttpOperationRow from './HttpOperationRow';

describe('HttpOperationRow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('joins non-empty summary and summaryMeta with a middle dot separator', () => {
    render(
      <HttpOperationRow
        method="GET"
        path="/api/apps"
        summary="Read Apps"
        summaryMeta="authenticated-ui"
      />,
    );
    expect(screen.getByText('Read Apps · authenticated-ui')).toBeInTheDocument();
  });

  it('omits separator artifacts when summary is empty or whitespace', () => {
    const { rerender } = render(
      <HttpOperationRow
        method="OPTIONS"
        path="/api/health"
        summary=""
        summaryMeta="authenticated-ui"
      />,
    );
    expect(screen.getByText('authenticated-ui')).toBeInTheDocument();
    expect(screen.queryByText(/·/)).toBeNull();

    rerender(
      <HttpOperationRow
        method="HEAD"
        path="/api/health"
        summary="   "
        summaryMeta="authenticated-ui"
      />,
    );
    expect(screen.getByText('authenticated-ui')).toBeInTheDocument();
    expect(screen.queryByText(/·/)).toBeNull();
  });

  it('omits the summary paragraph entirely when both summary and summaryMeta are empty', () => {
    const { container } = render(
      <HttpOperationRow
        method="TRACE"
        path="/api/debug"
        summary=""
      />,
    );
    expect(container.querySelector('p')).toBeNull();
  });

  it('copies the method and path when clicking the copy button', () => {
    render(
      <HttpOperationRow
        method="POST"
        path="/api/apps/:id/restart"
        summary="Restart app"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Copy POST /api/apps/:id/restart' }));
    expect(copyToClipboard).toHaveBeenCalledWith('POST /api/apps/:id/restart', 'Operation copied');
  });
});
