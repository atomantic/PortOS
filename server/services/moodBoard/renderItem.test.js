import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { claimItemRender, settleItemRender, updateItem } from './logic.js';

const store = {
  getBoard: vi.fn(),
  claimBoardItemRender: vi.fn(),
  settleBoardItemRender: vi.fn(),
  applyBoardItemRender: vi.fn(),
};
vi.mock('./db.js', () => store);
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordUpdated: vi.fn() }));
const collections = {
  findOrCreateMoodBoardCollection: vi.fn(async ({ boardId }) => ({ id: `mbc-${boardId}` })),
  bulkUpdateCollectionItems: vi.fn(async () => ({ added: 1 })),
};
vi.mock('../mediaCollections.js', () => collections);

const { renderBoardItem, __setDepsForTests } = await import('./renderItem.js');
const { mediaJobEvents } = await import('../mediaJobQueue/index.js');
const hook = await import('../moodBoardItemRenderHook.js');

const queuedAt = '2026-01-01T00:00:00.000Z';
const note = { id: 'n1', type: 'text', text: 'Palette: violet and cyan' };
const board = {
  id: 'mb-1',
  name: 'Neon Study',
  items: [note],
  style: { prompt: 'neon chiaroscuro', negativePrompt: 'text, logos' },
};

async function waitFor(predicate, { timeoutMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor: predicate never became true');
}

describe('renderBoardItem', () => {
  const enqueue = vi.fn();
  const emit = vi.fn();
  const imageParams = vi.fn(async (_settings, route, common) => ({ ...common, mode: route.mode || 'local' }));

  beforeEach(() => {
    vi.clearAllMocks();
    __setDepsForTests({ getSettings: async () => ({}), isJobLive: async () => false, enqueue, emit, imageParams });
    store.getBoard.mockResolvedValue(board);
    store.claimBoardItemRender.mockImplementation(async () => ({ ...note, render: { status: 'queued', jobId: null, queuedAt } }));
    store.settleBoardItemRender.mockImplementation(async (_b, _i, { jobId, status }) => ({ item: { ...note, render: { status, jobId } }, changed: true }));
  });

  it('queues the note words plus the board look, tagged for the completion hook', async () => {
    enqueue.mockResolvedValueOnce({ jobId: 'job-1' });
    const out = await renderBoardItem('mb-1', 'n1', { mode: 'codex' });
    const { params, kind } = enqueue.mock.calls[0][0];
    expect(kind).toBe('image');
    expect(params.prompt).toContain('Palette: violet and cyan');
    expect(params.prompt).toContain('neon chiaroscuro');
    expect(params).toMatchObject({ negativePrompt: 'text, logos', mode: 'codex', moodBoardRender: { boardId: 'mb-1', itemId: 'n1' } });
    expect(store.settleBoardItemRender).toHaveBeenCalledWith('mb-1', 'n1', { jobId: 'job-1', status: 'queued', queuedAt });
    expect(out).toMatchObject({ jobId: 'job-1', item: { render: { status: 'queued', jobId: 'job-1' } } });
    expect(emit).toHaveBeenCalledWith({ boardId: 'mb-1', itemId: 'n1', status: 'queued' });
  });

  it.each([
    ['failed', 'out of memory', 'out of memory'],
    ['canceled', null, 'The render was canceled'],
  ])('returns the terminal note when the job is %s before enqueue returns', async (status, error, reason) => {
    let saved = board;
    store.claimBoardItemRender.mockImplementationOnce(async (_boardId, itemId, options) => {
      const result = claimItemRender(saved, itemId, options);
      saved = result.board;
      return result.item;
    });
    store.settleBoardItemRender.mockImplementation(async (_boardId, itemId, patch) => {
      const result = settleItemRender(saved, itemId, patch);
      saved = result.board;
      return result;
    });
    enqueue.mockImplementationOnce(async ({ kind, params }) => {
      mediaJobEvents.emit(status, { id: 'early-job', kind, params, error });
      await vi.waitFor(() => expect(saved.items[0].render.status).toBe('failed'));
      saved = updateItem(saved, note.id, { text: 'Edited while enqueue was pending' }).board;
      return { jobId: 'early-job' };
    });
    hook.initMoodBoardItemRenderHook();
    try {
      const result = await renderBoardItem(board.id, note.id);
      expect(result).toMatchObject({
        jobId: 'early-job',
        item: { text: 'Edited while enqueue was pending', render: { status: 'failed', jobId: 'early-job', error: reason } },
      });
      expect(saved.items[0]).toEqual(result.item);
      expect(emit).toHaveBeenCalledExactlyOnceWith({ boardId: board.id, itemId: note.id, status: 'failed', error: reason });
    } finally {
      hook.__testing.reset();
    }
  });

  // Uniquely catches the board look reaching the model unlisted, or a long note cut (#11317).
  it('sends a long note whole and lists the blocks PortOS adds', async () => {
    const long = 'x'.repeat(9000);
    store.claimBoardItemRender.mockImplementationOnce(async () => ({ ...note, text: long, render: { status: 'queued', jobId: null, queuedAt } }));
    enqueue.mockResolvedValueOnce({ jobId: 'job-2' });
    await renderBoardItem('mb-1', 'n1');
    const { params } = enqueue.mock.calls[0][0];
    expect(params.prompt).toBe(`Mood board reference image: ${long}\n\nVisual style (aesthetic only; keep the subject above, do not copy any subject or scene described here): neon chiaroscuro`);
    expect(params.promptAdditions.map((item) => item.label)).toEqual(['Mood board reference', 'Board style', 'Board avoid (negative prompt)']);
  });

  it('marks the note failed instead of leaving it rendering when the backend refuses', async () => {
    imageParams.mockRejectedValueOnce(new Error('The external image backend cannot render board notes'));
    await expect(renderBoardItem('mb-1', 'n1')).rejects.toThrow('cannot render board notes');
    expect(enqueue).not.toHaveBeenCalled();
    expect(store.settleBoardItemRender).toHaveBeenCalledWith('mb-1', 'n1', expect.objectContaining({ jobId: null, status: 'failed' }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'n1', status: 'failed' }));
  });

  it('lets a new render replace one whose job is no longer live', async () => {
    store.getBoard.mockResolvedValueOnce({ ...board, items: [{ ...note, render: { status: 'queued', jobId: 'old' } }] });
    __setDepsForTests({ isJobLive: async () => false });
    enqueue.mockResolvedValueOnce({ jobId: 'job-2' });
    await renderBoardItem('mb-1', 'n1');
    expect(store.claimBoardItemRender.mock.calls[0][2].isLive('old')).toBe(false);
    // A job id settled by a concurrent request after the read counts as busy.
    expect(store.claimBoardItemRender.mock.calls[0][2].isLive('concurrent')).toBe(true);
  });
});

