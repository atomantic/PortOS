import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import toast from '../../ui/Toast';
import LearningTab from './LearningTab';

const api = vi.hoisted(() => ({ getCosLearningDashboard: vi.fn(), getReviewerVerdictStats: vi.fn() }));

// Only the dashboard read is faked: the reset call runs through the real request() so its own toast counts.
vi.mock('../../../services/apiAgents.js', async (importOriginal) => ({
  ...await importOriginal(),
  getCosLearningDashboard: api.getCosLearningDashboard,
}));
vi.mock('../../../services/apiCodeReview.js', () => ({ getReviewerVerdictStats: api.getReviewerVerdictStats }));
vi.mock('../../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  onSocketReconnect: () => () => {},
}));

const NOT_FOUND = 'Task type "example-task" not found in learning data';

beforeEach(() => {
  api.getCosLearningDashboard.mockResolvedValue({
    learning: { totals: { completed: 12, succeeded: 10, failed: 2, successRate: 83 }, recommendations: [] },
    performance: { topPerformers: [], needsAttention: [] },
    skipped: { skippedCount: 1, skippedTypes: [{ taskType: 'example-task', successRate: 10, attempts: 5 }] },
    durations: {},
    routing: { matrix: [] },
    confidence: {},
    feedback: { total: 0 },
    dismissed: [],
  });
  api.getReviewerVerdictStats.mockResolvedValue({ runs: 0, reports: 0, byReviewer: [], bySize: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LearningTab reset failures', () => {
  it('toasts a 404 reset exactly once, with the server message', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: NOT_FOUND, code: 'NOT_FOUND' }, { status: 404 })));
    render(<MemoryRouter><LearningTab /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Reset example-task' }));

    await waitFor(() => expect(errorToast).toHaveBeenCalled());
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(errorToast).toHaveBeenCalledWith(NOT_FOUND);
  });
});
