import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';
import AskReport from './AskReport.jsx';
import { getResearchReport } from '../services/apiResearch.js';

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../services/apiResearch.js', () => ({
  getResearchReport: vi.fn(),
}));

const reportId = '00000000-0000-4000-8000-000000000010';

const renderReport = (props = {}) => render(
  <MemoryRouter>
    <AskReport reportId={reportId} {...props} />
  </MemoryRouter>,
);

describe('AskReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports loading and omits the send promise while fetching', () => {
    vi.mocked(getResearchReport).mockImplementation(() => new Promise(() => {}));
    const onStatusChange = vi.fn();
    renderReport({ toolFreeOneShot: true, onStatusChange, onRemove: vi.fn() });

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove report' })).toBeInTheDocument();
    expect(onStatusChange).toHaveBeenCalledWith('loading', reportId);
  });

  it('shows the send notice when ready and the provider runs tool-free', async () => {
    vi.mocked(getResearchReport).mockResolvedValue({ id: reportId, question: 'How do otters sleep?' });
    const onStatusChange = vi.fn();
    renderReport({ toolFreeOneShot: true, onStatusChange, onRemove: vi.fn() });

    expect(await screen.findByRole('link', { name: 'How do otters sleep?' })).toHaveAttribute('href', `/brain/research/${reportId}`);
    expect(screen.getByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change model' })).not.toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith('ready', reportId);
  });

  it('replaces the send notice with a pre-send warning and Change model action when provider has tools enabled', async () => {
    vi.mocked(getResearchReport).mockResolvedValue({ id: reportId, question: 'How do otters sleep?' });
    const onChangeModel = vi.fn();
    const onRemove = vi.fn();
    renderReport({ toolFreeOneShot: false, onChangeModel, onRemove });
    const user = userEvent.setup();

    expect(await screen.findByRole('link', { name: 'How do otters sleep?' })).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(screen.getByText(/this report will not be sent/i)).toBeInTheDocument();

    const changeBtn = screen.getByRole('button', { name: 'Change model' });
    expect(changeBtn).toHaveClass('min-h-[44px]');
    await user.click(changeBtn);
    expect(onChangeModel).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Remove report' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('shows an explicit neutral disclosure when toolFreeOneShot is unknown or being checked', async () => {
    vi.mocked(getResearchReport).mockResolvedValue({ id: reportId, question: 'How do otters sleep?' });
    const { rerender } = renderReport({ toolFreeOneShot: null, checkingCapability: true });

    expect(await screen.findByRole('link', { name: 'How do otters sleep?' })).toBeInTheDocument();
    expect(screen.getByText(/Checking whether this provider can receive the attached report/i)).toBeInTheDocument();
    expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <AskReport reportId={reportId} toolFreeOneShot={null} checkingCapability={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText(/Could not confirm whether this provider will receive the attached report/i)).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
  });

  it('shows the error message and Retry button on non-404 errors and recovers on refetch', async () => {
    vi.mocked(getResearchReport)
      .mockRejectedValueOnce(new Error('Temporary gateway failure'))
      .mockResolvedValueOnce({ id: reportId, question: 'Recovered report' });
    const onStatusChange = vi.fn();
    renderReport({ toolFreeOneShot: true, onStatusChange });
    const user = userEvent.setup();

    expect(await screen.findByText('Temporary gateway failure')).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith('error', reportId);

    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    expect(retryBtn).toHaveClass('min-h-[44px]');
    await user.click(retryBtn);

    expect(await screen.findByRole('link', { name: 'Recovered report' })).toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith('ready', reportId);
  });

  it('shows deleted copy with Remove report for unsaved conversations on 404', async () => {
    vi.mocked(getResearchReport).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const onStatusChange = vi.fn();
    const onRemove = vi.fn();
    renderReport({ onStatusChange, onRemove });
    const user = userEvent.setup();

    expect(await screen.findByText(/This report was deleted, so it cannot be sent\./)).toBeInTheDocument();
    expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith('missing', reportId);

    await user.click(screen.getByRole('button', { name: 'Remove report' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('shows deleted copy with Start new conversation for saved conversations on 404', async () => {
    vi.mocked(getResearchReport).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const onStatusChange = vi.fn();
    const onStartNew = vi.fn();
    renderReport({ onStatusChange, onStartNew });
    const user = userEvent.setup();

    expect(await screen.findByText(/This report was deleted, so it cannot be sent\./)).toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith('missing', reportId);

    const startNewBtn = screen.getByRole('button', { name: 'Start new conversation' });
    expect(startNewBtn).toHaveClass('min-h-[44px]');
    await user.click(startNewBtn);
    expect(onStartNew).toHaveBeenCalledTimes(1);
  });
});