describe('moodBoardItemRenderHook', () => {
  const job = (params, extra = {}) => ({
    id: 'job-1', kind: 'image', params, queuedAt: '2026-01-01T00:00:00.000Z', result: { filename: 'job-1.png' }, ...extra,
  });
  const tag = { boardId: 'mb-1', itemId: 'n1' };

  beforeEach(() => {
    vi.clearAllMocks();
    __setDepsForTests({ emit: vi.fn() });
    hook.__testing.reset();
    hook.initMoodBoardItemRenderHook();
  });
  afterEach(() => hook.__testing.reset());

  it('turns the tagged note into its rendered image and ignores other jobs', async () => {
    store.applyBoardItemRender.mockResolvedValueOnce({ id: 'n1', type: 'image', mediaKey: 'image:job-1.png' });
    mediaJobEvents.emit('completed', job({ prompt: 'unrelated' }));
    mediaJobEvents.emit('completed', job({ prompt: 'the prompt', moodBoardRender: tag }));
    await waitFor(() => store.applyBoardItemRender.mock.calls.length > 0);
    expect(store.applyBoardItemRender).toHaveBeenCalledTimes(1);
    expect(store.applyBoardItemRender).toHaveBeenCalledWith('mb-1', 'n1', { jobId: 'job-1', filename: 'job-1.png', prompt: 'the prompt' });
    await waitFor(() => collections.bulkUpdateCollectionItems.mock.calls.length > 0);
    expect(collections.findOrCreateMoodBoardCollection).toHaveBeenCalledWith({ boardId: 'mb-1', boardName: board.name });
    expect(collections.bulkUpdateCollectionItems).toHaveBeenCalledWith('mbc-mb-1', { add: [{ kind: 'image', ref: 'job-1.png' }] });
  });

  it('returns the note to text with the reason when the job fails or is canceled', async () => {
    store.settleBoardItemRender.mockResolvedValue({ item: { id: 'n1' }, changed: true });
    mediaJobEvents.emit('failed', job({ moodBoardRender: tag }, { error: 'out of memory' }));
    mediaJobEvents.emit('canceled', job({ moodBoardRender: tag }, { id: 'job-2' }));
    await waitFor(() => store.settleBoardItemRender.mock.calls.length === 2);
    expect(store.settleBoardItemRender).toHaveBeenNthCalledWith(1, 'mb-1', 'n1', { jobId: 'job-1', status: 'failed', error: 'out of memory' });
    expect(store.settleBoardItemRender).toHaveBeenNthCalledWith(2, 'mb-1', 'n1', { jobId: 'job-2', status: 'failed', error: 'The render was canceled' });
  });
});
