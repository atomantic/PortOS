import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const getVideoHistoryItem = vi.fn(async (id) => ({ modelId: id === 'long' ? 'fal:fal-ai/veo3.1/fast/image-to-video' : 'ltx-2.5' }));
const extendVideoHistoryItem = vi.fn(async (_id, body) => (body.dryRun
  ? { seconds: 7, resolution: '720p', estimatedCostUsd: 1.05, reviewedPlan: 'a'.repeat(64), body: { prompt: body.prompt } }
  : { jobId: 'extend-job' }));
vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoHistoryItem, extendVideoHistoryItem,
  getGalleryImages: vi.fn().mockResolvedValue([]),
  getVideoHistoryByIds: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: vi.fn() }) }));
vi.mock('../../services/apiContinuity.js', () => ({
  getContinuityLedger: vi.fn().mockResolvedValue({ universeId: null, draftId: 'draft-1', shotIds: ['door'], entities: [], bindings: [], rangeIssues: [] }),
}));
vi.mock('../ui/Toast');

const { default: FilmShotEditor } = await import('./FilmShotEditor.jsx');

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: '', heading: 'door', action: '', takes: [] };
const clip = (name) => ({ name, filename: `${name}.mp4`, src: `/data/videos/${name}.mp4`, video: true });

function editor(take, { add = vi.fn(), dirty = false } = {}) {
  return <FilmShotEditor shot={shot} scenes={[shot]} choices={[take]} shortfalls={new Map()} dirty={dirty}
    continuity={{ workId: 'work-1', draftId: 'draft-1', stable: true }} inlineRender={{ clipJobs: { add } }}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />;
}

describe('extending a Film clip take (#27771)', () => {
  it('is offered only for a saved, unrejected clip whose model can extend', async () => {
    const { unmount } = render(editor(clip('short')));
    await waitFor(() => expect(getVideoHistoryItem).toHaveBeenCalledWith('short', { silent: true }));
    expect(screen.queryByRole('button', { name: /Extend this clip/ })).toBeNull();
    unmount();
    const rejected = render(editor({ ...clip('long'), review: 'rejected' }));
    expect(screen.queryByRole('button', { name: /Extend this clip/ })).toBeNull();
    rejected.unmount();
    render(editor(clip('long'), { dirty: true }));
    expect((await screen.findByRole('button', { name: /Extend this clip/ })).disabled).toBe(true);
    expect(screen.getByText('Save the script before you extend a clip.')).toBeTruthy();
  });

  it('shows the price first, sends the reviewed request for this shot and shows the job as rendering', async () => {
    const add = vi.fn();
    render(editor(clip('long'), { add }));
    fireEvent.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    fireEvent.change(screen.getByLabelText(/What happens next/), { target: { value: 'She walks on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send for $1.05' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith([{ jobId: 'extend-job', shotId: 'door', extension: true }]));
    expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('long', {
      prompt: 'She walks on', filmShot: { workId: 'work-1', draftId: 'draft-1', shotId: 'door' }, dryRun: false, reviewedPlan: 'a'.repeat(64),
    }, { silent: true });
  });
});
