import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import MoodBoardUsedBy from './MoodBoardUsedBy.jsx';

const getMoodBoardUsages = vi.fn();
vi.mock('../../services/apiMoodBoard', () => ({ getMoodBoardUsages: (...a) => getMoodBoardUsages(...a) }));

const renderRow = () => render(<MemoryRouter><MoodBoardUsedBy boardId="mb-1" /></MemoryRouter>);

describe('MoodBoardUsedBy', () => {
  beforeEach(() => getMoodBoardUsages.mockReset());

  it('links each film, music video, storyboard and code animation that uses the board', async () => {
    getMoodBoardUsages.mockResolvedValue({
      films: [{ id: 'wr-work-1', name: 'Glass film' }], musicVideos: [{ id: 'mv-1', name: 'Glass video' }],
      storyboards: [{ id: 'sb-1', name: 'Glass board' }], codeAnimations: [{ id: 'ca-1', name: 'Glass animation' }],
    });
    renderRow();
    expect((await screen.findByText('Glass film')).getAttribute('href')).toBe('/film/wr-work-1');
    expect(screen.getByText('Glass video').getAttribute('href')).toBe('/music-video/mv-1/setup');
    expect(screen.getByText('Glass board').getAttribute('href')).toBe('/storyboards/sb-1');
    expect(screen.getByText('Glass animation').getAttribute('href')).toBe('/code-animation/ca-1');
    expect(screen.getByText('Used by')).toBeTruthy();
  });

  it('renders nothing for an unused board and a retry when the read fails', async () => {
    getMoodBoardUsages.mockResolvedValueOnce({ films: [], musicVideos: [], storyboards: [], codeAnimations: [] });
    const { container, unmount } = renderRow();
    await act(async () => {});
    expect(container.textContent).toBe('');
    unmount();
    getMoodBoardUsages.mockRejectedValueOnce(new Error('offline'));
    renderRow();
    expect(await screen.findByRole('button', { name: /retry/i })).toBeTruthy();
  });
});
