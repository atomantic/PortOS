import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const getVideoHistoryItem = vi.fn();
const extendVideoHistoryItem = vi.fn();
vi.mock('../../../services/apiImageVideo.js', () => ({
  getVideoHistoryItem,
  extendVideoHistoryItem,
}));
vi.mock('../../ui/Toast');

const { default: TakeExtend } = await import('./TakeExtend.jsx');

const scene = { sceneId: 's1' };
const take = (assetId) => ({ takeId: `t-${assetId}`, kind: 'video', assetId });

describe('TakeExtend', () => {
  beforeEach(() => {
    getVideoHistoryItem.mockReset();
    extendVideoHistoryItem.mockReset();
  });

  // Uniquely catches an Extend button on a clip whose recorded model declares no extend endpoint.
  it('offers extend only when the clip was rendered by a model that declares it', async () => {
    getVideoHistoryItem.mockImplementation(async (id) => ({ modelId: id === 'veo' ? 'fal:fal-ai/veo3.1/fast/image-to-video' : 'fal:fal-ai/kling-video/v3/pro/image-to-video' }));
    const { container } = render(<TakeExtend projectId="p1" scene={scene} take={take('kling')} />);
    await waitFor(() => expect(getVideoHistoryItem).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    render(<TakeExtend projectId="p1" scene={scene} take={take('veo')} />);
    expect(await screen.findByRole('button', { name: /Extend this clip/ })).toBeTruthy();
  });

  // Uniquely catches a send that skips the price preview or rewrites the director's prompt.
  it('previews the price first, then sends the prompt as typed against the take', async () => {
    getVideoHistoryItem.mockResolvedValue({ modelId: 'fal:fal-ai/veo3.1/fast/image-to-video' });
    extendVideoHistoryItem.mockResolvedValue({ seconds: 7, resolution: '720p', estimatedCostUsd: 1.05, body: { prompt: 'Walk on' } });
    render(<TakeExtend projectId="p1" scene={scene} take={take('veo2')} />);
    fireEvent.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    fireEvent.change(screen.getByLabelText(/What happens next/), { target: { value: 'Walk on' } });
    expect(screen.getByRole('button', { name: /Send for/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    await screen.findByText(/7s at 720p/);
    expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('veo2', { prompt: 'Walk on', dryRun: true, musicVideo: { projectId: 'p1', sceneId: 's1', takeId: 't-veo2' } }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: /Send for/ }));
    await waitFor(() => expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('veo2', expect.objectContaining({ prompt: 'Walk on', dryRun: false }), { silent: true }));
  });

  // Catches house rules that ride an extension without a way to read or leave them out (#25770).
  it('names the house rules it sends and previews again without them', async () => {
    getVideoHistoryItem.mockResolvedValue({ modelId: 'fal:fal-ai/veo3.1/fast/image-to-video' });
    extendVideoHistoryItem.mockResolvedValue({ seconds: 7, resolution: '720p', estimatedCostUsd: 1.05, body: { prompt: 'Walk on\n\nNobody speaks.' }, promptAdditions: [{ id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' }] });
    render(<TakeExtend projectId="p1" scene={scene} take={take('veo-rules')} />);
    fireEvent.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    fireEvent.change(screen.getByLabelText(/What happens next/), { target: { value: 'Walk on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /House rules/ }));
    expect(screen.getByRole('button', { name: /Send for preview first/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    await waitFor(() => expect(extendVideoHistoryItem.mock.calls.at(-1)[1].musicVideo).toEqual({ projectId: 'p1', sceneId: 's1', takeId: 't-veo-rules', houseRules: false }));
  });

  it('invalidates the displayed and pending Seedance preview when direction changes', async () => {
    getVideoHistoryItem.mockResolvedValue({ modelId: 'fal:bytedance/seedance-2.5/text-to-video' });
    const plan = { reviewedPlan: 'a'.repeat(64), seconds: 5, resolution: '720p', estimatedCostUsd: 2, body: { prompt: 'A kite rises' } };
    let resolvePreview;
    extendVideoHistoryItem.mockResolvedValueOnce(plan).mockImplementationOnce(() => new Promise(resolve => { resolvePreview = resolve; })).mockResolvedValue(plan);
    render(<TakeExtend projectId="p1" scene={scene} take={take('seedance')} />);
    fireEvent.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    fireEvent.change(screen.getByLabelText(/What happens next/), { target: { value: 'A kite rises' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    await screen.findByText(/5s at 720p/);
    const direction = screen.getByRole('combobox', { name: /Add footage/ });
    fireEvent.change(direction, { target: { value: 'before' } });
    expect(screen.getByRole('button', { name: /Send for preview first/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    fireEvent.change(direction, { target: { value: 'after' } });
    await act(async () => resolvePreview(plan));
    expect(screen.getByRole('button', { name: /Send for preview first/ }).disabled).toBe(true);
    fireEvent.change(direction, { target: { value: 'before' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    await screen.findByText(/5s at 720p/);
    fireEvent.click(screen.getByRole('button', { name: 'Send for $2.00' }));
    await screen.findByRole('button', { name: /Extend this clip/ });
    expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('seedance', expect.objectContaining({ dryRun: false, prompt: 'A kite rises', direction: 'before', reviewedPlan: plan.reviewedPlan }), { silent: true });
  });

  // Uniquely catches formatUsd's nullish contract ($0.00) leaking into an unpriced extend.
  it('reads an unpriced extend as an unknown price, never $0.00', async () => {
    getVideoHistoryItem.mockResolvedValue({ modelId: 'fal:fal-ai/veo3.1/fast/image-to-video' });
    extendVideoHistoryItem.mockResolvedValue({ seconds: 7, resolution: '720p', estimatedCostUsd: null, body: { prompt: 'Walk on' } });
    render(<TakeExtend projectId="p1" scene={scene} take={take('veo3')} />);
    fireEvent.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    fireEvent.change(screen.getByLabelText(/What happens next/), { target: { value: 'Walk on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview price' }));
    await screen.findByText(/7s at 720p, about an unknown price/);
    expect(screen.getByRole('button', { name: 'Send for unknown price' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\$0\.00/);
  });

  it('discards a deferred preview after prompt or source changes and sends only a newly reviewed input', async () => {
    const user = userEvent.setup();
    getVideoHistoryItem.mockResolvedValue({ modelId: 'fal:fal-ai/veo3.1/fast/image-to-video' });
    let resolvePreview;
    const stalePreview = new Promise((resolve) => { resolvePreview = resolve; });
    extendVideoHistoryItem.mockImplementation((_id, body) => body.dryRun ? stalePreview : Promise.resolve({ jobId: 'job' }));
    const { rerender } = render(<TakeExtend projectId="p1" scene={scene} take={take('veo4')} />);
    await user.click(await screen.findByRole('button', { name: /Extend this clip/ }));
    await user.type(screen.getByLabelText(/What happens next/), 'First prompt');
    await user.click(screen.getByRole('button', { name: 'Preview price' }));
    expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('veo4', expect.objectContaining({ prompt: 'First prompt', dryRun: true }), { silent: true });
    await user.clear(screen.getByLabelText(/What happens next/));
    await user.type(screen.getByLabelText(/What happens next/), 'Edited prompt');
    await act(async () => resolvePreview({ seconds: 7, resolution: '720p', estimatedCostUsd: 1.05, body: { prompt: 'First prompt' } }));
    expect(screen.getByRole('button', { name: /Send for preview first/ }).disabled).toBe(true);

    extendVideoHistoryItem.mockImplementation((_id, body) => body.dryRun
      ? Promise.resolve({ seconds: 7, resolution: '720p', estimatedCostUsd: 2, body })
      : Promise.resolve({ jobId: 'job' }));
    await user.click(screen.getByRole('button', { name: 'Preview price' }));
    expect(extendVideoHistoryItem).toHaveBeenLastCalledWith('veo4', expect.objectContaining({ prompt: 'Edited prompt', dryRun: true }), { silent: true });
    await screen.findByText(/7s at 720p/);
    expect(screen.getByRole('button', { name: 'Send for $2.00' }).disabled).toBe(false);

    rerender(<TakeExtend projectId="p1" scene={{ sceneId: 's2' }} take={take('veo4')} />);
    expect(screen.getByRole('button', { name: /Send for preview first/ }).disabled).toBe(true);
  });
});
