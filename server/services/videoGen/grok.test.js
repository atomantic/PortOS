import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { pinPlatform } from '../../lib/testHelper.js';

import { mkdir, writeFile, rm, readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { ChildProcess } from '../../lib/childProcess.js';

// Spawn mock: capture calls and their staged prompt; drive stdout/stderr.
const spawnCalls = [];
const makeFakeChild = () => {
  const child = new EventEmitter();
  // killProcessTree tells a spawned child from a node-pty session by
  // `instanceof ChildProcess` (a pty takes a different kill shape), so the fake
  // has to carry the prototype the way a real spawn() result does.
  Object.setPrototypeOf(child, ChildProcess.prototype);
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { written: '', on: vi.fn(), write: vi.fn(function (s) { child.stdin.written += s; }), end: vi.fn() };
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
};
vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { readFileSync } = await import('node:fs');
  return {
    ...actual,
    spawn: vi.fn((bin, args, options) => {
      const child = makeFakeChild();
      // Read the staged prompt at spawn, before the per-job directory is removed.
      let promptFromFile = null;
      const pfIdx = args?.indexOf?.('--prompt-file');
      const pfPath = pfIdx >= 0 ? args[pfIdx + 1] : null;
      if (pfPath && pfPath !== '/dev/stdin') {
        try { promptFromFile = readFileSync(pfPath, 'utf8'); } catch { promptFromFile = null; }
      }
      const jobId = options?.cwd ? basename(options.cwd).replace(/^portos-grok-video-/, '') : null;
      spawnCalls.push({ bin, args, child, promptFromFile, jobId, cwd: options.cwd });
      return child;
    }),
  };
});

// Test-root PATHS so the harvest move + history file land somewhere we can
// read back (mirrors imageGen/grok.test.js).
const TEST_ROOT = join(tmpdir(), `portos-grok-video-test-${process.pid}-${Date.now()}`);
const FAKE_VIDEOS_DIR = join(TEST_ROOT, 'data-videos');
const FAKE_DATA_DIR = join(TEST_ROOT, 'data');
const SOURCE_FRAME = join(TEST_ROOT, 'frame.png');
const fixture = vi.hoisted(() => ({ admission: null }));
vi.mock('../../lib/maintenanceAdmission.js', async importOriginal => ({
  ...await importOriginal(),
  maintenance: new Proxy({}, { get: (_target, property) => fixture.admission[property] }),
}));
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  actual.PATHS.videos = FAKE_VIDEOS_DIR;
  actual.PATHS.images = join(TEST_ROOT, 'data-images');
  actual.PATHS.data = FAKE_DATA_DIR;
  actual.PATHS.videoThumbnails = join(TEST_ROOT, 'thumbnails');
  return {
    ...actual,
    ensureDir: vi.fn(async (dir) => mkdir(dir, { recursive: true })),
    rmGuarded: vi.fn(actual.rmGuarded),
    unlinkGuarded: vi.fn(actual.unlinkGuarded),
  };
});

// finalizeGeneratedVideo shells out to ffmpeg (faststart + thumbnail) — stub
// the ffmpeg layer so the shared finalizer's history/SSE/event flow still
// runs for real against fake MP4 bytes.
vi.mock('../../lib/ffmpeg.js', async () => {
  const actual = await vi.importActual('../../lib/ffmpeg.js');
  return {
    ...actual,
    optimizeForStreaming: vi.fn(async () => {}),
    generateThumbnail: vi.fn(async (_p, jobId) => `${jobId}.jpg`),
    probeVideoDuration: vi.fn(async () => null),
    probeVideoStreamInfo: vi.fn(async () => ({ width: null, height: null, fps: null, frameCount: null })),
  };
});

const { recordGrokVideoUsage } = vi.hoisted(() => ({ recordGrokVideoUsage: vi.fn(async () => {}) }));
vi.mock('../grokMediaUsage.js', () => ({ recordGrokVideoUsage }));

// The CLI probe is mocked: tests choose the tool catalog and never depend on a local grok binary.
const catalogProbe = vi.hoisted(() => ({ detect: vi.fn(), version: vi.fn() }));
vi.mock('../../lib/bufferedSpawn.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    bufferedSpawn: vi.fn(async (bin, args, options) => args.includes('inspect') ? ({
      success: true, stderr: '',
      stdout: JSON.stringify({ grokVersion: catalogProbe.version(), cwd: options.cwd, projectRoot: null, hooks: [], mcpServers: [], plugins: [], lspServers: [] }),
    }) : actual.bufferedSpawn(bin, args, options)),
  };
});
vi.mock('../imageGen/grokCatalog.js', async (importOriginal) => ({ ...await importOriginal(), detectGrokCatalog: catalogProbe.detect }));
const { GROK_CATALOGS } = await import('../imageGen/grokCatalog.js');

const grok = await import('./grok.js');
const { videoGenEvents } = await import('./events.js');
const { loadHistory } = await import('./history.js');
const { createMaintenanceAdmission } = await import('../../lib/maintenanceAdmission.js');
const { rmGuarded, unlinkGuarded } = await import('../../lib/fileUtils.js');
const realFiles = await vi.importActual('../../lib/fileUtils.js');
const { probeVideoDuration, probeVideoStreamInfo } = await import('../../lib/ffmpeg.js');

const flush = () => new Promise((r) => setImmediate(r));
const scratchDirFor = (jobId) => join(tmpdir(), `portos-grok-video-${jobId}`);
const stagingPathFor = (jobId) => join(scratchDirFor(jobId), 'output.mp4');
// Read the prompt captured from the scoped file at spawn.
const promptOf = (i = 0) => spawnCalls[i].promptFromFile ?? spawnCalls[i].child.stdin.written;
const rulesOf = (args, flag) => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);
const closeChild = async (i = 0, code = 1) => {
  const terminal = new Promise(resolve => {
    const finish = payload => {
      if (payload.generationId !== spawnCalls[i].jobId) return;
      videoGenEvents.off('failed', finish);
      videoGenEvents.off('completed', finish);
      resolve();
    };
    videoGenEvents.on('failed', finish);
    videoGenEvents.on('completed', finish);
  });
  spawnCalls[i].child.exitCode = code;
  spawnCalls[i].child.emit('close', code, null);
  await terminal;
};
// Minimal valid MP4 header: size box + `ftyp` at offset 4.
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
  Buffer.from('isommp42-fake-payload'),
]);

