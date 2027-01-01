import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), ready: vi.fn(async () => true) }));
vi.mock('../../lib/childProcess.js', async importOriginal => ({ ...await importOriginal(), spawn: mocks.spawn }));
vi.mock('./zonosInstall.js', () => ({
  zonosRoot: '/fixture', zonosPython: 'python', zonosScript: 'worker.py', zonosJob: { assertCanStart() {}, status: () => ({ busy: false }) },
  zonosModels: { small: { revision: 'small-revision' } }, zonosReady: mocks.ready,
}));
const { renderZonos } = await import('./zonosRuntime.js');
const worker = () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  mocks.spawn.mockReturnValueOnce(child);
  return child;
};
const result = (child, payload) => child.stdout.write(`RESULT:${JSON.stringify(payload)}\n`);
afterEach(() => { runShutdownHook('zonos:stop'); vi.clearAllMocks(); });

it('keeps the prompt and reference on stdin, validates the WAV and reuses a warm model', async () => {
  const child = worker();
  const wav = pcmToWavBuffer(new Float32Array(44100).fill(0.25), { sampleRate: 44100 });
  const input = { text: 'Come home.', instructions: 'Under your breath.', seed: 0, reference: 'reference.wav' };
  child.stdin.on('data', line => {
    expect(JSON.parse(line)).toEqual({ ...input, voice: 'jett', stream: false });
    result(child, { wav: wav.toString('base64') });
    result(child, { done: true });
  });
  for (let i = 0; i < 2; i++) {
    const take = await renderZonos('small', input);
    expect(take.wav.equals(wav)).toBe(true);
    expect(take.modelRevision).toBe('small-revision');
  }
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.spawn.mock.calls[0][2]).toMatchObject({ cwd: '/fixture', env: { PWD: '/fixture' } });
  expect(mocks.spawn.mock.calls[0][1]).toEqual(['-I', 'worker.py', 'small']);
});

it('stops a cancelled worker, refuses overlapping work and rejects bad audio on restart', async () => {
  const child = worker();
  const controller = new AbortController();
  const take = renderZonos('small', { text: 'Hello.', signal: controller.signal });
  await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0));
  await expect(renderZonos('small', { text: 'Busy' })).rejects.toThrow(/busy/);
  controller.abort();
  await expect(take).rejects.toThrow(/cancelled/);
  expect(child.kill).toHaveBeenCalledOnce();
  const next = worker();
  next.stdin.once('data', () => result(next, { wav: 'bad' }));
  await expect(renderZonos('small', { text: 'Again.' })).rejects.toThrow(/Invalid/);
  expect(next.kill).toHaveBeenCalledOnce();
});
