import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const listQueueMediaJobs = vi.fn();
const runMediaJobNext = vi.fn();
vi.mock('../../services/apiMediaJobs.js', () => ({
  listQueueMediaJobs: (...a) => listQueueMediaJobs(...a),
  runMediaJobNext: (...a) => runMediaJobNext(...a),
  listMediaHolds: vi.fn(async () => []),
  getMediaJob: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({})),
  getGpuQuietHours: vi.fn(async () => ({ reservation: { reserved: false } })),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));
vi.mock('../meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    emit: vi.fn(),
    on: (event, handler) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(handler);
    },
    off: (event, handler) => socketHandlers.get(event)?.delete(handler),
  },
}));
const emitSocket = (event, payload) => {
  for (const handler of socketHandlers.get(event) ?? []) handler(payload);
};

import MediaJobsQueue from './MediaJobsQueue';

const job = (id, status, position) => ({ id, kind: 'image', status, position, params: { prompt: `render ${id}` } });

beforeEach(() => {
  listQueueMediaJobs.mockReset();
  runMediaJobNext.mockReset().mockResolvedValue({ ok: true, moved: true, position: 2 });
  toast.success.mockClear();
  toast.error.mockClear();
});

describe('MediaJobsQueue — Run next', () => {
  it('offers Run next only on queued rows and shows the new order from the queue event', async () => {
    listQueueMediaJobs.mockResolvedValue([job('runningjob1', 'running', 1), job('queuedaaa1', 'queued', 2), job('queuedbbb2', 'queued', 3)]);
    render(<MediaJobsQueue kind="image" />);
    await screen.findByText(/queuedbbb/);
    const buttons = screen.getAllByRole('button', { name: /Run next/i });
    expect(buttons).toHaveLength(2);

    await userEvent.click(buttons[1]);
    expect(runMediaJobNext).toHaveBeenCalledWith('queuedbbb2', { silent: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Moved to the front of its lane'));

    listQueueMediaJobs.mockResolvedValue([job('runningjob1', 'running', 1), job('queuedbbb2', 'queued', 2), job('queuedaaa1', 'queued', 3)]);
    act(() => emitSocket('media-jobs:changed', {}));
    await waitFor(() => expect(screen.getByText(/#2 in queue/).closest('[id^="job-"]')).toHaveAttribute('id', 'job-queuedbbb2'));
  });

  it('reports the server refusal reason', async () => {
    listQueueMediaJobs.mockResolvedValue([job('queuedaaa1', 'queued', 1)]);
    runMediaJobNext.mockRejectedValue(new Error('This render continues from the previous shot, so its place in the sequence is fixed'));
    render(<MediaJobsQueue kind="image" />);
    await userEvent.click(await screen.findByRole('button', { name: /Run next/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/previous shot/)));
  });
});
