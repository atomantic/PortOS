import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ setup: vi.fn(), emit: vi.fn(), record: vi.fn(), changed: vi.fn() }));
vi.mock('./superColliderRuntime.js', () => ({ setupSuperColliderRuntime: mocks.setup }));
vi.mock('./socketIo.js', () => ({ emitToOperatorsOn: mocks.emit }));
vi.mock('./softwareHistory.js', () => ({ recordSoftwareMaintenance: mocks.record }));
vi.mock('./runtimeUpdateEvents.js', () => ({ runtimeUpdateEvents: { emit: mocks.changed } }));

const { startSuperColliderRebuild, superColliderJobs } = await import('./superColliderRebuild.js');
const frames = () => mocks.emit.mock.calls.filter(([, event]) => event === 'software:supercollider').map(([, , frame]) => frame);

beforeEach(() => vi.clearAllMocks());

it('streams build steps, not compiler output, then re-checks the alert', async () => {
  const setup = Promise.withResolvers();
  mocks.setup.mockImplementation(({ onLine }) => {
    onLine('#7 [build 3/5] RUN cmake --build /build');
    onLine('#7 412.3 [ 61%] Building CXX object BinaryOpUGens.cpp.o');
    return setup.promise;
  });
  const { jobId } = startSuperColliderRebuild({ io: null });
  expect(() => startSuperColliderRebuild({ io: null })).toThrow('already running');
  setup.resolve({ outcome: 'ready', status: { runtime: { version: '3.14.1-portos.4' } } });
  await vi.waitFor(() => expect(mocks.changed).toHaveBeenCalledWith('changed'));
  expect(frames().map(({ event, message }) => [event, message])).toEqual([
    ['progress', expect.stringContaining('10–30 minutes')],
    ['progress', '#7 [build 3/5] RUN cmake --build /build'],
    ['complete', 'SuperCollider runtime 3.14.1-portos.4 is ready.'],
  ]);
  expect(frames().every((frame) => frame.jobId === jobId && frame.kind === 'supercollider-rebuild')).toBe(true);
  expect(superColliderJobs.status().job).toBeNull();
});

it('reports why a rebuild failed', async () => {
  mocks.setup.mockResolvedValue({ outcome: 'docker-unavailable', error: null, status: { message: 'Docker is not running.' } });
  startSuperColliderRebuild({ io: null });
  await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ event: 'error', message: 'Docker is not running.' }));
});