beforeEach(async () => {
  vi.stubEnv('GROK_HOME', TEST_ROOT);
  spawnCalls.length = 0;
  catalogProbe.detect.mockReset().mockResolvedValue(GROK_CATALOGS.unified);
  catalogProbe.version.mockReset();
  videoGenEvents.removeAllListeners();
  grok._internals.setHarvestTimeoutForTests(10);
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
  await mkdir(FAKE_DATA_DIR, { recursive: true });
  await writeFile(SOURCE_FRAME, 'synthetic source frame');
  fixture.admission = createMaintenanceAdmission(FAKE_DATA_DIR);
  rmGuarded.mockReset().mockImplementation(realFiles.rmGuarded);
  unlinkGuarded.mockReset().mockImplementation(realFiles.unlinkGuarded);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  grok._internals.setHarvestTimeoutForTests();
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
});

describe('videoGen/grok — unified CLI tool catalog (#21493)', () => {
  beforeEach(() => { catalogProbe.detect.mockResolvedValue(GROK_CATALOGS.unified); });

  it.each([
    ['Could not read /private/input.png. No video was generated.', 'could not read the source frame', 1],
    ['Failed to save generated video: permission denied /private/output.mp4', 'could not save the clip', 0],
  ])('explains restricted tool failure without exposing paths (%s)', async (reason, expected, code) => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    grok._internals.setHarvestTimeoutForTests(1);
    await grok.generateVideo({ prompt: 'slow pan', mindResearch: true, sourceImagePath: SOURCE_FRAME });
    const { child, args } = spawnCalls[0];
    expect(args[args.indexOf('--output-format') + 1]).toBe('streaming-json');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    const event = { type: 'tool_call_update', status: 'failed', content: [{ content: { text: reason } }] };
    child.stdout.emit('data', Buffer.from(`truncated\n${JSON.stringify(event)}\n{"type":"end"}\n`));
    if (code) child.stderr.emit('data', Buffer.from('Max turns reached /private/input.png\n'));
    await closeChild(0, code);
    const error = failed.mock.calls[0][0].error;
    expect(error).toContain(expected);
    expect(error).not.toContain('/private/');
    if (code) expect(error).toContain('Max turns reached');
  });

  it.each([
    ['2.0.21', 'image_to_video', {}, /image-to-video clip. No generation was submitted/],
    ['2.0.25', 'image_to_video', {}, /Grok 2\.0\.25 on macOS cannot save a restricted image-to-video clip. No generation was submitted/],
    ['2.0.21', 'reference_to_video', { castReferences: [{ path: 'CAST', label: 'Example Cast' }] }, /cast-reference video.*No generation was submitted/],
  ])('preflights restricted macOS output on %s with %s before a paid run', async (version, _tool, extra, message) => {
    const restore = pinPlatform('darwin');
    try {
      const cast = join(TEST_ROOT, 'cast.png');
      await writeFile(cast, 'synthetic cast');
      const input = { prompt: 'slow pan', sourceImagePath: SOURCE_FRAME, mindResearch: true, jobId: `mac-${version}-${_tool}` };
      if (extra.castReferences) input.castReferences = [{ path: cast, label: 'Example Cast' }];
      catalogProbe.version.mockReturnValue(version);
      const refused = grok.generateVideo(input);
      await expect(refused).rejects.toMatchObject({ code: 'GROK_MEDIA_OUTPUT_UNAVAILABLE', status: 503 });
      await expect(refused).rejects.toThrow(message);
      await expect(refused).rejects.not.toThrow(/Update Grok/);
      await expect(refused).rejects.not.toThrow(TEST_ROOT);
      expect(spawnCalls).toHaveLength(0);
      expect(existsSync(scratchDirFor(input.jobId))).toBe(false);
    } finally {
      restore();
    }
  });

  it('refuses the restricted text-to-video chain before starting either media tool', async () => {
    const restore = pinPlatform('darwin');
    try {
      catalogProbe.version.mockReturnValue('2.0.21');
      const input = { prompt: 'slow pan', mindResearch: true, jobId: 'blocked-text-chain' };
      const refused = grok.generateVideo(input);
      await expect(refused).rejects.toMatchObject({ code: 'GROK_MEDIA_OUTPUT_UNAVAILABLE' });
      await expect(refused).rejects.toThrow(/No generation was submitted/);
      expect(spawnCalls).toHaveLength(0);
      expect(existsSync(scratchDirFor(input.jobId))).toBe(false);
    } finally {
      restore();
    }
  });

  it('keeps ordinary renders, other builds and other tools running on macOS', async () => {
    const restore = pinPlatform('darwin');
    try {
      const cast = join(TEST_ROOT, 'cast.png');
      await writeFile(cast, 'synthetic cast');
      const input = { prompt: 'slow pan', sourceImagePath: SOURCE_FRAME, mindResearch: true };
      const withCast = { ...input, castReferences: [{ path: cast, label: 'Example Cast' }] };
      catalogProbe.version.mockReturnValue('2.0.21');
      await grok.generateVideo({ ...input, mindResearch: false });
      expect(spawnCalls[0].args.slice(0, 2)).toEqual(['--sandbox', 'disabled']);
      await closeChild(0, 1);
      // 2.0.25 reference_to_video is not a reproduced failure.
      catalogProbe.version.mockReturnValue('2.0.25');
      await grok.generateVideo(withCast);
      expect(spawnCalls[1].args).toContain('dontAsk');
      await closeChild(1, 1);
      catalogProbe.version.mockReturnValue('2.0.22');
      await grok.generateVideo(input);
      expect(spawnCalls[2].args).toContain('dontAsk');
      await closeChild(2, 1);
      expect(spawnCalls).toHaveLength(3);
    } finally {
      restore();
    }
  });

  it.each(['linux', 'win32'])('does not preflight 2.0.25 image-to-video on %s', async (platform) => {
    const restore = pinPlatform(platform);
    try {
      catalogProbe.version.mockReturnValue('2.0.25');
      await grok.generateVideo({ prompt: 'slow pan', sourceImagePath: SOURCE_FRAME, mindResearch: true });
      expect(spawnCalls[0].args).toContain('dontAsk');
      await closeChild(0, 1);
    } finally {
      restore();
    }
  });

  it('keeps a native save denial actionable when another tool call and a turn limit follow', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    grok._internals.setHarvestTimeoutForTests(1);
    await grok.generateVideo({ prompt: 'slow pan', mindResearch: true, sourceImagePath: SOURCE_FRAME });
    const { child } = spawnCalls[0];
    const denied = { type: 'tool_call_update', status: 'failed', content: [{ content: { text: 'Failed to save generated video: permission denied /private/out.mp4' } }] };
    child.stdout.emit('data', Buffer.from(`${JSON.stringify(denied)}\n${JSON.stringify({ type: 'tool_call', name: 'image_to_video' })}\n`));
    child.stderr.emit('data', Buffer.from('Max turns reached /private/input.png\n'));
    await closeChild(0, 1);
    const error = failed.mock.calls[0][0].error;
    expect(error).toContain('could not save the clip');
    expect(error).toContain('check usage and history');
    expect(error).toContain('Max turns reached');
    expect(error).not.toMatch(/\/private\/|Update Grok/);
  });

  it('stops the CLI at a native save denial before another turn can regenerate', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    grok._internals.setHarvestTimeoutForTests(1);
    await grok.generateVideo({ prompt: 'slow pan', mindResearch: true, sourceImagePath: SOURCE_FRAME });
    const { child } = spawnCalls[0];
    const progress = { type: 'tool_call_update', status: 'in_progress', content: [{ content: { text: 'rendering' } }] };
    child.stdout.emit('data', Buffer.from(`${JSON.stringify(progress)}\n`));
    expect(child.kill).not.toHaveBeenCalled();
    const denied = JSON.stringify({ type: 'tool_call_update', status: 'failed', content: [{ content: { text: 'Failed to save generated video: permission denied /private/out.mp4' } }] });
    // The denial arrives split across chunks; it counts only once the line completes.
    child.stdout.emit('data', Buffer.from(denied.slice(0, 40)));
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit('data', Buffer.from(`${denied.slice(40)}\n`));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.stdout.emit('data', Buffer.from(`${denied}\n`));
    expect(child.kill.mock.calls.filter(([signal]) => signal === 'SIGTERM')).toHaveLength(1);
    await closeChild(0, 1);
    const error = failed.mock.calls[0][0].error;
    expect(error).toContain('could not save the clip');
    expect(error).not.toMatch(/\/private\/|canceled/i);
  });

  // Mind research drafts are the only restricted renders (#23709).
  it('lets a restricted image-to-video render read only its staged first frame', async () => {
    const cast = join(TEST_ROOT, 'cast.png');
    await writeFile(cast, 'synthetic cast');
    const job = await grok.generateVideo({
      prompt: 'slow pan', sourceImagePath: SOURCE_FRAME, duration: 10, mindResearch: true,
      castReferences: [{ path: cast, label: 'Example Cast' }],
    });
    const { args } = spawnCalls[0];
    const workspace = await realpath(scratchDirFor(job.jobId));
    expect(args.slice(0, 2)).toEqual(['--sandbox', expect.stringMatching(/^portos-media-/)]);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(rulesOf(args, '--allow')).toEqual([
      'Edit',
      'Read(./input-1.png)', 'Read(./input-2.png)',
      `Read(${join(workspace, 'input-1.png')})`, `Read(${join(workspace, 'input-2.png')})`,
    ]);
    // No blanket Read deny: a deny beats every allow, and it refused the staged frame.
    expect(rulesOf(args, '--deny')).toEqual(['Bash', 'Grep', 'WebFetch', 'WebSearch', 'MCPTool']);
    // The gallery originals, the workspace config and anything else stay ungranted.
    expect(args.join('\n')).not.toContain(TEST_ROOT);
    expect(promptOf()).toContain('first_frame to input-1.png');
    await closeChild();
  });

  it('grants a text-mode chain only its own session images', async () => {
    await grok.generateVideo({ prompt: 'a fox running', mindResearch: true });
    const reads = rulesOf(spawnCalls[0].args, '--allow').filter(rule => rule.startsWith('Read('));
    expect(reads).toEqual([expect.stringMatching(/[\\/]sessions[\\/][^\\/]+[\\/][0-9a-f-]{36}\/images\/\*\)$/)]);
    expect(reads[0]).toContain(await realpath(TEST_ROOT));
    await closeChild();
  });

  it('runs an ordinary render, whoever submitted it, on the coding runner without read grants', async () => {
    await grok.generateVideo({ prompt: 'slow pan', sourceImagePath: SOURCE_FRAME });
    const { args } = spawnCalls[0];
    expect(args.slice(0, 2)).toEqual(['--sandbox', 'disabled']);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(rulesOf(args, '--allow')).toEqual(['Edit']);
    expect(rulesOf(args, '--deny')).toEqual(['WebFetch', 'WebSearch', 'MCPTool']);
    await closeChild();
  });

  it('refuses a restricted render on a 1.x CLI before submitting, and runs an ordinary one', async () => {
    catalogProbe.detect.mockResolvedValue(GROK_CATALOGS.legacy);
    const refused = grok.generateVideo({ prompt: 'slow pan', sourceImagePath: SOURCE_FRAME, mindResearch: true, jobId: 'legacy-restricted' });
    await expect(refused).rejects.toMatchObject({ code: 'GROK_MEDIA_TOOL_APPROVAL_UNAVAILABLE', status: 503 });
    await expect(refused).rejects.toThrow(/No unrestricted fallback was used/);
    await expect(refused).rejects.not.toThrow(TEST_ROOT);
    expect(spawnCalls).toHaveLength(0);
    expect(existsSync(scratchDirFor('legacy-restricted'))).toBe(false);
    await grok.generateVideo({ prompt: 'slow pan', sourceImagePath: SOURCE_FRAME });
    expect(spawnCalls).toHaveLength(1);
    await closeChild();
  });

  it('refuses a restricted 1.x text-to-video chain, whose image_to_video step needs approval', async () => {
    catalogProbe.detect.mockResolvedValue(GROK_CATALOGS.legacy);
    await expect(grok.generateVideo({ prompt: 'a fox running', mindResearch: true })).rejects.toMatchObject({ code: 'GROK_MEDIA_TOOL_APPROVAL_UNAVAILABLE' });
    expect(spawnCalls).toHaveLength(0);
  });

  it('ignores a failed attempt when the last tool succeeded', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    await grok.generateVideo({ prompt: 'slow pan', sourceImagePath: SOURCE_FRAME });
    const { child } = spawnCalls[0];
    const failure = { type: 'tool_call_update', status: 'failed', content: [{ content: { text: 'Failed to save generated video: permission denied' } }] };
    child.stdout.emit('data', Buffer.from(`${JSON.stringify(failure)}\n{"type":"tool_call_update","status":"completed"}\n`));
    child.stderr.emit('data', Buffer.from('Max turns reached\n'));
    await closeChild();
    expect(failed.mock.calls[0][0].error).not.toContain('could not save');
  });

  it('builds the storyboard first frame with GenerateImage reference_image_paths, never image_edit', async () => {
    const panel = join(TEST_ROOT, 'panel.png');
    const cast = join(TEST_ROOT, 'cast.png');
    await writeFile(panel, 'synthetic storyboard');
    await writeFile(cast, 'synthetic cast');
    await grok.generateVideo({ prompt: 'she laces her skates', guidanceImagePath: panel, referenceImagePaths: [cast] });
    const prompt = promptOf();
    expect(prompt).toContain('GenerateImage tool to generate one photographic first frame');
    expect(prompt).toContain('`reference_image_paths` array');
    expect(prompt).not.toContain('image_edit');
    expect(prompt).not.toContain('image_gen');
    await closeChild();
  });

  it('generates the text-mode base image with GenerateImage and maps unsupported ratios', async () => {
    await grok.generateVideo({ prompt: 'a fox running', mindResearch: true, aspectRatio: '3:2' });
    const { args } = spawnCalls[0];
    expect(args[args.indexOf('--tools') + 1]).toBe('GenerateImage,image_to_video');
    expect(args[args.indexOf('--allow') + 1]).toBe('Edit');
    const prompt = promptOf();
    expect(prompt).toContain('GenerateImage tool to generate one base image');
    expect(prompt).toContain('aspect_ratio "4:3"');
    expect(prompt).not.toMatch(/"(3:2|2:3)"/);
    await closeChild();
  });

  it('fails fast without spawning when the CLI version cannot be identified', async () => {
    catalogProbe.detect.mockRejectedValue(Object.assign(new Error('Could not identify the Grok CLI version'), { code: 'GROK_CLI_UNIDENTIFIED' }));
    await expect(grok.generateVideo({ prompt: 'a fox running' })).rejects.toMatchObject({ code: 'GROK_CLI_UNIDENTIFIED' });
    expect(spawnCalls).toHaveLength(0);
  });
});

