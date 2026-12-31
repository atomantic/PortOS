import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LoomExportModal from './LoomExportModal.jsx';
import * as api from '../../services/apiFableLoom.js';
import socket from '../../services/socket';
import { downloadBlob } from '../../lib/downloadBlob.js';

vi.mock('../../services/apiFableLoom.js', () => ({ preflightLoomExport: vi.fn(), startLoomExport: vi.fn(), getLoomExport: vi.fn(), getLatestLoomExport: vi.fn(), cancelLoomExport: vi.fn(), downloadLoomExport: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
const loom = { id: 'loom', episodes: [{ id: 'one', title: 'One' }, { id: 'two', title: 'Two' }] };
const snapshot = (jobId, status, revision = 1) => ({ loomId: 'loom', jobId, status, revision, findings: [], progress: { completed: 0, total: 1 } });
const emit = async job => { await act(async () => { socket.on.mock.calls.filter(([event]) => event === 'fableloom:export:job').at(-1)[1](job); }); };

beforeEach(() => {
  vi.clearAllMocks();
  api.preflightLoomExport.mockResolvedValue({ canBuild: true, findings: [] });
  api.startLoomExport.mockResolvedValue({ jobId: 'selected' });
  api.getLoomExport.mockResolvedValue(snapshot('selected', 'packing'));
  api.getLatestLoomExport.mockResolvedValue({ job: null });
});

describe('story export interaction', () => {
  it('shows server refusal, explicit draft/character consent and ordered selections before building', async () => {
    api.preflightLoomExport.mockImplementation(async (_id, options) => ({ canBuild: options.allowDraft, findings: options.allowDraft ? [] : [{ gate: 'approval', severity: 'error', message: 'Draft source' }] }));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    await screen.findByText('Draft source');
    expect(screen.queryByText(/^error:/)).toBeNull();
    expect(screen.getByText('Approval: Blocked')).toBeInTheDocument();
    expect(screen.getByText('Build ZIP')).toBeDisabled();
    expect(screen.getByLabelText('Approved voice references')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Character inputs'));
    fireEvent.click(screen.getByLabelText('Approved voice references'));
    fireEvent.click(screen.getByLabelText('Allow draft assets (not production approval)'));
    fireEvent.click(screen.getByLabelText('Move episode 2 up'));
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    fireEvent.click(screen.getByText('Build ZIP'));
    await waitFor(() => expect(api.startLoomExport).toHaveBeenCalledWith('loom', expect.objectContaining({ episodeIds: ['two', 'one'], includeCharacters: true, includeVoice: true, allowDraft: true }), { silent: true }));
  });

  it('styles all modal buttons with type="button" and port-btn classes', async () => {
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'completed', 4) });
    api.getLoomExport.mockResolvedValue(snapshot('selected', 'completed', 4));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'Download ZIP' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Build ZIP' })).toBeEnabled());
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button).toHaveAttribute('type', 'button');
      expect(button).toHaveClass('port-btn');
    }
    expect(screen.getByRole('button', { name: 'Build ZIP' })).toHaveClass('port-btn-primary');
    expect(screen.getByRole('button', { name: 'Download ZIP' })).toHaveClass('port-btn-tint');
    expect(screen.getByRole('button', { name: 'Close' })).toHaveClass('port-btn-secondary');
  });

  it.each([false, true])('prunes deleted episodes on reopen (deletion observed while closed: %s)', async observedWhileClosed => {
    const deleted = { id: 'deleted', title: 'Deleted episode' };
    const removed = { id: 'removed', title: 'Manually removed episode' };
    const original = { ...loom, episodes: [...loom.episodes, deleted, removed] };
    const updated = { ...loom, episodes: [...loom.episodes, removed] };
    const close = vi.fn();
    const { rerender } = render(<LoomExportModal loom={original} onClose={close} />);
    fireEvent.click(screen.getByLabelText('Move episode 2 up'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[3]);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());

    api.preflightLoomExport.mockClear();
    rerender(<LoomExportModal loom={original} open={false} onClose={close} />);
    if (observedWhileClosed) rerender(<LoomExportModal loom={updated} open={false} onClose={close} />);
    expect(api.preflightLoomExport).not.toHaveBeenCalled();

    rerender(<LoomExportModal loom={updated} open onClose={close} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    expect(screen.queryByText(deleted.id)).toBeNull();
    expect(screen.getByRole('button', { name: `Add ${removed.title}` })).toBeEnabled();
    expect(api.preflightLoomExport).toHaveBeenCalledTimes(1);
    const selection = expect.objectContaining({ episodeIds: ['two', 'one'] });
    expect(api.preflightLoomExport).toHaveBeenCalledWith('loom', selection, { silent: true });
    fireEvent.click(screen.getByText('Build ZIP'));
    await waitFor(() => expect(api.startLoomExport).toHaveBeenCalledWith('loom', selection, { silent: true }));
  });

  it('filters other jobs and stale revisions, displays failures and downloads only the selected completed job', async () => {
    api.downloadLoomExport.mockResolvedValue(new Blob(['zip']));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    fireEvent.click(screen.getByText('Build ZIP'));
    await screen.findByText('Packing ZIP archive');
    expect(screen.queryByText(/Job selected:/)).toBeNull();
    await emit(snapshot('foreign', 'completed', 10));
    expect(screen.queryByText('Download ZIP')).toBeNull();
    await emit({ ...snapshot('selected', 'failed', 2), error: { message: 'Source missing' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Source missing');
    await emit(snapshot('selected', 'packing', 1));
    expect(screen.getByRole('alert')).toHaveTextContent('Source missing');
    await emit({ ...snapshot('selected', 'completed', 3), sizeReport: { archiveBytes: 1024 } });
    fireEvent.click(screen.getByText('Download ZIP'));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalled());
    expect(api.downloadLoomExport).toHaveBeenCalledWith('loom', 'selected', { silent: true });
  });

  it('clears stale download errors when retrying a ZIP download', async () => {
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'completed', 4) });
    api.getLoomExport.mockResolvedValue(snapshot('selected', 'completed', 4));
    api.downloadLoomExport
      .mockRejectedValueOnce(new Error('Temporary download failure'))
      .mockResolvedValueOnce(new Blob(['zip']));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download ZIP' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary download failure');

    fireEvent.click(screen.getByRole('button', { name: 'Download ZIP' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('consolidates export error sources into one alert banner while keeping preflight recovery accessible', async () => {
    api.preflightLoomExport.mockRejectedValue(new Error('Preflight service offline'));
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'failed', 2) });
    api.getLoomExport.mockResolvedValue({ ...snapshot('selected', 'failed', 2), error: { message: 'Archive build failed' } });
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Retry preflight' })).toBeEnabled();
    expect(screen.getByText('Preflight service offline')).toBeInTheDocument();
    expect(screen.getByText('Archive build failed')).toBeInTheDocument();
  });

  it('falls back to formatted labels for unknown gate keys and job statuses', async () => {
    api.preflightLoomExport.mockResolvedValue({
      canBuild: false,
      findings: [{ gate: 'audio_mix', severity: 'warning', message: 'Check loudness' }],
    });
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'post_processing', 2) });
    api.getLoomExport.mockResolvedValue(snapshot('selected', 'post_processing', 2));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    expect(await screen.findByText('Audio mix: Warning')).toBeInTheDocument();
    expect(await screen.findByText('Post processing')).toBeInTheDocument();
  });

  it('renders accessible per-finding severity labels for both preflight and selected-job findings', async () => {
    api.preflightLoomExport.mockResolvedValue({
      canBuild: false,
      findings: [
        { gate: 'media', severity: 'error', message: 'Missing hero video' },
        { gate: 'approval', severity: 'warning', message: 'Draft asset included' },
      ],
    });
    const jobWithFindings = {
      ...snapshot('selected', 'failed', 2),
      findings: [
        { gate: 'media', severity: 'error', message: 'Audio file vanished during pack' },
        { gate: 'cast', severity: 'warning', message: 'Voice reference uses draft take' },
      ],
    };
    api.getLatestLoomExport.mockResolvedValue({ job: jobWithFindings });
    api.getLoomExport.mockResolvedValue(jobWithFindings);

    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);

    const preflightList = await screen.findByRole('list', { name: 'Preflight findings' });
    const preflightItems = within(preflightList).getAllByRole('listitem');
    expect(preflightItems).toHaveLength(2);
    expect(within(preflightItems[0]).getByText('Error')).toBeInTheDocument();
    expect(within(preflightItems[0]).getByText('Missing hero video')).toBeInTheDocument();
    expect(within(preflightItems[1]).getByText('Warning')).toBeInTheDocument();
    expect(within(preflightItems[1]).getByText('Draft asset included')).toBeInTheDocument();

    const jobList = await screen.findByRole('list', { name: 'Export issues' });
    const jobItems = within(jobList).getAllByRole('listitem');
    expect(jobItems).toHaveLength(2);
    expect(within(jobItems[0]).getByText('Error')).toBeInTheDocument();
    expect(within(jobItems[0]).getByText('Audio file vanished during pack')).toBeInTheDocument();
    expect(within(jobItems[1]).getByText('Warning')).toBeInTheDocument();
    expect(within(jobItems[1]).getByText('Voice reference uses draft take')).toBeInTheDocument();
  });

  it('drops superseded preflight and loom responses', async () => {
    let resolveOld;
    api.preflightLoomExport.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    const { rerender } = render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    rerender(<LoomExportModal key="other" loom={{ ...loom, id: 'other' }} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    await act(async () => resolveOld({ canBuild: false, findings: [{ gate: 'graph', severity: 'error', message: 'Old loom' }] }));
    expect(screen.queryByText('Old loom')).toBeNull();
    expect(screen.getByText('Build ZIP')).toBeEnabled();
  });

  it('retains the selected job when closed during admission, accepts same-loom edits and resumes completed downloads', async () => {
    let resolveStart;
    api.startLoomExport.mockReturnValueOnce(new Promise(resolve => { resolveStart = resolve; }));
    const close = vi.fn();
    const { rerender } = render(<LoomExportModal loom={loom} onClose={close} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    fireEvent.click(screen.getByText('Build ZIP'));
    fireEvent.click(screen.getByText('Close'));
    expect(close).toHaveBeenCalled();
    const changed = { ...loom, name: 'Updated while admitting' };
    rerender(<LoomExportModal loom={changed} open={false} onClose={close} />);
    await act(async () => resolveStart({ jobId: 'selected' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<LoomExportModal loom={changed} open onClose={close} />);
    await screen.findByText('Packing ZIP archive');
    expect(api.startLoomExport).toHaveBeenCalledTimes(1);
    rerender(<LoomExportModal loom={changed} open={false} onClose={close} />);
    await emit(snapshot('selected', 'completed', 2));
    rerender(<LoomExportModal loom={changed} open onClose={close} />);
    expect(screen.getByText('Download ZIP')).toBeEnabled();
    await act(async () => {});
  });


  it.each([undefined, 503])('recovers a failed initial status read (status %s) by reopening', async status => {
    api.getLoomExport.mockRejectedValueOnce(Object.assign(new Error('Status connection failed'), { status }))
      .mockResolvedValue(snapshot('selected', 'completed', 2));
    const close = vi.fn();
    const { rerender } = render(<LoomExportModal loom={loom} onClose={close} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    fireEvent.click(screen.getByText('Build ZIP'));
    await screen.findByText('Status connection failed');
    expect(screen.getByText('Refresh export status')).toBeEnabled();
    rerender(<LoomExportModal loom={loom} open={false} onClose={close} />);
    rerender(<LoomExportModal loom={loom} open onClose={close} />);
    await screen.findByText('Download ZIP');
    expect(api.getLoomExport).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Status connection failed')).toBeNull();
    expect(api.startLoomExport).toHaveBeenCalledTimes(1);
    await act(async () => {});
  });


  describe.each([
    { status: 410, message: 'This export has expired. Start a new export.' },
    { code: 'NOT_FOUND', message: 'Export job not found for this loom.' },
  ])('unavailable exports ($message)', ({ message, ...details }) => {
    const unavailable = Object.assign(new Error(message), details);

    const expectSelectionCleared = async () => {
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(screen.getByText('Build ZIP')).toBeEnabled();
      expect(screen.getByLabelText('Media profile')).toBeEnabled();
      expect(screen.queryByText('Cancel export')).toBeNull();
      expect(screen.queryByText('Refresh export status')).toBeNull();
      expect(screen.queryByText('Download ZIP')).toBeNull();
      expect(screen.queryByText('Packing ZIP archive')).toBeNull();
      expect(api.getLatestLoomExport).toHaveBeenCalledTimes(1);
    };

    it('unlocks the options when a reattached job disappears before its first status read', async () => {
      api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'packing') });
      api.getLoomExport.mockRejectedValueOnce(unavailable);
      render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
      await expectSelectionCleared();
    });

    it('clears a completed selection that disappears while closed', async () => {
      api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'completed') });
      api.getLoomExport.mockResolvedValue(snapshot('selected', 'completed'));
      const props = { loom, onClose: vi.fn() };
      const { rerender } = render(<LoomExportModal {...props} />);
      expect(await screen.findByText('Download ZIP')).toBeEnabled();
      rerender(<LoomExportModal {...props} open={false} />);
      api.getLoomExport.mockRejectedValueOnce(unavailable);
      rerender(<LoomExportModal {...props} open />);
      await expectSelectionCleared();
    });

    it('unlocks the options when cancellation reports a missing job', async () => {
      api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'packing') });
      api.cancelLoomExport.mockRejectedValueOnce(unavailable);
      render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
      await screen.findByText('Packing ZIP archive');
      fireEvent.click(screen.getByText('Cancel export'));
      await expectSelectionCleared();
    });
  });

  it('reattaches to the latest server job on open and skips hydration while closed', async () => {
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'packing') });
    const { rerender } = render(<LoomExportModal loom={loom} open={false} onClose={vi.fn()} />);
    await act(async () => {});
    expect(api.getLatestLoomExport).not.toHaveBeenCalled();
    rerender(<LoomExportModal loom={loom} open onClose={vi.fn()} />);
    await screen.findByText('Packing ZIP archive');
    expect(api.getLatestLoomExport).toHaveBeenCalledWith('loom', { silent: true });
    expect(api.getLoomExport).toHaveBeenCalledWith('loom', 'selected', { silent: true });
    expect(screen.getByText('Cancel export')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel export' })).toHaveClass('port-btn', 'port-btn-danger');
  });

  it('shows a reattached completed job with its download button', async () => {
    api.getLatestLoomExport.mockResolvedValue({ job: snapshot('selected', 'completed', 4) });
    api.getLoomExport.mockResolvedValue(snapshot('selected', 'completed', 4));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    expect(await screen.findByText('Download ZIP')).toBeEnabled();
    expect(screen.queryByText('Cancel export')).toBeNull();
  });

  it('shows inline recovery UI and unavailable gates on preflight failure and recovers on retry', async () => {
    const retryPending = Promise.withResolvers();
    api.preflightLoomExport
      .mockRejectedValueOnce(new Error('Preflight service offline'))
      .mockReturnValueOnce(retryPending.promise);

    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Preflight service offline');
    expect(screen.queryByText('Checking export readiness…')).toBeNull();
    const expectedLabels = ['Story graph', 'Episode outline', 'Production', 'Media files', 'Approval', 'Cast & voices'];
    for (const label of expectedLabels) {
      expect(screen.getByText(`${label}: Unavailable`)).toBeInTheDocument();
    }
    expect(screen.getByText('Build ZIP')).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry preflight' }));
    expect(api.preflightLoomExport).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Checking export readiness…')).toBeInTheDocument();
    expect(screen.getByText('Build ZIP')).toBeDisabled();

    await act(async () => retryPending.resolve({ canBuild: true, findings: [] }));
    expect(screen.getByText('Build ZIP')).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    for (const label of expectedLabels) {
      expect(screen.getByText(`${label}: Ready`)).toBeInTheDocument();
    }
  });

  it('ignores late rejections from superseded preflight requests', async () => {
    const stale = Promise.withResolvers();
    api.preflightLoomExport
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ canBuild: true, findings: [] });

    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('Allow draft assets (not production approval)'));
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());

    await act(async () => stale.reject(new Error('Stale preflight timeout')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Build ZIP')).toBeEnabled();
  });

  it('cancels a running job once and applies the settled snapshot', async () => {
    let resolveCancel;
    api.cancelLoomExport.mockReturnValueOnce(new Promise(resolve => { resolveCancel = resolve; }));
    render(<LoomExportModal loom={loom} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Build ZIP')).toBeEnabled());
    fireEvent.click(screen.getByText('Build ZIP'));
    fireEvent.click(await screen.findByText('Cancel export'));
    expect(screen.getByText('Cancel export')).toBeDisabled();
    fireEvent.click(screen.getByText('Cancel export'));
    expect(api.cancelLoomExport).toHaveBeenCalledTimes(1);
    expect(api.cancelLoomExport).toHaveBeenCalledWith('loom', 'selected', { silent: true });
    await act(async () => resolveCancel({ ...snapshot('selected', 'failed', 5), error: { code: 'EXPORT_CANCELLED', message: 'Export cancelled' } }));
    expect(screen.getByRole('alert')).toHaveTextContent('Export cancelled');
    expect(screen.queryByText('Cancel export')).toBeNull();
  });
});
