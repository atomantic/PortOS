import { beforeEach, expect, it, vi } from 'vitest';
import { writeFile, symlink, access } from 'node:fs/promises';
import { join } from 'node:path';
vi.mock('../dockerEngine.js', () => ({ resolveDockerEngine: vi.fn() }));
vi.mock('../../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn() }));
vi.mock('../../lib/ffmpeg.js', () => ({
  findFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg'), runFfmpegProcess: vi.fn(async () => ({ ok: true })),
  probeVideoDuration: vi.fn(async () => 10), probeVideoGeometry: vi.fn(async () => ({ width: 1280, height: 720, fps: 24 })), edgeFadeFilter: () => ',afade=t=in:d=0.1',
}));
const { resolveDockerEngine } = await import('../dockerEngine.js');
const { runStreamingCommand } = await import('../../lib/streamingSpawn.js');
const { runFfmpegProcess, probeVideoDuration } = await import('../../lib/ffmpeg.js');
const { normalizeComposition } = await import('./composition/composition.js');
const { musicVideoCompositionSchema } = await import('../../lib/musicVideo/musicVideoValidation.js');
const { prepareEidoverseRender, encodeEidoverseComposition } = await import('./eidoverseRender.js');
const project = { id: 'example', audioAnalysis: { durationSec: 10 }, scenes: [{ startSec: 2, endSec: 6 }],
  composition: { mode: 'eidoverse', eidoverseScene: { inlineScript: 'globalThis.setup = async () => {};', assets: { prop: 'eidoverse/assets/models/example.glb' } } } };
const GLOBAL_ARGS = ['--context', 'desktop-linux'];
const capture = vi.fn();
const readyEngine = () => ({ state: 'ready', ready: true, message: 'ready', engine: { label: 'Docker Desktop', context: 'desktop-linux' },
  cli: { bin: '/usr/bin/docker', globalArgs: GLOBAL_ARGS, env: { PINNED: '1' }, capture } });
const outputRoot = args => args.find(arg => arg.startsWith('type=bind,src=') && arg.endsWith('dst=/output')).split(',')[1].slice(4);
beforeEach(() => {
  vi.clearAllMocks();
  capture.mockResolvedValue({ success: true, stdout: `sha256:${'a'.repeat(64)}` });
  resolveDockerEngine.mockResolvedValue(readyEngine());
  probeVideoDuration.mockResolvedValue(10);
  runStreamingCommand.mockImplementation(async (bin, args) => { await writeFile(join(outputRoot(args), 'scene.mp4'), 'synthetic fixture'); return { success: true }; });
});
it('preserves the new source through schema validation, normalization and renderer switches; refuses path/URL/command overrides', () => {
  const stored = normalizeComposition(musicVideoCompositionSchema.parse(project.composition));
  expect(stored).toMatchObject(project.composition);
  expect(normalizeComposition({ ...stored, mode: 'code' }).eidoverseScene).toEqual(project.composition.eidoverseScene);
  for (const scene of [
    { inlineScript: 'x', assets: { prop: 'eidoverse/assets/../../private.json' } },
    { inlineScript: 'x', assets: { prop: 'https://example.com/model.glb' } },
    { inlineScript: 'x', outputVideo: '/tmp/other.mp4' },
    { inlineScript: 'x', script: '/tmp/other.js' },
  ]) expect(musicVideoCompositionSchema.safeParse({ mode: 'eidoverse', eidoverseScene: scene }).success).toBe(false);
});
it('renders in the isolated image, checks output and muxes only the matching master-song window', async () => {
  const plan = await prepareEidoverseRender(project);
  const result = await encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', outputPath: '/example/final.mp4', windowStart: 2, windowEnd: 6 });
  const args = runStreamingCommand.mock.calls[0][1];
  expect(args).toEqual(expect.arrayContaining(['--network=none', '--read-only', '--cap-drop=ALL', '--pull=never', '--user=1000:1000', '--cached-only', plan.imageId]));
  expect(args.some(arg => arg.includes('/example/song.wav'))).toBe(false);
  expect(args.some(arg => arg.includes('docker.sock'))).toBe(false);
  expect(runStreamingCommand.mock.calls[0][0]).toBe('/usr/bin/docker');
  expect(args.slice(0, 2)).toEqual(GLOBAL_ARGS);
  expect(runStreamingCommand.mock.calls[0][3].env).toEqual({ PINNED: '1' });
  expect(capture.mock.calls.at(-1)[0]).toEqual(['rm', '--force', expect.stringMatching(/^portos-mv-eido-/)]);
  expect(runFfmpegProcess.mock.calls[0][0].args).toEqual(expect.arrayContaining(['-ss', '2', '-t', '4', '-map', '1:a:0', '/example/song.wav']));
  expect(result).toMatchObject({ durationSec: 4, boundaryTimes: [0] });
  await expect(access(outputRoot(args))).rejects.toThrow();
});
it('mixes the sound bed and audio layers on song time before cutting the window, and keeps the bare mux without them', async () => {
  const plan = await prepareEidoverseRender(project);
  const soundBed = { path: '/example/bed.wav', volume: 0.5, layers: [{ assetPath: '/example/hit.wav', offsetSec: 0, startSec: 3, durationSec: 2, volume: 0.8 }] };
  await encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', soundBed, outputPath: '/example/final.mp4', windowStart: 2, windowEnd: 6 });
  const args = runFfmpegProcess.mock.calls[0][0].args;
  expect(args.filter((arg, index) => args[index - 1] === '-i').slice(1)).toEqual(['/example/song.wav', '/example/bed.wav', '/example/hit.wav']);
  expect(args).toEqual(expect.arrayContaining(['-map', '0:v:0', '-map', '[outa]', '-t', '4']));
  expect(args).not.toContain('-af');
  const graph = args[args.indexOf('-filter_complex') + 1];
  expect(graph).toContain('adelay=3000|3000');
  expect(graph).toMatch(/\[mixa\]atrim=start=2:end=6,asetpts=PTS-STARTPTS,apad=whole_dur=4\[outa\]$/);
  // The full-song final mixes the same inputs, window from 0.
  runFfmpegProcess.mockClear();
  await encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', soundBed, outputPath: '/example/final.mp4' });
  expect(runFfmpegProcess.mock.calls[0][0].args[runFfmpegProcess.mock.calls[0][0].args.indexOf('-filter_complex') + 1]).toContain('[mixa]atrim=start=0:end=10');
});
it('reports the resolver verdict, not the build-image text, when no engine is ready', async () => {
  for (const [state, message] of [['docker-stopped', 'Docker is installed but no local engine answered.'], ['docker-remote-refused', 'The Docker endpoint (remote) is not local.']]) {
    resolveDockerEngine.mockResolvedValue({ state, ready: false, message, engine: null, cli: null });
    const failure = await prepareEidoverseRender(project).catch(error => error);
    expect(failure).toMatchObject({ code: 'EIDOVERSE_RUNTIME_MISSING', message, context: { state } });
    expect(failure.message).not.toContain('Build the optional');
  }
  expect(capture).not.toHaveBeenCalled();
  expect(runStreamingCommand).not.toHaveBeenCalled();
});
it('asks for the image build only when a ready engine lacks it, naming the engine', async () => {
  capture.mockResolvedValue({ success: false, stdout: '' });
  await expect(prepareEidoverseRender(project)).rejects.toMatchObject({ code: 'EIDOVERSE_RUNTIME_MISSING', message: expect.stringMatching(/Build the optional.*Docker Desktop, context desktop-linux/) });
  expect(runStreamingCommand).not.toHaveBeenCalled();
});
it('stops and cleans the actual container on cancel without muxing a partial result', async () => {
  const plan = await prepareEidoverseRender(project);
  const controller = new AbortController();
  runStreamingCommand.mockImplementation(async (bin, args, hook, options) => {
    controller.abort();
    expect(options.isCancelled()).toBe(true);
    return { success: false, error: 'cancelled' };
  });
  await expect(encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', outputPath: '/example/final.mp4', signal: controller.signal })).rejects.toThrow();
  expect(capture.mock.calls.at(-1)[0][0]).toBe('rm');
  expect(runFfmpegProcess).not.toHaveBeenCalled();
});
it('rejects symlink or short output instead of marking an unusable film complete', async () => {
  const plan = await prepareEidoverseRender(project);
  runStreamingCommand.mockImplementation(async (bin, args) => { await symlink('/example/private', join(outputRoot(args), 'scene.mp4')); return { success: true }; });
  await expect(encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', outputPath: '/example/final.mp4' })).rejects.toMatchObject({ code: 'EIDOVERSE_OUTPUT_INVALID' });
  runStreamingCommand.mockImplementation(async (bin, args) => { await writeFile(join(outputRoot(args), 'scene.mp4'), 'short fixture'); return { success: true }; });
  probeVideoDuration.mockResolvedValue(1);
  await expect(encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', outputPath: '/example/final.mp4' })).rejects.toMatchObject({ code: 'EIDOVERSE_OUTPUT_INVALID' });
  expect(runFfmpegProcess).not.toHaveBeenCalled();
});

it('does not start the song mux when cancellation arrives during output probing', async () => {
  const plan = await prepareEidoverseRender(project);
  const controller = new AbortController();
  probeVideoDuration.mockImplementationOnce(async () => { controller.abort(); return 10; });
  await expect(encodeEidoverseComposition({ plan, project, audioPath: '/example/song.wav', outputPath: '/example/final.mp4', signal: controller.signal })).rejects.toThrow();
  expect(runFfmpegProcess).not.toHaveBeenCalled();
});