describe('videoGen/grok — generateVideo', () => {
  it('uses coding tools for an ordinary video render', async () => {
    await grok.generateVideo({ prompt: 'a fox' });
    const { args } = spawnCalls[0];
    expect(args.slice(0, 2)).toEqual(['--sandbox', 'disabled']);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    const tools = args[args.indexOf('--tools') + 1].split(',');
    // The displayed name `run_terminal_command` would void the whole allowlist (#25656).
    expect(tools).toContain('run_terminal_cmd');
    expect(tools).not.toContain('run_terminal_command');
    expect(tools).not.toContain('use_tool');
    expect(tools).not.toContain('task');
    await closeChild();
  });

  it('spawns grok headlessly and prompts the image-first flow for text mode', async () => {
    const job = await grok.generateVideo({ prompt: 'a fox running', mindResearch: true });
    expect(job.mode).toBe('grok');
    expect(job.filename).toMatch(/^[0-9a-f-]{36}\.mp4$/);
    expect(job.status).toBe('running');
    const { bin, args } = spawnCalls[0];
    expect(bin).toBe('grok');
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk', '--tools', 'GenerateImage,image_to_video', '--sandbox']));
    expect(args).not.toContain('bypassPermissions');
    expect(args[args.indexOf('--allow') + 1]).toBe('Edit');
    expect(args.flatMap((arg, i) => arg === '--deny' ? [args[i + 1]] : [])).not.toContain('Edit');
    expect(args[args.indexOf('--disallowed-tools') + 1].split(',')).toEqual(
      expect.arrayContaining(['run_terminal_command', 'read_file', 'write', 'search_replace', 'use_tool']),
    );
    const prompt = promptOf();
    // Image-first: base image via GenerateImage, then image_to_video.
    expect(prompt).toContain('GenerateImage');
    expect(prompt).toContain('image_to_video');
    expect(prompt).toContain('a fox running');
    expect(prompt).toContain('keep the native image tool result');
    expect(prompt).toContain('give it output.mp4');
    expect(prompt).not.toContain(scratchDirFor(job.jobId));
    // Default duration is the shortest supported clip.
    expect(prompt).toContain('6 seconds');
    await closeChild();
  });

  it('skips the base-image step when a source image is supplied', async () => {
    await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME, duration: 10 });
    const prompt = promptOf();
    expect(prompt).not.toContain('image_gen');
    expect(prompt).toContain('image_to_video');
    expect(prompt).toContain('source image at input-1.png');
    expect(prompt).not.toContain(TEST_ROOT);
    expect(prompt).toContain('10 seconds');
    await closeChild();
  });

  it('pins the still as first_frame and sends the cast sheets to reference_to_video', async () => {
    const started = vi.fn();
    videoGenEvents.on('started', started);
    const lead = join(TEST_ROOT, 'lead.png');
    const guest = join(TEST_ROOT, 'guest.jpg');
    await writeFile(lead, 'synthetic lead sheet');
    await writeFile(guest, 'synthetic guest sheet');
    await grok.generateVideo({
      prompt: 'a subject steps into view', sourceImagePath: SOURCE_FRAME, width: 1280, height: 720,
      castReferences: [{ path: lead, label: 'Lead — character sheet' }, { path: guest, label: 'Guest · alternate look' }],
    });
    const prompt = promptOf();
    expect(prompt).toContain('reference_to_video tool (not image_to_video)');
    expect(prompt).toContain('Set first_frame to input-1.png');
    expect(prompt).toContain('in this order: input-2.png, input-3.jpg');
    // With first_frame set, the first images entry is <IMAGE_1>.
    expect(prompt).toContain('<IMAGE_1> shows how Lead looks; <IMAGE_2> shows how Guest looks.');
    expect(prompt).toContain('a subject steps into view');
    expect(prompt).toContain('Call reference_to_video with resolution_name "720p"');
    expect(prompt).toContain('aspect_ratio "16:9"');
    expect(prompt).not.toContain(TEST_ROOT);
    expect(prompt).not.toContain(spawnCalls[0].cwd);
    expect(await Promise.all(['input-1.png', 'input-2.png', 'input-3.jpg'].map(name =>
      readFile(join(spawnCalls[0].cwd, name), 'utf8')))).toEqual([
      'synthetic source frame', 'synthetic lead sheet', 'synthetic guest sheet',
    ]);
    expect(started).toHaveBeenCalledWith(expect.objectContaining({
      castReferenceFiles: ['lead.png', 'guest.jpg'], sentPrompt: prompt,
    }));
    await closeChild();
  });

  it.each(['fails', 'is canceled'])('removes the staged source and every staged reference image when the render %s', async (outcome) => {
    const paths = ['source.png', 'ref-1.png', 'ref-2.png'].map((name) => join(TEST_ROOT, name));
    await Promise.all(paths.map((path) => writeFile(path, 'synthetic image')));
    const [source, ...references] = paths;
    const { jobId } = await grok.generateVideo({
      prompt: 'a subject steps into view', sourceImagePath: source, uploadedTempPath: source, uploadedTempPaths: references,
      castReferences: [{ path: references[0], label: 'First — front' }, { path: references[1], label: 'Second' }],
    });
    expect(promptOf()).toContain('reference_to_video');
    if (outcome === 'is canceled') expect(grok.cancel(jobId)).toBe(true);
    await closeChild();
    await vi.waitFor(() => expect(paths.map((path) => existsSync(path))).toEqual([false, false, false]));
  });

  it('sends a layout-only start frame as the first image so its people can take the cast likeness', () => {
    const { fullPrompt: prompt } = grok.grokVideoSentPrompt({ catalog: GROK_CATALOGS.legacy, prompt: 'she rides', sourceImagePath: SOURCE_FRAME, duration: 6,
      startFrameLayout: true,
      castReferences: [{ path: '/abs/rider.png', label: 'Rider — sheet' }, { path: '/abs/bike.png', label: 'Bike', role: 'prop' }] });
    expect(prompt).toContain('Do not set first_frame.');
    expect(prompt).not.toContain('Set first_frame to');
    expect(prompt).toContain('in this order: input-1.png, input-2.png, input-3.png');
    expect(prompt).toContain('The people in <IMAGE_1> are stand-ins');
    expect(prompt).toContain('<IMAGE_2> shows how Rider looks; <IMAGE_3> is the prop reference for Bike.');
    expect(prompt).toContain('she rides');
  });

  it('describes a selected prop as a prop rather than a person', () => {
    const { fullPrompt: prompt } = grok.grokVideoSentPrompt({ catalog: GROK_CATALOGS.legacy, prompt: 'she rides', sourceImagePath: SOURCE_FRAME, duration: 6,
      castReferences: [{ path: '/abs/rider.png', label: 'Rider' }, { path: '/abs/bike.png', label: 'Bike', role: 'prop' }] });
    expect(prompt).toContain('<IMAGE_1> shows how Rider looks; <IMAGE_2> is the prop reference for Bike.');
    expect(prompt).toContain('Use each reference only for its named subject');
    expect(prompt).toContain('Set first_frame to input-1.png');
  });

  it('keeps image_to_video for a still with no cast, and for a clip with no still', async () => {
    await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME, castReferences: [] });
    expect(promptOf()).not.toContain('reference_to_video');
    await closeChild();
    await grok.generateVideo({ prompt: 'a fox', castReferences: [{ path: '/abs/guest.png', label: 'Guest' }] });
    expect(promptOf(1)).not.toContain('reference_to_video');
    expect(promptOf(1)).not.toContain('guest.png');
    await closeChild(1);
  });

  it('falls back to 6s for an unsupported duration', async () => {
    await grok.generateVideo({ prompt: 'a fox', duration: 42 });
    expect(promptOf()).toContain('6 seconds');
    await closeChild();
  });

  it('derives the base-image aspect ratio from width/height', async () => {
    await grok.generateVideo({ prompt: 'a fox', width: 1920, height: 1080 });
    expect(promptOf()).toContain('aspect_ratio "16:9"');
    await closeChild();
  });

  it('asks image_to_video for 720p when the request is 720p, and names no size when none was requested', async () => {
    await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME, width: 1280, height: 720 });
    expect(promptOf()).toContain('resolution_name "720p"');
    await closeChild();
    await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME, width: 854, height: 480 });
    expect(promptOf(1)).toContain('resolution_name "480p"');
    await closeChild(1);
    await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME });
    expect(promptOf(2)).not.toContain('resolution_name');
    await closeChild(2);
  });

  it('rejects an empty prompt', async () => {
    await expect(grok.generateVideo({ prompt: '  ' })).rejects.toThrow(/Prompt is required/);
  });

  it('emits started on videoGenEvents with the job meta', async () => {
    const started = vi.fn();
    videoGenEvents.on('started', started);
    const job = await grok.generateVideo({ prompt: 'a fox' });
    expect(started).toHaveBeenCalledWith(expect.objectContaining({ generationId: job.jobId, modelId: 'grok' }));
    await closeChild();
  });

  it('emits activity on stdout so the queue idle watchdog resets', async () => {
    const activity = vi.fn();
    videoGenEvents.on('activity', activity);
    const job = await grok.generateVideo({ prompt: 'a fox' });
    spawnCalls[0].child.stdout.emit('data', Buffer.from('rendering…\n'));
    expect(activity).toHaveBeenCalledWith({ generationId: job.jobId });
    await closeChild();
  });
});

