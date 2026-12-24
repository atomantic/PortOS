import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import useMakingOfXDrafts from './useMakingOfXDrafts.js';
import socket from '../../services/socket';

const api = vi.hoisted(() => ({
  getMusicVideoMakingOfXDrafts: vi.fn(),
  prepareMusicVideoMakingOfXDraft: vi.fn(),
  discardMusicVideoMakingOfXDraft: vi.fn(),
}));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));

function Probe({ projectId }) {
  const { drafts } = useMakingOfXDrafts({ projectId });
  return <ul>{Object.entries(drafts).map(([postId, draft]) => <li key={postId}>{`${postId}:${draft.draftId}:${draft.state}`}</li>)}</ul>;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Making-Of X drafts', () => {
  it('rehydrates drafts by post and follows the Making-Of draft events', async () => {
    api.getMusicVideoMakingOfXDrafts.mockResolvedValue({ drafts: [{ draftId: 'mvmof-a', postId: 'mop-1', state: 'open' }] });
    render(<Probe projectId="mv-example" />);
    expect(await screen.findByText('mop-1:mvmof-a:open')).toBeInTheDocument();
    expect(api.getMusicVideoMakingOfXDrafts).toHaveBeenCalledWith('mv-example', expect.objectContaining({ silent: true }));
    const [event, onDraft] = socket.on.mock.calls[0];
    expect(event).toBe('music-video:making-of-draft');

    await act(async () => { onDraft({ projectId: 'mv-example', postId: 'mop-1', draftId: 'mvmof-a', state: 'closed' }); });
    expect(screen.getByText('mop-1:mvmof-a:closed')).toBeInTheDocument();
    await act(async () => { onDraft({ projectId: 'mv-example', postId: 'mop-1', draftId: 'mvmof-a', state: 'posted' }); });
    expect(screen.queryByText(/mop-1/)).toBeNull();
  });
});
