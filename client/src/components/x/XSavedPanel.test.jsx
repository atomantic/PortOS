import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getXSaved: vi.fn(), updateXSavedWatch: vi.fn(), checkXSaved: vi.fn(), addXSaved: vi.fn(),
  updateXSavedPost: vi.fn(), runXSavedAction: vi.fn(),
}));
vi.mock('../../services/apiX.js', () => api);
vi.mock('../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn(async () => [{ id: 'mb-1', name: 'Neon nights' }]) }));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: socket }));

const { default: XSavedPanel } = await import('./XSavedPanel.jsx');

const account = { id: '00000000-0000-4000-8000-000000000001', username: 'example_user' };
const watch = { enabled: false, sources: ['like', 'bookmark'], intervalMinutes: 30, triage: 'agent', checkedAt: null, lastError: '' };
const videoPost = {
  accountId: account.id, remoteId: '42', sources: ['like'], sourceUrl: 'https://x.com/example_author/status/42',
  authorHandle: 'example_author', body: 'a short film', state: 'new', note: '', decidedBy: '', actions: [], firstSeenAt: '2026-01-01T00:00:00Z',
  signals: { readable: true, hasVideo: true, imageCount: 0, repos: [], software: false },
  suggestions: [{ action: 'download-video', reason: 'The post has a video.' }],
};
const renderPanel = () => render(<MemoryRouter><XSavedPanel account={account} /></MemoryRouter>);

describe('XSavedPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getXSaved.mockResolvedValue({ watch, posts: [videoPost, { ...videoPost, remoteId: '7', state: 'baseline' }] });
  });

  it('shows posts needing a decision with their signals, and runs a chosen action', async () => {
    const user = userEvent.setup();
    api.runXSavedAction.mockResolvedValue({
      post: { ...videoPost, actions: [{ action: 'download-video', status: 'done', actor: 'operator', at: '2026-01-01T00:01:00Z', ref: { videoId: 'job-1' } }] },
      result: { status: 'done' },
    });
    renderPanel();
    expect(await screen.findByText('a short film')).toBeInTheDocument();
    expect(screen.getByText('Video')).toBeInTheDocument();
    expect(screen.getAllByText('Needs a decision (1)').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Download the video' }));
    expect(api.runXSavedAction).toHaveBeenCalledWith(account.id, '42', { action: 'download-video' }, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open video downloads' })).toHaveAttribute('href', '/devtools/video-download');
  });

  it('adds a post to an existing mood board through the picker', async () => {
    const user = userEvent.setup();
    api.runXSavedAction.mockResolvedValue({ post: videoPost, result: { status: 'done' } });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Add to a mood board' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Neon nights' })).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Existing mood board'), 'mb-1');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(api.runXSavedAction).toHaveBeenCalledWith(account.id, '42', { action: 'add-to-mood-board', boardId: 'mb-1' }, { silent: true });
  });

  it('saves watch settings as they change', async () => {
    const user = userEvent.setup();
    api.updateXSavedWatch.mockResolvedValue({ ...watch, enabled: true });
    renderPanel();
    await user.click(await screen.findByLabelText('Watch automatically'));
    expect(api.updateXSavedWatch).toHaveBeenCalledWith(account.id, { enabled: true }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Watch automatically')).toBeChecked());
  });
});
