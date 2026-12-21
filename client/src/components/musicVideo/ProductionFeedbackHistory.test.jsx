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
const panel = (value = project) => <ProductionFeedbackHistory project={value} review={{}} ready={{ basis: { art: 'basis-a' } }} stage="art" fieldId={(n) => n} blocked={false} openRequests={[]} />;
const HISTORY = { reviewedRevisions: { 'basis-a': { draft: { cast: 'Synthetic figure' } } }, approvalHistory: [] };

describe('ProductionFeedbackHistory', () => {
  it('reads nothing until opened, then shows the reviewed draft for a feedback item', async () => {
    api.getMusicVideoReviewHistory.mockResolvedValue(HISTORY);
    render(panel());
    expect(api.getMusicVideoReviewHistory).not.toHaveBeenCalled();
    await openDisclosure('Review feedback and revision history');
    await waitFor(() => expect(screen.getByText(/Synthetic figure/)).toBeInTheDocument());
    expect(api.getMusicVideoReviewHistory).toHaveBeenCalledExactlyOnceWith('example-project', { silent: true });
  });

  it('does not re-read the archive when a take lands on the open project', async () => {
    api.getMusicVideoReviewHistory.mockResolvedValue(HISTORY);
    const { rerender } = render(panel());
    await openDisclosure('Review feedback and revision history');
    await waitFor(() => expect(screen.getByText(/Synthetic figure/)).toBeInTheDocument());
    rerender(panel({ ...project, productionRuns: [{ id: 'run-1', status: 'running' }] }));
    rerender(panel({ ...project, productionRuns: [{ id: 'run-1', status: 'complete' }] }));
    // The open fold listens to nothing: a project-changed frame for this project reads nothing either.
    expect(socket.handlers.size).toBe(0);
    await act(async () => { for (const handler of socket.handlers) handler({ id: 'example-project' }); });
    expect(api.getMusicVideoReviewHistory).toHaveBeenCalledTimes(1);
  });

  it('reads the archive again when feedback is saved on a new revision', async () => {
    api.getMusicVideoReviewHistory.mockResolvedValue(HISTORY);
    const { rerender } = render(panel());
    await openDisclosure('Review feedback and revision history');
    await waitFor(() => expect(api.getMusicVideoReviewHistory).toHaveBeenCalledTimes(1));
    const withNewFeedback = { ...project, productionReview: { ...project.productionReview, feedback: [
      ...project.productionReview.feedback,
      { id: 'feedback-2', stage: 'art', target: 'Cast', text: 'Brighter', decision: 'comment', basis: 'basis-b' },
    ] } };
    rerender(panel(withNewFeedback));
    await waitFor(() => expect(api.getMusicVideoReviewHistory).toHaveBeenCalledTimes(2));
  });

  it('shows an error, not an empty history, when the read fails', async () => {
    api.getMusicVideoReviewHistory.mockRejectedValue(new Error('boom'));
    render(panel());
    await openDisclosure('Review feedback and revision history');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the revision history: boom');
    expect(screen.queryByText(/Synthetic figure/)).toBeNull();
  });
});
