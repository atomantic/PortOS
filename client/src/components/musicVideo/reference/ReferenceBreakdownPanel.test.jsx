import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { inspectMusicVideoReference } from '../../../services/apiMusicVideo.js';
import { updateStoryboardPanel } from '../../../services/apiStoryboards.js';
import ReferenceBreakdownPanel from './ReferenceBreakdownPanel.jsx';

vi.mock('../../../services/apiMusicVideo.js', () => ({ inspectMusicVideoReference: vi.fn() }));
vi.mock('../../../services/apiStoryboards.js', () => ({ updateStoryboardPanel: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn() } }));
vi.mock('../../videoGen/GalleryVideoPicker.jsx', () => ({
  default: ({ open, onSelect }) => open ? <button type="button" onClick={() => onSelect({ filename: 'test clip.mp4' })}>Choose test clip</button> : null,
}));

const board = { id: 'board-1', beats: [{ title: 'Intro', panels: [{ id: 'panel-1', action: 'Wide' }] }] };
const report = {
  contactSheet: { url: '/data/video-thumbnails/example.png' },
  audio: { status: 'reliable_grid', bpm: 120 },
  audioPreviews: { clips: [] },
  cutStatus: 'detected',
  segments: [{ startSec: 0, endSec: 2, beatOffsetMs: null }, { startSec: 2, endSec: 3, beatOffsetMs: 50 }],
};

async function analyze() {
  fireEvent.click(screen.getByRole('button', { name: 'Pick a gallery video' }));
  fireEvent.click(screen.getByRole('button', { name: 'Choose test clip' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyze locally' })); });
}

describe('Analyze reference', () => {
  it('separates measured cues and user ideas, and adds only checked ranges as notes', async () => {
    inspectMusicVideoReference.mockResolvedValueOnce(report);
    updateStoryboardPanel.mockResolvedValueOnce(board);
    const onSaved = vi.fn();
    render(<ReferenceBreakdownPanel projectId="project-1" storyboard={board} onSaved={onSaved} />);
    await analyze();
    expect(await screen.findByText('Cut 50 ms before a measured beat')).toBeTruthy();
    expect(inspectMusicVideoReference).toHaveBeenCalledWith('project-1', 'test clip.mp4', { silent: true });
    const checks = screen.getAllByRole('checkbox');
    fireEvent.click(checks[1]);
    const save = screen.getByRole('button', { name: 'Add to panel notes' });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Storyboard panel'), { target: { value: 'panel-1' } });
    fireEvent.change(screen.getByLabelText(/What to borrow/), { target: { value: 'Try the cut before the chorus.' } });
    expect(updateStoryboardPanel).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(save); });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('board-1'));
    const [boardId, panelId, patch] = updateStoryboardPanel.mock.calls[0];
    expect([boardId, panelId]).toEqual(['board-1', 'panel-1']);
    expect(patch.appendNotes).toContain(checks[1].parentElement.textContent.trim());
    expect(patch.appendNotes).not.toContain(checks[0].parentElement.textContent.trim());
    expect(patch.appendNotes).toContain('Idea to try: Try the cut before the chorus.');
  });

  it('keeps preview available without presenting a failed scan as a single shot', async () => {
    inspectMusicVideoReference.mockResolvedValueOnce({ ...report, cutStatus: 'failed', segments: [] });
    render(<ReferenceBreakdownPanel projectId="project-1" storyboard={board} />);
    await analyze();
    expect(await screen.findByText(/Cut detection did not finish/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByLabelText('Reference video and soundtrack').getAttribute('src')).toBe('/data/videos/test%20clip.mp4');
  });
});
