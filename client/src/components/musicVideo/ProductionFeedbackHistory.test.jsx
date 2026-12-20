import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import ProductionFeedbackHistory from './ProductionFeedbackHistory.jsx';
import { openDisclosure } from '../../test/openDisclosure.js';

const api = vi.hoisted(() => ({ getMusicVideoReviewHistory: vi.fn() }));
vi.mock('../../services/apiMusicVideoPlanning', () => api);
const socket = vi.hoisted(() => ({ handlers: new Set() }));
vi.mock('../../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (event, handler) => {
    if (event !== 'music-video:project:changed') return () => {};
    socket.handlers.add(handler);
    return () => socket.handlers.delete(handler);
  },
}));

afterEach(() => { vi.clearAllMocks(); socket.handlers.clear(); });

const project = { id: 'example-project', productionReview: { feedback: [
  { id: 'f1', stage: 'art', target: 'Cast', text: 'Warmer light', decision: 'comment', basis: 'basis-a', createdAt: '2026-01-01T00:00:00.000Z' },
] } };
const panel = <ProductionFeedbackHistory project={project} review={{}} ready={{ basis: { art: 'basis-a' } }} stage="art" fieldId={(n) => n} blocked={false} openRequests={[]} />;
const HISTORY = { reviewedRevisions: { 'basis-a': { draft: { cast: 'Synthetic figure' } } }, approvalHistory: [] };

describe('ProductionFeedbackHistory', () => {
  it('reads nothing until opened, then shows the reviewed draft for a feedback item', async () => {
    api.getMusicVideoReviewHistory.mockResolvedValue(HISTORY);
    render(panel);
    expect(api.getMusicVideoReviewHistory).not.toHaveBeenCalled();
    await openDisclosure('Review feedback and revision history');
    await waitFor(() => expect(screen.getByText(/Synthetic figure/)).toBeInTheDocument());
    expect(api.getMusicVideoReviewHistory).toHaveBeenCalledExactlyOnceWith('example-project', { silent: true });
  });

  it('reloads on a project change only while open', async () => {
    api.getMusicVideoReviewHistory.mockResolvedValue(HISTORY);
    render(panel);
    expect(socket.handlers.size).toBe(0);
    await openDisclosure('Review feedback and revision history');
    await waitFor(() => expect(socket.handlers.size).toBe(1));
    await act(async () => { for (const handler of socket.handlers) handler({ id: 'other' }); });
    expect(api.getMusicVideoReviewHistory).toHaveBeenCalledTimes(1);
    await act(async () => { for (const handler of socket.handlers) handler({ id: 'example-project' }); });
    await waitFor(() => expect(api.getMusicVideoReviewHistory).toHaveBeenCalledTimes(2));
  });

  it('shows an error, not an empty history, when the read fails', async () => {
    api.getMusicVideoReviewHistory.mockRejectedValue(new Error('boom'));
    render(panel);
    await openDisclosure('Review feedback and revision history');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the revision history: boom');
    expect(screen.queryByText(/Synthetic figure/)).toBeNull();
  });
});