describe('videoGen/grok — harvest and finalize', () => {
  it('moves a staged MP4 into PATHS.videos, writes history, and emits completed', async () => {
    const completed = vi.fn();
    videoGenEvents.on('completed', completed);

    const job = await grok.generateVideo({ prompt: 'a fox running' });
    await mkdir(scratchDirFor(job.jobId), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), MP4_BYTES);
    await closeChild(0, 0);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && completed.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0][0]).toEqual(expect.objectContaining({
      generationId: job.jobId,
      path: `/data/videos/${job.filename}`,
      thumbnail: `${job.jobId}.jpg`,
    }));
    const written = await readFile(join(FAKE_VIDEOS_DIR, job.filename));
    expect(Buffer.compare(written, MP4_BYTES)).toBe(0);
    // Scratch dir cleaned up; history entry recorded with the grok engine tag.
    expect(existsSync(scratchDirFor(job.jobId))).toBe(false);
    const history = await loadHistory();
    expect(history[0]).toEqual(expect.objectContaining({ id: job.jobId, modelId: 'grok', mode: 'text', duration: 6 }));
    expect(recordGrokVideoUsage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: job.jobId, videoSeconds: 6, images: 1, inputImages: 1,
    }));
  });

  it('builds a photographic first frame from the storyboard panel and references, then keeps it beside the clip', async () => {
    const completed = vi.fn();
    videoGenEvents.on('completed', completed);
    const panel = join(TEST_ROOT, 'panel.png');
    const cast = join(TEST_ROOT, 'cast.png');
    await writeFile(panel, 'synthetic storyboard');
    await writeFile(cast, 'synthetic cast');
    const job = await grok.generateVideo({ prompt: 'she laces her skates', guidanceImagePath: panel, referenceImagePaths: [cast] });
    const prompt = promptOf();
    expect(prompt).toContain('GenerateImage');
    expect(prompt).toContain('in this order: input-1.png, input-2.png');
    expect(prompt).toContain('input-1.png is a storyboard panel');
    expect(prompt).toContain('animate the exact saved image path');
    expect(prompt).not.toContain(TEST_ROOT);
    expect(prompt).toContain('never the storyboard panel');
    expect(prompt).not.toContain('animate the source image');
    const scratch = scratchDirFor(job.jobId);
    await mkdir(scratch, { recursive: true });
    const sharp = (await import('sharp')).default;
    await sharp({ create: { width: 4, height: 4, channels: 3, background: '#336699' } }).png().toFile(join(scratch, 'first-frame.png'));
    await writeFile(stagingPathFor(job.jobId), MP4_BYTES);
    await closeChild(0, 0);
    expect(completed.mock.calls[0][0]).toMatchObject({ firstFrameFile: `${job.jobId}-first-frame.png` });
    expect(existsSync(join(TEST_ROOT, 'data-images', `${job.jobId}-first-frame.png`))).toBe(true);
    const [entry] = await loadHistory();
    expect(entry).toMatchObject({ mode: 'text', sentPrompt: prompt, firstFrameFile: `${job.jobId}-first-frame.png`,
      storyboardGuidance: { guidanceImageFile: 'panel.png', referenceImageFiles: ['cast.png'] } });
    expect(entry.promptAdditions.map((a) => a.id)).toEqual(['storyboard-guidance', 'agent-instructions']);
  });

  it('records the delivered length and logs, not warns, when a 15 s request comes back short', async () => {
    probeVideoDuration.mockResolvedValueOnce(10.04);
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    const completed = vi.fn();
    videoGenEvents.on('completed', completed);

    const job = await grok.generateVideo({ prompt: 'a fox running', duration: 15 });
    expect(promptOf()).toContain('for 15 seconds');
    await mkdir(scratchDirFor(job.jobId), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), MP4_BYTES);
    await closeChild(0, 0);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && completed.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completed).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('grok delivered 10.04s for a 15s request'));
    const history = await loadHistory();
    expect(history.find((h) => h.id === job.jobId)).toEqual(expect.objectContaining({
      duration: 15, deliveredSec: 10.04, requested: expect.objectContaining({ seconds: 15 }),
      deliveryShortfall: { seconds: { asked: 15, delivered: 10.04 } },
    }));
    warn.mockRestore();
  });

  it('records the delivered size and frame rate, and logs, not warns, when a 720p request arrives under 720p', async () => {
    probeVideoDuration.mockResolvedValueOnce(6.04);
    probeVideoStreamInfo.mockResolvedValueOnce({ width: 720, height: 416, fps: 24, frameCount: 145 });
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    const completed = vi.fn();
    videoGenEvents.on('completed', completed);

    const job = await grok.generateVideo({ prompt: 'gentle pan', sourceImagePath: SOURCE_FRAME, width: 1280, height: 720 });
    await mkdir(scratchDirFor(job.jobId), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), MP4_BYTES);
    await closeChild(0, 0);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && completed.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completed).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('grok delivered 720x416 for a 720p request'));
    const history = await loadHistory();
    expect(history.find((h) => h.id === job.jobId)).toEqual(expect.objectContaining({
      resolution: '720p', width: 720, height: 416, fps: 24, numFrames: 145, deliveredSec: 6.04,
      requested: { seconds: expect.any(Number), resolution: '720p' },
      deliveryShortfall: { resolution: { asked: '720p', width: 720, height: 416 } },
    }));
    warn.mockRestore();
  });

  it('rejects a staged file that is not MP4 (signature sniff)', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);

    const job = await grok.generateVideo({ prompt: 'a fox' });
    await mkdir(scratchDirFor(job.jobId), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), 'Error: render failed');
    spawnCalls[0].child.exitCode = 0;
    spawnCalls[0].child.emit('close', 0, null);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(failed.mock.calls[0][0].error).toMatch(/non-MP4 file/);
    expect(existsSync(join(FAKE_VIDEOS_DIR, job.filename))).toBe(false);
    expect(existsSync(scratchDirFor(job.jobId))).toBe(false);
  });

  it('fails with the narration tail when grok exits 0 with no file', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);

    // Restricted runs stream structured events; ordinary renders narrate in plain text.
    await grok.generateVideo({ prompt: 'a fox' });
    spawnCalls[0].child.stdout.emit('data', Buffer.from('I cannot animate that.\n'));
    spawnCalls[0].child.exitCode = 0;
    spawnCalls[0].child.emit('close', 0, null);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(failed.mock.calls[0][0].error).toMatch(/I cannot animate that/);
    // Video-flavored wording, not the image provider's.
    expect(failed.mock.calls[0][0].error).toMatch(/video/i);
  });

  it('fails with the stderr tail on non-zero exit', async () => {
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    await grok.generateVideo({ prompt: 'a fox' });
    spawnCalls[0].child.stderr.emit('data', Buffer.from('boom: session expired\n'));
    await closeChild(0, 1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0].error).toMatch(/Exit code 1/);
    expect(failed.mock.calls[0][0].error).toMatch(/session expired/);
  });
});

