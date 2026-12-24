import { describe, expect, it, vi, beforeEach, onTestFinished } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  queueOvernightRenders: vi.fn(async () => ({ batchId: 'b1', queued: [{ sceneId: 's1', modelId: 'ltx', jobId: 'j1' }], skipped: [] })),
  listOvernightRenders: vi.fn(async () => ({ batches: [] })),
  cancelOvernightRenders: vi.fn(async () => ({ canceled: 1 })),
}));
vi.mock('../../services/apiImageVideo.js', () => api);
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../ui/Toast');

const { default: OvernightRendersPanel, nextClockTime } = await import('./OvernightRendersPanel.jsx');

const project = { id: 'mv-1', scenes: [
  { sceneId: 's1', referenceImageId: 'a.png', startSec: 0, endSec: 4 },
  { sceneId: 's2', startSec: 4, endSec: 8 },
] };
const models = [{ id: 'ltx', name: 'LTX 2.5', runtime: 'ltx25' }, { id: 'wan', name: 'Wan', runtime: 'wan22' }];

beforeEach(() => vi.clearAllMocks());

describe('overnight renders panel', () => {
  it('offers only shots with a start frame and reference models, and queues the picked pairs with a run window', async () => {
    render(<OvernightRendersPanel project={project} models={models} />);
    expect(screen.queryByText('Wan')).toBeNull();
    fireEvent.click(screen.getByLabelText('Shot 1'));
    fireEvent.click(screen.getByLabelText('LTX 2.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Queue 1 render' }));
    await waitFor(() => expect(api.queueOvernightRenders).toHaveBeenCalled());
    const body = api.queueOvernightRenders.mock.calls[0][0];
    expect(body).toMatchObject({ projectId: 'mv-1', sceneIds: ['s1'], modelIds: ['ltx'] });
    expect(Date.parse(body.stopBy)).toBeGreaterThan(Date.parse(body.startAt));
  });

  // 23:30 is inside the default 23:00 to 07:00 window: waiting for the next 23:00 would lose the night.
  it.each([
    ['in the evening before it', [8, 20, 0], [8, 23, 0], [9, 7, 0]],
    ['late in the window', [8, 23, 30], null, [9, 7, 0]],
    ['after midnight', [9, 1, 0], null, [9, 7, 0]],
  ])('starts at the right moment when a batch is queued %s', async (_when, now, startAt, stopBy) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, ...now) });
    onTestFinished(() => vi.useRealTimers());
    render(<OvernightRendersPanel project={project} models={models} />);
    fireEvent.click(screen.getByLabelText('Shot 1'));
    fireEvent.click(screen.getByLabelText('LTX 2.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Queue 1 render' }));
    await waitFor(() => expect(api.queueOvernightRenders).toHaveBeenCalled());
    const body = api.queueOvernightRenders.mock.calls[0][0];
    expect([body.startAt, body.stopBy]).toEqual([startAt && new Date(2026, 10, ...startAt).toISOString(), new Date(2026, 10, ...stopBy).toISOString()].map((at) => at ?? undefined));
  });

  it('no longer counts or sends a picked shot that was deleted since', async () => {
    const both = { ...project, scenes: project.scenes.map((scene) => ({ ...scene, referenceImageId: 'a.png' })) };
    const { rerender } = render(<OvernightRendersPanel project={both} models={models} />);
    fireEvent.click(screen.getByLabelText('Shot 1'));
    fireEvent.click(screen.getByLabelText('Shot 2'));
    fireEvent.click(screen.getByLabelText('LTX 2.5'));
    expect(screen.getByRole('button', { name: 'Queue 2 renders' })).toBeEnabled();
    rerender(<OvernightRendersPanel project={{ ...both, scenes: [both.scenes[0]] }} models={models} />);
    fireEvent.click(screen.getByRole('button', { name: 'Queue 1 render' }));
    await waitFor(() => expect(api.queueOvernightRenders).toHaveBeenCalledWith(expect.objectContaining({ sceneIds: ['s1'] })));
  });

  it('takes the next time a clock time comes round', () => {
    const evening = new Date(2026, 10, 8, 20, 0);
    expect(nextClockTime('23:00', evening)).toEqual(new Date(2026, 10, 8, 23, 0));
    expect(nextClockTime('07:00', new Date(2026, 10, 8, 23, 0))).toEqual(new Date(2026, 10, 9, 7, 0));
  });
});
