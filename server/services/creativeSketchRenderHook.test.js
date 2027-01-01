import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const settle = vi.hoisted(() => vi.fn(async (id, patch) => ({ id, media_key: patch.mediaKey ?? null })));
const announceSet = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./creativeSketches/store.js', () => ({ settleSketch: settle }));
vi.mock('./creativeCommissions/surface.js', () => ({ surfaceCommissionSetFailed: announceSet }));

const { mediaJobEvents } = await import('./mediaJobQueue/index.js');
const { initCreativeSketchRenderHook, __testing } = await import('./creativeSketchRenderHook.js');

const params = { creativeSketch: { sketchId: 'sketch-1' } };

beforeEach(() => {
  settle.mockClear();
  announceSet.mockClear();
  initCreativeSketchRenderHook();
});
afterEach(() => __testing.reset());

it.each([
  ['an image', { kind: 'image', result: { filename: 'job-1.png' } }, 'image:job-1.png'],
  ['a clip', { kind: 'video', result: { filename: 'job-1.mp4' } }, 'video:job-1'],
  ['a hosted clip with its own history id', { kind: 'video', result: { generationId: 'gen-9' } }, 'video:gen-9'],
])('files %s on the sketch that asked for it', async (_name, job, mediaKey) => {
  mediaJobEvents.emit('completed', { id: 'job-1', params, ...job });
  mediaJobEvents.emit('completed', { id: 'job-2', params: {}, ...job });
  await __testing.settled();
  expect(settle).toHaveBeenCalledExactlyOnceWith('sketch-1', { status: 'ready', mediaKey });
});

it.each([
  ['failed', { error: 'The model ran out of memory' }, 'The model ran out of memory'],
  ['canceled', {}, 'The render was canceled.'],
  ['restartFailed', { error: 'interrupted by restart' }, 'interrupted by restart'],
])('records the reason when a render is %s', async (event, patch, failureReason) => {
  mediaJobEvents.emit(event, { id: 'job-1', kind: 'image', params, ...patch });
  await vi.waitFor(() => expect(settle).toHaveBeenCalledExactlyOnceWith('sketch-1', { status: 'failed', failureReason }));
  // A cancel, as a pause makes one, is the user's own doing.
  await new Promise(resolve => setImmediate(resolve));
  expect(announceSet.mock.calls).toEqual(event === 'canceled' ? [] : [[{ id: 'sketch-1', media_key: null }]]);
});