describe('videoGen/grok — cancel', () => {
  it('retains cancel escalation and maintenance ownership after a live error until close and all cleanup finish', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scratchCleanup = Promise.withResolvers();
    const uploadCleanup = Promise.withResolvers();
    const jobId = 'grok-maintenance-live-error';
    const upload = join(TEST_ROOT, 'source.png');
    await writeFile(upload, 'synthetic reference');
    rmGuarded.mockImplementationOnce(async (...args) => {
      await scratchCleanup.promise;
      return realFiles.rmGuarded(...args);
    });
    unlinkGuarded.mockImplementationOnce(async (...args) => {
      await uploadCleanup.promise;
      return realFiles.unlinkGuarded(...args);
    });
    const permit = fixture.admission.admit('media', jobId);
    let settlement;
    const failed = vi.fn(() => { settlement = permit.finish(); });
    videoGenEvents.on('failed', failed);
    let closing;
    try {
      await permit.run(() => grok.generateVideo({ jobId, prompt: 'synthetic motion', uploadedTempPath: upload }));
      const child = spawnCalls[0].child;
      child.pid = 101;
      fixture.admission.begin({ reason: 'Drain renderer', owner: 'Operator' });
      child.emit('error', new Error('Signal transport failed'));
      expect(failed).not.toHaveBeenCalled();
      expect(grok.getActiveJob()).toMatchObject({ generationId: jobId });
      // Exercise POSIX escalation without changing the journal's native
      // filesystem behavior (Windows cannot fsync an opened directory).
      const restorePlatform = pinPlatform('darwin');
      try { expect(grok.cancel(jobId)).toBe(true); }
      finally { restorePlatform(); }
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(fixture.admission.status().state).toBe('draining');
      expect(rmGuarded).not.toHaveBeenCalled();

      closing = closeChild();
      await vi.waitFor(() => expect(unlinkGuarded).toHaveBeenCalledWith(upload));
      // Scratch settlement runs the upload cleanup first, then removes the directory.
      expect(rmGuarded).not.toHaveBeenCalled();
      uploadCleanup.resolve();
      await vi.waitFor(() => expect(rmGuarded).toHaveBeenCalled());
      expect(failed).not.toHaveBeenCalled();
      expect(fixture.admission.status().state).toBe('draining');
      scratchCleanup.resolve();
      await vi.waitFor(() => expect(existsSync(scratchDirFor(jobId))).toBe(false));
      await closing;
      await settlement;
      expect(existsSync(upload)).toBe(false);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0].error).toBe('Canceled');
      expect(fixture.admission.status().state).toBe('ready');
      expect(grok.cancel(jobId)).toBe(false);
      child.emit('close', 1, null);
      expect(failed).toHaveBeenCalledTimes(1);
    } finally {
      scratchCleanup.resolve();
      uploadCleanup.resolve();
      if (!closing && spawnCalls[0] && failed.mock.calls.length === 0) closing = closeChild();
      await closing;
      await permit.finish();
      vi.useRealTimers();
    }
  });

  it('waits for cleanup once when a failed spawn emits both error and close', async () => {
    const cleanup = Promise.withResolvers();
    rmGuarded.mockImplementationOnce(async (...args) => {
      await cleanup.promise;
      return realFiles.rmGuarded(...args);
    });
    const failed = vi.fn();
    videoGenEvents.on('failed', failed);
    const job = await grok.generateVideo({ prompt: 'synthetic motion' });
    const child = spawnCalls[0].child;
    try {
      child.emit('error', new Error('spawn ENOENT'));
      child.emit('close', -2, null);
      await flush();
      expect(failed).not.toHaveBeenCalled();
      cleanup.resolve();
      await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
      expect(existsSync(scratchDirFor(job.jobId))).toBe(false);
      expect(rmGuarded).toHaveBeenCalledTimes(1);
    } finally {
      cleanup.resolve();
      await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    }
  });

  it.each(['scratch', 'upload'])('retains a recovery blocker when %s cleanup fails', async target => {
    const jobId = `grok-maintenance-${target}-cleanup`;
    const upload = join(TEST_ROOT, 'source.png');
    await writeFile(upload, 'synthetic reference');
    (target === 'scratch' ? rmGuarded : unlinkGuarded).mockRejectedValueOnce(Object.assign(new Error('Cleanup denied'), { code: 'EACCES' }));
    const permit = fixture.admission.admit('media', jobId);
    await permit.run(() => grok.generateVideo({ jobId, prompt: 'synthetic motion', uploadedTempPath: upload }));
    fixture.admission.begin({ reason: 'Drain renderer', owner: 'Operator' });
    await closeChild();
    await permit.finish();
    expect(fixture.admission.status()).toMatchObject({
      state: 'draining', blockers: expect.arrayContaining([expect.objectContaining({ resource: jobId, unsettled: true })]),
    });
    await realFiles.rmGuarded(scratchDirFor(jobId), { recursive: true, force: true });
  });

  it('cancel() requires a jobId; cancel(jobId) SIGTERMs; cancelAll() sweeps', async () => {
    expect(() => grok.cancel()).toThrow(/requires a jobId/);
    const a = await grok.generateVideo({ prompt: 'one' });
    const b = await grok.generateVideo({ prompt: 'two' });
    expect(grok.cancel(a.jobId)).toBe(true);
    expect(spawnCalls[0].child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawnCalls[1].child.kill).not.toHaveBeenCalled();
    expect(grok.cancelAll()).toBe(true);
    expect(spawnCalls[1].child.kill).toHaveBeenCalledWith('SIGTERM');
    await closeChild(0);
    await closeChild(1);
    expect(grok.cancel(b.jobId)).toBe(false);
    expect(grok.cancelAll()).toBe(false);
  });
});

