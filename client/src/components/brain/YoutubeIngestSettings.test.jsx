import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getYoutubeIngestSettings: vi.fn(),
  getNotesVaults: vi.fn(),
  getYoutubeIngests: vi.fn(),
  deleteYoutubeIngest: vi.fn(),
}));

vi.mock('../../services/apiBrain.js', async (importOriginal) => ({
  ...await importOriginal(),
  getYoutubeIngestSettings: api.getYoutubeIngestSettings,
  getYoutubeIngests: api.getYoutubeIngests,
  deleteYoutubeIngest: api.deleteYoutubeIngest,
}));
vi.mock('../../services/apiNotes.js', () => ({ getNotesVaults: api.getNotesVaults }));
vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import YoutubeIngestSettings from './YoutubeIngestSettings';

const SETTINGS = { obsidianVaultId: null, obsidianFolder: '', autoSync: false, taskPriority: 'MEDIUM' };

const ingest = (videoId, ingestedAt) => ({ videoId, ingestedAt, title: `Video ${videoId}`, url: `https://youtu.be/${videoId}` });

beforeEach(() => {
  vi.clearAllMocks();
  api.getYoutubeIngestSettings.mockResolvedValue(SETTINGS);
  api.getNotesVaults.mockResolvedValue([]);
});

describe('YoutubeIngestSettings ingest history pagination (#8267)', () => {
  it('requests the first page at 50 and renders it without a Load more affordance when nothing else remains', async () => {
    api.getYoutubeIngests.mockResolvedValue({ ingests: [ingest('v1', '2026-01-02T00:00:00.000Z')] });

    render(<YoutubeIngestSettings />);

    await waitFor(() => expect(screen.getByText('Video v1')).toBeInTheDocument());

    expect(api.getYoutubeIngests).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, cursor: null }));
    expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument();
  });

  it('appends the next page and forwards the prior nextCursor when Load more is clicked', async () => {
    api.getYoutubeIngests
      .mockResolvedValueOnce({ ingests: [ingest('v1', '2026-01-02T00:00:00.000Z')], nextCursor: 'opaque-token' })
      .mockResolvedValueOnce({ ingests: [ingest('v2', '2026-01-01T00:00:00.000Z')], nextCursor: null });

    render(<YoutubeIngestSettings />);
    await waitFor(() => expect(screen.getByText('Video v1')).toBeInTheDocument());

    const loadMore = await screen.findByRole('button', { name: /load more/i });
    fireEvent.click(loadMore);

    await waitFor(() => expect(screen.getByText('Video v2')).toBeInTheDocument());
    expect(api.getYoutubeIngests).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50, cursor: 'opaque-token' }));
    // Both pages stay visible — appended, not replaced.
    expect(screen.getByText('Video v1')).toBeInTheDocument();
  });

  it('surfaces a failed initial fetch as a retryable error instead of a silent empty list', async () => {
    api.getYoutubeIngests.mockRejectedValue(new Error('network down'));

    render(<YoutubeIngestSettings />);

    expect(await screen.findByRole('button', { name: /retry loading/i })).toBeInTheDocument();
    // Not the "nothing ingested yet" silent case: the section header (and its
    // retry) render even though zero records loaded.
    expect(screen.getByText((_, el) => el.tagName === 'H4' && /Ingested \(0/.test(el.textContent))).toBeInTheDocument();
  });

  it('shows a retryable error, not "No vaults configured", when the vault list fails to load', async () => {
    api.getYoutubeIngests.mockResolvedValue({ ingests: [] });
    api.getYoutubeIngestSettings.mockResolvedValue({ ...SETTINGS, obsidianVaultId: 'vault-1' });
    api.getNotesVaults.mockRejectedValueOnce(new Error('vault service down'));
    api.getNotesVaults.mockResolvedValue([{ id: 'vault-1', name: 'Example Vault' }]);

    render(<YoutubeIngestSettings />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Obsidian vaults');
    expect(screen.queryByText(/No vaults configured yet/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByLabelText('Obsidian Vault')).toHaveValue('vault-1'));
  });

  it('removes a forgotten ingest from the loaded page without refetching', async () => {
    api.getYoutubeIngests.mockResolvedValue({ ingests: [ingest('v1', '2026-01-02T00:00:00.000Z')] });
    api.deleteYoutubeIngest.mockResolvedValue({ message: 'Ingest removed' });

    render(<YoutubeIngestSettings />);
    await waitFor(() => expect(screen.getByText('Video v1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /forget ingest: video v1/i }));
    expect(api.deleteYoutubeIngest).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Forget' }));

    await waitFor(() => expect(screen.queryByText('Video v1')).not.toBeInTheDocument());
    expect(api.deleteYoutubeIngest).toHaveBeenCalledWith('v1', expect.objectContaining({ silent: true }));
    expect(api.getYoutubeIngests).toHaveBeenCalledTimes(1);
  });

  it('disarms the previous row when arming another, and dismisses on Cancel or Escape with focus restored', async () => {
    api.getYoutubeIngests.mockResolvedValue({
      ingests: [
        ingest('v1', '2026-01-02T00:00:00.000Z'),
        ingest('v2', '2026-01-01T00:00:00.000Z'),
      ],
    });

    render(<YoutubeIngestSettings />);
    await waitFor(() => expect(screen.getByText('Video v1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /forget ingest: video v1/i }));
    expect(screen.getByRole('group', { name: /confirm forget ingest: video v1/i })).toBeInTheDocument();

    // Arming v2 automatically disarms v1 via useConfirmDelete.
    fireEvent.click(screen.getByRole('button', { name: /forget ingest: video v2/i }));
    expect(screen.queryByRole('group', { name: /confirm forget ingest: video v1/i })).not.toBeInTheDocument();
    const v2Group = screen.getByRole('group', { name: /confirm forget ingest: video v2/i });
    expect(v2Group).toBeInTheDocument();

    // Dismissing on Escape restores focus to the v2 trigger.
    v2Group.focus();
    fireEvent.keyDown(v2Group, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /confirm forget ingest: video v2/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /forget ingest: video v2/i })).toHaveFocus();
  });

  it('disables both confirmation buttons while an async forget is in flight', async () => {
    let finishDelete;
    api.getYoutubeIngests.mockResolvedValue({ ingests: [ingest('v1', '2026-01-02T00:00:00.000Z')] });
    api.deleteYoutubeIngest.mockImplementation(() => new Promise((resolve) => { finishDelete = resolve; }));

    render(<YoutubeIngestSettings />);
    await waitFor(() => expect(screen.getByText('Video v1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /forget ingest: video v1/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Forget' }));

    expect(screen.getByRole('button', { name: 'Forgetting' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => { finishDelete({ message: 'Ingest removed' }); });
    expect(screen.queryByText('Video v1')).not.toBeInTheDocument();
  });
});

describe('YoutubeIngestSettings load failure (#17971)', () => {
  it('renders ListLoadError with Retry instead of vanishing, and recovers on retry', async () => {
    api.getYoutubeIngestSettings.mockRejectedValueOnce(new Error('nope')).mockResolvedValueOnce(SETTINGS);
    api.getYoutubeIngests.mockResolvedValue({ ingests: [] });
    render(<YoutubeIngestSettings />);
    expect(await screen.findByText(/Could not load YouTube ingest settings — nope/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('YouTube Ingest')).toBeInTheDocument();
  });
});

describe('YoutubeIngestSettings save failure', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows exactly one error toast when saving fails', async () => {
    api.getYoutubeIngests.mockResolvedValue({ ingests: [] });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Could not write settings' }), { status: 500 })
    ));

    render(<YoutubeIngestSettings />);
    const save = await screen.findByRole('button', { name: 'Save YouTube Settings' });
    fireEvent.click(save);

    await waitFor(() => expect(save).toBeEnabled());
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Could not write settings');
  });
});
