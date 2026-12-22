import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FilmSceneStudy from './FilmSceneStudy.jsx';
import { generateVideo, previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { studyTimes } from './studyFrames.js';

vi.mock('../../../services/apiImageVideo.js', () => ({
  generateVideo: vi.fn(), previewVideoPrompt: vi.fn(),
}));
vi.mock('../../../hooks/useMediaJobProgress.js', () => ({ default: () => ({ status: 'queued' }) }));
vi.mock('../../videoGen/GalleryVideoPicker.jsx', () => ({ default: () => null }));
vi.mock('../links/FilmGalleryPick.jsx', () => ({ default: () => null }));

const shots = ['a', 'b', 'c'].map((sceneId, i) => ({
  sceneId, heading: i === 2 ? 'EXT. RIVER' : 'INT. CABIN', action: 'Walk ' + sceneId,
  takes: [{ filename: 'wrong.png', review: 'rejected' }, { filename: sceneId + '.png' }],
}));

describe('Scene study', () => {
  it('does not submit anything without a saved shot range', () => {
    render(<FilmSceneStudy shots={[]} draftId="draft-1" development={{ artifacts: [] }} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Scene'), { target: { value: 'A new scene.' } });
    expect(screen.getByRole('button', { name: 'Preview exact prompt' })).toBeDisabled();
    expect(screen.getByText('Add a saved shot before starting a scene study.')).toBeVisible();
  });
  it('keeps the chosen excerpt independent, re-previews edits and links to the saved range without filing a take', async () => {
    const upload = vi.fn().mockResolvedValue({ artifact: { id: 'study1' } });
    previewVideoPrompt.mockResolvedValue({ sentPrompt: 'Final directions' });
    generateVideo.mockResolvedValue({ jobId: 'render-1' });
    render(<FilmSceneStudy shots={shots} shotId="b" draftId="draft-1" development={{ artifacts: [], upload }} onClose={() => {}} />);
    const preview = () => fireEvent.click(screen.getByRole('button', { name: 'Preview exact prompt' }));
    preview();
    await screen.findByText('Final directions');
    expect(previewVideoPrompt.mock.calls[0][0]).toMatchObject({ sourceImageFile: 'a.png', referenceImageFiles: ['b.png'] });
    expect(previewVideoPrompt.mock.calls[0][0].prompt).not.toContain('Walk c');
    fireEvent.change(screen.getByLabelText('Scene'), { target: { value: 'She waits.' } });
    expect(screen.queryByText('Final directions')).toBeNull();
    expect(generateVideo).not.toHaveBeenCalled();
    preview();
    fireEvent.click(await screen.findByRole('button', { name: /Render on Grok/ }));
    await screen.findByText(/render-1/);
    expect(generateVideo.mock.calls[0][0]).toEqual(previewVideoPrompt.mock.calls[1][0]);
    expect(upload).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({ shotIds: ['a', 'b'], draftId: 'draft-1' }));
    expect(shots[0].action).toBe('Walk a');
  });
  it('shows the frame that fixes the starting position and hides it for layout guides', () => {
    render(<FilmSceneStudy shots={shots} shotId="a" draftId="draft-1" development={{ artifacts: [] }} onClose={() => {}} />);
    const frame = () => screen.queryByAltText('Pinned opening frame');
    expect(frame().getAttribute('src')).toBe('/data/images/a.png');
    fireEvent.click(screen.getByRole('button', { name: 'Make first' }));
    expect(frame().getAttribute('src')).toBe('/data/images/b.png');
    fireEvent.click(screen.getByLabelText(/layout guide only/));
    expect(frame()).toBeNull();
    fireEvent.change(screen.getByLabelText('Renderer'), { target: { value: 'runway' } });
    expect(frame()).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]);
    expect(frame().getAttribute('src')).toBe('/data/images/a.png');
  });
  it('samples missed cuts in a long hold and stays inside the source', () => {
    const tiles = [0, 1, 2, 3, 4, 5].map(sourceSec => ({ sourceSec }));
    expect(studyTimes({ durationSec: 5, cuts: [1, 5], tiles })).toEqual([0.5, 2, 3, 4]);
    expect(studyTimes({ durationSec: 5, cuts: null, tiles })).toContain(2.5);
  });
});