it('cancels during preparation before starting a render', async () => {
  const { videoGenEvents: events } = await import('./events.js');
  const failed = vi.fn();
  const completed = vi.fn();
  events.on('failed', failed);
  events.on('completed', completed);
  const jobId = 'preamble-cancel-videoGen-grok';
  const pending = grok.generateVideo({ prompt: 'a quiet gate', jobId });
  expect(grok.cancel(jobId)).toBe('pending');
  await pending;
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(expect.objectContaining({ generationId: jobId, error: 'Canceled' })));
  expect(completed).not.toHaveBeenCalled();
  expect(spawnCalls).toHaveLength(0);
  expect(grok.cancel(jobId)).toBe(false);
});

// The lane's observable contract: the SSE frames a subscriber sees and the
// lifecycle events the queue settles on. Captured from the pre-#21622 hand-copied
// lifecycle; the shared CLI core must reproduce them exactly.
describe('videoGen/grok — frame sequence', () => {
  const record = (jobId) => {
    const frames = [];
    const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: (msg) => frames.push(JSON.parse(msg.slice(6))), end: vi.fn() });
    expect(grok.attachSseClient(jobId, res)).toBe(true);
    const events = [];
    for (const name of ['status', 'activity', 'completed', 'failed']) {
      videoGenEvents.on(name, (payload) => { if (payload.generationId === jobId) events.push(name); });
    }
    return { frames, events };
  };
  const strip = (frames) => frames.map(({ type, message, phase, error, reason }) =>
    Object.fromEntries(Object.entries({ type, message, phase, error, reason }).filter(([, v]) => v !== undefined)));

  it('success', async () => {
    const jobId = 'frame-sequence-success';
    await grok.generateVideo({ jobId, prompt: 'a fox running' });
    const seen = record(jobId);
    spawnCalls[0].child.stdout.emit('data', Buffer.from('working\n'));
    spawnCalls[0].child.stdout.emit('data', Buffer.from('still working\n'));
    await writeFile(stagingPathFor(jobId), MP4_BYTES);
    await closeChild(0, 0);
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Spawning grok…', phase: 'submit' },
      { type: 'status', message: 'Running…', phase: 'render' },
      { type: 'complete' },
    ]);
    expect(seen.events).toEqual(['activity', 'status', 'activity', 'activity', 'activity', 'completed']);
  });

  it('provider failure', async () => {
    const jobId = 'frame-sequence-failure';
    await grok.generateVideo({ jobId, prompt: 'a fox running' });
    const seen = record(jobId);
    spawnCalls[0].child.stderr.emit('data', Buffer.from('boom: session expired\n'));
    await closeChild(0, 1);
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Spawning grok…', phase: 'submit' },
      { type: 'error', error: 'Grok video generation failed: Exit code 1\nboom: session expired' },
    ]);
    expect(seen.events).toEqual(['activity', 'failed']);
  });

  it('cancel', async () => {
    const jobId = 'frame-sequence-cancel';
    await grok.generateVideo({ jobId, prompt: 'a fox running' });
    const seen = record(jobId);
    spawnCalls[0].child.stdout.emit('data', Buffer.from('working\n'));
    expect(grok.cancel(jobId)).toBe(true);
    await closeChild(0, null);
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Spawning grok…', phase: 'submit' },
      { type: 'status', message: 'Running…', phase: 'render' },
      { type: 'canceled', reason: 'Canceled' },
    ]);
    expect(seen.events).toEqual(['activity', 'status', 'activity', 'failed']);
  });
});

it('settles a failed spawn as canceled when the cancel lands during its cleanup', async () => {
  const cleanup = Promise.withResolvers();
  rmGuarded.mockImplementationOnce(async (...args) => {
    await cleanup.promise;
    return realFiles.rmGuarded(...args);
  });
  const failed = vi.fn();
  videoGenEvents.on('failed', failed);
  const { jobId } = await grok.generateVideo({ prompt: 'synthetic motion' });
  spawnCalls[0].child.emit('error', new Error('spawn ENOENT'));
  await flush();
  expect(grok.cancel(jobId)).toBe(true);
  cleanup.resolve();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect(failed.mock.calls[0][0]).toMatchObject({ generationId: jobId, error: 'Canceled' });
});

it('refuses a cancel issued right after a successful close, and delivers the clip', async () => {
  const completed = vi.fn();
  videoGenEvents.on('completed', completed);
  const { jobId } = await grok.generateVideo({ prompt: 'synthetic motion' });
  await writeFile(stagingPathFor(jobId), MP4_BYTES);
  spawnCalls[0].child.exitCode = 0;
  spawnCalls[0].child.emit('close', 0, null);
  expect(grok.cancel(jobId)).toBe(false);
  await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
});
