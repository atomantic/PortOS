import { acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { posixPath } from '../../lib/testHelper.js';

const admissionFault = vi.hoisted(() => ({ error: null }));
vi.mock('../../lib/backupSnapshotBoundary.js', async original => {
  const actual = await original();
  return { ...actual, withBackupAssetPublication: (...args) => {
    if (admissionFault.error) return Promise.reject(admissionFault.error);
    return actual.withBackupAssetPublication(...args);
  } };
});

import { mkdir, writeFile, rm, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { ChildProcess } from '../../lib/childProcess.js';

// Spawn mock — capture every spawn call so tests can assert args, drive
// stdout/stderr, capture the stdin-delivered prompt, and trigger the close
// event whenever they want. Grok reads the prompt via `--prompt-file
// /dev/stdin`, so unlike codex the prompt is captured from stdin writes,
// not argv.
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
  const { readFileSync } = await import('fs');
  return {
    ...actual,
    spawn: vi.fn((bin, args, options) => {
      const child = makeFakeChild();
      // On Windows grok cannot read /dev/stdin, so prepareGrokPromptFile writes
      // the prompt to a temp file and rewrites --prompt-file to point at it —
      // then unlinks that file once the run closes. Capture its contents HERE,
      // between the write and the cleanup, so promptOf() can report the prompt
      // on both platforms instead of reading an always-empty stdin buffer.
      let promptFromFile = null;
      const pfIdx = args?.indexOf?.('--prompt-file');
      const pfPath = pfIdx >= 0 ? args[pfIdx + 1] : null;
      if (pfPath && pfPath !== '/dev/stdin') {
        try { promptFromFile = readFileSync(pfPath, 'utf8'); } catch { promptFromFile = null; }
      }
      spawnCalls.push({ bin, args, cwd: options?.cwd, child, promptFromFile });
      return child;
    }),
  };
});

// Stable PATHS.images under a test dir so the success-path copyFile lands in
// a predictable place we can read back (mirrors codex.test.js).
const TEST_ROOT = join(tmpdir(), `portos-grok-test-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_ROOT, 'data-images');
const FAKE_DATA_DIR = join(TEST_ROOT, 'data');
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  actual.PATHS.images = FAKE_IMAGES_DIR;
  return {
    ...actual,
    ensureDir: vi.fn(async (dir) => mkdir(dir, { recursive: true })),
    rmGuarded: vi.fn(actual.rmGuarded),
  };
});
// A test-rooted maintenance journal, so cleanup-failure ownership is observable.
const fixture = vi.hoisted(() => ({ admission: null }));
vi.mock('../../lib/maintenanceAdmission.js', async importOriginal => ({
  ...await importOriginal(),
  maintenance: new Proxy({}, { get: (_target, property) => fixture.admission[property] }),
}));

const { recordGrokImageUsage } = vi.hoisted(() => ({ recordGrokImageUsage: vi.fn(async () => {}) }));
vi.mock('../grokMediaUsage.js', () => ({ recordGrokImageUsage }));

// The CLI probe is mocked: tests choose the tool catalog and never depend on a local grok binary.
const catalogProbe = vi.hoisted(() => ({ detect: vi.fn() }));
vi.mock('./grokCatalog.js', async (importOriginal) => ({ ...await importOriginal(), detectGrokCatalog: catalogProbe.detect }));
const { GROK_CATALOGS } = await import('./grokCatalog.js');

const grok = await import('./grok.js');
const { imageGenEvents } = await import('../imageGenEvents.js');
const { spawn } = await import('../../lib/childProcess.js');
const { spawn: realSpawn } = await vi.importActual('../../lib/childProcess.js');
const { SSE_CLEANUP_DELAY_MS } = await import('../../lib/sseUtils.js');
const { createMaintenanceAdmission } = await import('../../lib/maintenanceAdmission.js');
const { rmGuarded } = await import('../../lib/fileUtils.js');
const realFiles = await vi.importActual('../../lib/fileUtils.js');

const flush = () => new Promise((r) => setImmediate(r));
const stagingPathFor = (jobId) => join(tmpdir(), `portos-grok-${jobId}`, 'output.png');
// POSIX delivers the prompt over stdin; Windows through the rewritten
// --prompt-file temp file (captured at spawn time above).
const promptOf = (i = 0) => spawnCalls[i].promptFromFile ?? spawnCalls[i].child.stdin.written;
const closeChild = async (i = 0, code = 1) => {
  spawnCalls[i].child.exitCode = code;
  spawnCalls[i].child.emit('close', code, null);
  await flush();
};

beforeEach(async () => {
  spawnCalls.length = 0;
  catalogProbe.detect.mockReset().mockResolvedValue(GROK_CATALOGS.legacy);
  imageGenEvents.removeAllListeners();
  grok._internals.setHarvestTimeoutForTests(10);
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
  await mkdir(FAKE_DATA_DIR, { recursive: true });
  fixture.admission = createMaintenanceAdmission(FAKE_DATA_DIR);
  rmGuarded.mockReset().mockImplementation(realFiles.rmGuarded);
});

afterEach(async () => {
  vi.useRealTimers();
  grok._internals.setHarvestTimeoutForTests();
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
});

describe('grok provider — deriveAspectRatio', () => {
  it('does not signal a live-child error as settled before physical close', async () => {
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    await grok.generateImage({ prompt: 'a fox' });
    const child = spawnCalls[0].child;
    child.pid = 9876;
    child.emit('error', new Error('signal delivery failed'));
    await flush();
    expect(failed).not.toHaveBeenCalled();
    await closeChild(0, 1);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('maps common dimension pairs to the closest supported ratio', () => {
    expect(grok.deriveAspectRatio(1024, 1024, GROK_CATALOGS.legacy)).toBe('1:1');
    expect(grok.deriveAspectRatio(1920, 1080, GROK_CATALOGS.legacy)).toBe('16:9');
    expect(grok.deriveAspectRatio(1080, 1920, GROK_CATALOGS.legacy)).toBe('9:16');
    expect(grok.deriveAspectRatio(1024, 1536, GROK_CATALOGS.legacy)).toBe('2:3');
    expect(grok.deriveAspectRatio(1536, 1024, GROK_CATALOGS.legacy)).toBe('3:2');
  });

  it('returns null for absent or invalid dimensions', () => {
    expect(grok.deriveAspectRatio(undefined, undefined, GROK_CATALOGS.legacy)).toBe(null);
    expect(grok.deriveAspectRatio(0, 512, GROK_CATALOGS.legacy)).toBe(null);
    expect(grok.deriveAspectRatio('nope', 512, GROK_CATALOGS.legacy)).toBe(null);
  });
});

describe('grok provider — generateImage', () => {
  it('refuses unowned reviewed snapshot metadata before spawning', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'reviewed.png'), 'synthetic image');
    await expect(grok.generateImage({ prompt: 'edit', referenceImagePaths: ['reviewed.png'], reviewedReferenceSnapshot: { jobId: 'unowned' } }))
      .rejects.toMatchObject({ code: 'REVIEWED_REFERENCE_CHANGED' });
    expect(spawnCalls).toHaveLength(0);
  });

  it('spawns grok with headless args and delivers the prompt over stdin', async () => {
    const job = await grok.generateImage({ prompt: 'a small fox' });
    expect(job.mode).toBe('grok');
    expect(job.filename).toMatch(/^[0-9a-f-]{36}\.png$/);
    expect(job.status).toBe('running');
    expect(spawnCalls.length).toBe(1);
    const { bin, args } = spawnCalls[0];
    expect(bin).toBe('grok');
    // ensureGrokHeadlessArgs contract: plain output, bypassed permissions,
    // prompt via /dev/stdin (POSIX), no --model pin.
    expect(args).toEqual(expect.arrayContaining(['--output-format', 'plain']));
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']));
    // Windows has no /dev/stdin, so prepareGrokPromptFile rewrites the sentinel
    // to a real temp file. Assert the per-platform value — both ship.
    expect(args).toEqual(expect.arrayContaining([
      '--prompt-file',
      process.platform === 'win32' ? expect.stringMatching(/grok-prompt-.*\.txt$/) : '/dev/stdin',
    ]));
    expect(args).not.toContain('--model');
    // The agent prompt names the tool, the image prompt, and the directed path.
    const prompt = promptOf();
    expect(prompt).toContain('image_gen');
    expect(prompt).toContain('a small fox');
    expect(prompt).toContain('working directory: output.png');
    expect(prompt).not.toContain(stagingPathFor(job.jobId));
    await closeChild();
  });

  it('derives the aspect ratio from width/height and puts it in the prompt', async () => {
    await grok.generateImage({ prompt: 'a fox', width: 1920, height: 1080 });
    expect(promptOf()).toContain('aspect_ratio "16:9"');
    await closeChild();
  });

  it('falls back to the configured default ratio when no dimensions are sent', async () => {
    await grok.generateImage({ prompt: 'a fox', aspectRatio: '9:16' });
    expect(promptOf()).toContain('aspect_ratio "9:16"');
    await closeChild();
  });

  it('ignores an unsupported configured ratio (no injection into the prompt)', async () => {
    await grok.generateImage({ prompt: 'a fox', aspectRatio: '99:1; rm -rf /' });
    expect(promptOf()).not.toContain('99:1');
    expect(promptOf()).not.toContain('aspect_ratio');
    await closeChild();
  });

  it('honors grokPath override (custom binary)', async () => {
    await grok.generateImage({ prompt: 'a fox', grokPath: '/opt/custom/grok' });
    expect(posixPath(spawnCalls[0].bin)).toBe('/opt/custom/grok');
    await closeChild();
  });

  it('appends the negative prompt as an Avoid line', async () => {
    await grok.generateImage({ prompt: 'a fox', negativePrompt: 'watermark, text' });
    expect(promptOf()).toContain('Avoid: watermark, text');
    await closeChild();
  });

  it('rejects when prompt is empty and there is no init image', async () => {
    await expect(grok.generateImage({ prompt: '   ' })).rejects.toThrow(/Prompt is required/);
  });

  it('switches to image_edit and the fidelity phrase for an init image', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'proof.png'), 'fake');
    await grok.generateImage({ prompt: 'cover art', initImagePath: 'proof.png', initImageStrength: 0.2 });
    const prompt = promptOf();
    expect(prompt).toContain('image_edit');
    expect(prompt).toContain('source image at input-1.png');
    expect(prompt).not.toContain(FAKE_IMAGES_DIR);
    expect(prompt).not.toContain('proof.png');
    expect(await readFile(join(spawnCalls[0].cwd, 'input-1.png'), 'utf8')).toBe('fake');
    // Low strength → composition-preserving fidelity phrase (shared with codex).
    expect(prompt).toMatch(/preserve composition/i);
    expect(prompt).toContain('cover art');
    await closeChild();
  });

  it('routes a reference-only render to image_edit — image_gen takes no input image', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-a.png'), 'fake');
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-b.png'), 'fake');
    await grok.generateImage({ prompt: 'a fox', referenceImagePaths: ['ref-a.png', 'ref-b.png'] });
    const prompt = promptOf();
    expect(prompt).toContain('image_edit');
    expect(prompt).toContain('`image` array');
    expect(prompt).toContain('input-1.png, input-2.png');
    expect(prompt).not.toContain(FAKE_IMAGES_DIR);
    // No source image, so no fidelity phrase — these are references, not an edit.
    expect(prompt).not.toMatch(/transform the source image/i);
    await closeChild();
  });

  it('puts the init image first and the references after it', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'proof.png'), 'fake');
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-a.png'), 'fake');
    await grok.generateImage({
      prompt: 'cover art', initImagePath: 'proof.png', initImageStrength: 0.2,
      referenceImagePaths: ['ref-a.png'],
    });
    const prompt = promptOf();
    expect(prompt).toContain('source image at input-1.png');
    expect(prompt).toContain('FIRST in the tool');
    expect(prompt).toMatch(/source image at input-1\.png.*after it.*input-2\.png/s);
    expect(prompt).not.toContain(FAKE_IMAGES_DIR);
    await closeChild();
  });

  it('refuses unavailable input images before spawning', async () => {
    await expect(grok.generateImage({ prompt: 'a fox', referenceImagePaths: ['/etc/passwd'] }))
      .rejects.toMatchObject({ code: 'IMAGE_INPUT_UNAVAILABLE' });
    await expect(grok.generateImage({ prompt: 'cover art', initImagePath: '/etc/passwd' }))
      .rejects.toMatchObject({ code: 'IMAGE_INPUT_UNAVAILABLE' });
    expect(spawnCalls).toHaveLength(0);
  });

  it('allows an empty prompt when editing an init image', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'editme.png'), 'fake');
    await grok.generateImage({ prompt: '', initImagePath: 'editme.png' });
    expect(promptOf()).toContain('image_edit');
    await closeChild();
  });

  it('allows concurrent generations (parallel cloud lane)', async () => {
    const a = await grok.generateImage({ prompt: 'one' });
    const b = await grok.generateImage({ prompt: 'two' });
    expect(a.jobId).not.toBe(b.jobId);
    expect(spawnCalls.length).toBe(2);
    await closeChild(0);
    await closeChild(1);
  });
});

describe('grok provider — unified CLI tool catalog (#21493)', () => {
  beforeEach(() => { catalogProbe.detect.mockResolvedValue(GROK_CATALOGS.unified); });

  it('sends reference images through GenerateImage reference_image_paths, never image_edit', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-a.png'), 'fake');
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-b.png'), 'fake');
    await grok.generateImage({ prompt: 'a fox', referenceImagePaths: ['ref-a.png', 'ref-b.png'] });
    const prompt = promptOf();
    expect(prompt).toContain('GenerateImage');
    expect(prompt).toContain('`reference_image_paths` array');
    expect(prompt).toContain('input-1.png, input-2.png');
    expect(prompt).not.toContain('image_edit');
    expect(prompt).not.toContain('`image` array');
    await closeChild();
  });

  it('keeps the init image first with its fidelity phrase', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'proof.png'), 'fake');
    await writeFile(join(FAKE_IMAGES_DIR, 'ref-a.png'), 'fake');
    await grok.generateImage({ prompt: 'cover art', initImagePath: 'proof.png', initImageStrength: 0.2, referenceImagePaths: ['ref-a.png'] });
    const prompt = promptOf();
    expect(prompt).toMatch(/GenerateImage tool to transform the source image at input-1\.png.*preserve composition/is);
    expect(prompt).toMatch(/FIRST in the tool's `reference_image_paths` array/);
    expect(prompt).toMatch(/after it.*input-2\.png/s);
    expect(prompt).not.toContain('image_edit');
    await closeChild();
  });

  it('names GenerateImage for text-to-image too', async () => {
    await grok.generateImage({ prompt: 'a fox' });
    const prompt = promptOf();
    expect(prompt).toContain('GenerateImage');
    expect(prompt).not.toContain('image_gen');
    expect(prompt).not.toContain('image_edit');
    await closeChild();
  });

  it('never requests 3:2 or 2:3: dimensions and saved defaults map to the nearest supported ratio', async () => {
    await grok.generateImage({ prompt: 'a fox', width: 1536, height: 1024 });
    expect(promptOf(0)).toContain('aspect_ratio "4:3"');
    await grok.generateImage({ prompt: 'a fox', width: 1024, height: 1536 });
    expect(promptOf(1)).toContain('aspect_ratio "3:4"');
    await grok.generateImage({ prompt: 'a fox', aspectRatio: '3:2' });
    expect(promptOf(2)).toContain('aspect_ratio "4:3"');
    await grok.generateImage({ prompt: 'a fox', aspectRatio: '2:3' });
    expect(promptOf(3)).toContain('aspect_ratio "3:4"');
    for (let i = 0; i < 4; i += 1) expect(promptOf(i)).not.toMatch(/"(3:2|2:3)"/);
    for (let i = 0; i < 4; i += 1) await closeChild(i);
  });

  it('fails fast without spawning when the CLI version cannot be identified', async () => {
    catalogProbe.detect.mockRejectedValue(Object.assign(new Error('Could not identify the Grok CLI version'), { code: 'GROK_CLI_UNIDENTIFIED' }));
    await expect(grok.generateImage({ prompt: 'a fox' })).rejects.toMatchObject({ code: 'GROK_CLI_UNIDENTIFIED' });
    expect(spawnCalls).toHaveLength(0);
  });

  it('probes the configured binary', async () => {
    await grok.generateImage({ prompt: 'a fox', grokPath: '/opt/custom/grok' });
    expect(catalogProbe.detect).toHaveBeenCalledWith({ bin: '/opt/custom/grok' });
    await closeChild();
  });
});

describe('grok provider — directed-path harvest', () => {
  it('copies the staged file into PATHS.images and emits completed', async () => {
    const completedListener = vi.fn();
    imageGenEvents.on('completed', completedListener);

    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    for (const name of ['source.png', 'ref-a.png', 'ref-b.png', 'overflow.png']) await writeFile(join(FAKE_IMAGES_DIR, name), 'fake');
    const job = await grok.generateImage({
      prompt: 'a fox', initImagePath: join(FAKE_IMAGES_DIR, 'source.png'),
      referenceImagePaths: ['ref-a.png', 'ref-b.png'],
    });
    // Grok "writes" the directed staging file before the child exits. The
    // harvest signature-sniffs the bytes, so the fixture needs a real PNG
    // magic header.
    const fakePngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fakepngbody'),
    ]);
    await mkdir(join(tmpdir(), `portos-grok-${job.jobId}`), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), fakePngBytes);
    const releaseCut = await acquireBackupSnapshotCut();
    try {
    await closeChild(0, 0);
      await new Promise(resolve => setImmediate(resolve));
      expect(existsSync(join(FAKE_IMAGES_DIR, job.filename)), 'provider completion must wait outside a held snapshot').toBe(false);
    } finally { releaseCut(); }

    await vi.waitFor(() => expect(completedListener).toHaveBeenCalledTimes(1));
    const finalPath = join(FAKE_IMAGES_DIR, job.filename);
    expect(existsSync(finalPath)).toBe(true);
    const written = await readFile(finalPath);
    expect(Buffer.compare(written, fakePngBytes)).toBe(0);
    // Scratch settlement runs alongside the terminal event.
    await vi.waitFor(() => expect(existsSync(spawnCalls[0].cwd)).toBe(false));
    // Sidecar metadata exists too.
    const sidecar = join(FAKE_IMAGES_DIR, `${job.generationId}.metadata.json`);
    expect(existsSync(sidecar)).toBe(true);
    // …and carries this render's own wall-clock cost (#5878), which is what the
    // gallery card humanizes. The span is bounded by `createdAt`→`now` rather
    // than asserted against a literal, so this stays a contract test and not a
    // timing flake.
    const meta = JSON.parse(await readFile(sidecar, 'utf8'));
    expect(meta.sentPrompt).toBe(promptOf());
    expect(meta.renderMs).toBeGreaterThanOrEqual(0);
    expect(meta.initImageFilename).toBe('source.png');
    expect(meta.inputProvenance).toBe('cli-requested');
    expect(meta.referenceImageFilenames).toEqual(['ref-a.png', 'ref-b.png']);
    expect(Date.parse(meta.renderStartedAt)).toBeLessThanOrEqual(Date.parse(meta.renderCompletedAt));
    expect(Date.parse(meta.renderCompletedAt) - Date.parse(meta.renderStartedAt)).toBe(meta.renderMs);
    expect(recordGrokImageUsage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: job.jobId, inputImages: 3,
    }));
  });

  it('transcodes a staged JPEG to PNG instead of shipping mislabeled bytes', async () => {
    const { default: sharp } = await import('sharp');
    const completedListener = vi.fn();
    imageGenEvents.on('completed', completedListener);

    const job = await grok.generateImage({ prompt: 'a fox' });
    const jpegBytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    await mkdir(join(tmpdir(), `portos-grok-${job.jobId}`), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), jpegBytes);
    await closeChild(0, 0);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && completedListener.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completedListener).toHaveBeenCalledTimes(1);
    const written = await readFile(join(FAKE_IMAGES_DIR, job.filename));
    // PNG magic — the gallery file matches its .png extension.
    expect(written.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }, 10000);

  it('rejects a staged file that is not a real image (signature sniff)', async () => {
    const failedListener = vi.fn();
    imageGenEvents.on('failed', failedListener);

    const job = await grok.generateImage({ prompt: 'a fox' });
    // Grok wrote a text error where the PNG should be.
    await mkdir(join(tmpdir(), `portos-grok-${job.jobId}`), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), 'Error: could not generate');
    spawnCalls[0].child.exitCode = 0;
    spawnCalls[0].child.emit('close', 0, null);
    await vi.waitFor(() => expect(failedListener).toHaveBeenCalledTimes(1));
    expect(failedListener.mock.calls[0][0].error).toMatch(/non-image file/);
    // The rejected junk never reaches the gallery. Scratch-dir removal is
    // fire-and-forget alongside the 'failed' event (not awaited before it),
    // so give it a moment to land on disk rather than racing it.
    expect(existsSync(join(FAKE_IMAGES_DIR, job.filename))).toBe(false);
    const scratchDir = join(tmpdir(), `portos-grok-${job.jobId}`);
    await vi.waitFor(() => expect(existsSync(scratchDir)).toBe(false));
    expect(existsSync(scratchDir)).toBe(false);
  });

  it('fails with the stdout narration when grok exits 0 but wrote no file', async () => {
    const failedListener = vi.fn();
    imageGenEvents.on('failed', failedListener);

    await grok.generateImage({ prompt: 'a fox' });
    const child = spawnCalls[0].child;
    child.stdout.emit('data', Buffer.from('I cannot generate that image.\n'));
    child.exitCode = 0;
    child.emit('close', 0, null);
    await vi.waitFor(() => expect(failedListener).toHaveBeenCalledTimes(1));
    expect(failedListener.mock.calls[0][0].error).toMatch(/I cannot generate that image/);
  });

  it('fails with the stderr tail on a non-zero exit', async () => {
    const failedListener = vi.fn();
    imageGenEvents.on('failed', failedListener);

    await grok.generateImage({ prompt: 'a fox' });
    const child = spawnCalls[0].child;
    child.stderr.emit('data', Buffer.from('boom: auth expired\n'));
    await closeChild(0, 1);

    expect(failedListener).toHaveBeenCalledTimes(1);
    expect(failedListener.mock.calls[0][0].error).toMatch(/Exit code 1/);
    expect(failedListener.mock.calls[0][0].error).toMatch(/auth expired/);
  });

  it('fails cleanly when the binary cannot be spawned', async () => {
    const failedListener = vi.fn();
    imageGenEvents.on('failed', failedListener);

    await grok.generateImage({ prompt: 'a fox' });
    const child = spawnCalls[0].child;
    child.emit('error', new Error('ENOENT'));
    await flush();

    expect(failedListener).toHaveBeenCalledTimes(1);
    expect(failedListener.mock.calls[0][0].error).toMatch(/Failed to spawn grok/);
  });

  // Regression (#8915): the success-path tail dispatches its terminal SSE
  // frame and its `imageGenEvents.emit('completed', ...)` INDEPENDENTLY via
  // `dispatchTerminalEvent` — a throwing subscriber's res.write (a dead SSE
  // client) must not suppress the 'completed' event, which is what drives the
  // gallery index / peer-sync / job-queue settlement. (This used to instead
  // hit the shared finalizer's `force` escape hatch and flip a successful
  // render into a spurious 'failed' — see #6830 history — which was itself
  // only correct for a REAL post-processing throw, not a merely-best-effort
  // SSE write failing on an already-successful render.)
  it('still emits completed when a connected SSE client throws on the terminal complete frame', async () => {
    const completedListener = vi.fn();
    const failedListener = vi.fn();
    imageGenEvents.on('completed', completedListener);
    imageGenEvents.on('failed', failedListener);

    const job = await grok.generateImage({ prompt: 'a fox' });
    const fakePngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fakepngbody'),
    ]);
    await mkdir(join(tmpdir(), `portos-grok-${job.jobId}`), { recursive: true });
    await writeFile(stagingPathFor(job.jobId), fakePngBytes);

    // A subscriber whose res.write throws ONLY on the terminal 'complete'
    // frame — the exact window this regression covers. The earlier 'status'
    // replay-on-attach write must succeed so the render reaches that frame.
    const throwingClient = {
      writeHead: vi.fn(),
      write: vi.fn((msg) => {
        if (msg.includes('"type":"complete"')) throw new Error('subscriber write failed');
      }),
      end: vi.fn(),
      req: { on: vi.fn() },
    };
    grok.attachSseClient(job.jobId, throwingClient);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await closeChild(0, 0);

    await vi.waitFor(() => expect(completedListener).toHaveBeenCalledTimes(1), { timeout: 5000, interval: 50 });
    expect(failedListener).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('SSE client write failed'));
    errSpy.mockRestore();
  }, 10000);
});

describe('grok provider — noImageReason', () => {
  it('falls back to the enablement hint when grok said nothing usable', () => {
    expect(grok.noImageReason('')).toMatch(/Enable Grok Imagegen/);
    expect(grok.noImageReason('----\n12,345\n')).toMatch(/Enable Grok Imagegen/);
  });

  it('surfaces the last narration lines', () => {
    expect(grok.noImageReason('working…\nThat prompt violates policy.\n')).toMatch(/violates policy/);
  });
});

describe('grok provider — cancel', () => {
  it('cancel() requires a jobId', () => {
    expect(() => grok.cancel()).toThrow(/requires a jobId/);
  });

  it('cancel(jobId) SIGTERMs the matching child; cancelAll() sweeps every one', async () => {
    const a = await grok.generateImage({ prompt: 'one' });
    const b = await grok.generateImage({ prompt: 'two' });
    expect(grok.cancel(a.jobId)).toBe(true);
    expect(spawnCalls[0].child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawnCalls[1].child.kill).not.toHaveBeenCalled();
    expect(grok.cancelAll()).toBe(true);
    expect(spawnCalls[1].child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(grok.cancel(b.jobId)).toBe(true);
    await closeChild(0);
    await closeChild(1);
    // Everything finished — nothing left to cancel.
    expect(grok.cancel(a.jobId)).toBe(false);
    expect(grok.cancelAll()).toBe(false);
  });
});

describe('grok provider — checkConnection', () => {
  it('reports connected with the parsed version on exit 0', async () => {
    const p = grok.checkConnection({});
    await flush();
    const probe = spawnCalls[0];
    expect(probe.bin).toBe('grok');
    expect(probe.args).toEqual(['--version']);
    probe.child.stdout.emit('data', Buffer.from('grok 0.2.7\n'));
    probe.child.emit('close', 0, null);
    const status = await p;
    expect(status).toEqual({ connected: true, mode: 'grok', model: 'grok-cli 0.2.7' });
  });

  it('reports not-found when the spawn errors', async () => {
    const p = grok.checkConnection({ grokPath: '/nope/grok' });
    await flush();
    spawnCalls[0].child.emit('error', new Error('ENOENT'));
    const status = await p;
    expect(status.connected).toBe(false);
    expect(status.reason).toMatch(/not found/);
  });

  it('reports the exit code on a non-zero probe', async () => {
    const p = grok.checkConnection({});
    await flush();
    spawnCalls[0].child.emit('close', 3, null);
    const status = await p;
    expect(status.connected).toBe(false);
    expect(status.reason).toMatch(/exited 3/);
  });
});


it('settles admission rejection from the actual close event and clears the active slot', async () => {
  const job = await grok.generateImage({ prompt: 'admission failure' });
  const child = spawnCalls[0].child;
  const failed = new Promise(resolve => imageGenEvents.once('failed', resolve));
  admissionFault.error = new Error('injected publication admission refusal');
  try {
    child.emit('close', 0, null);
    expect((await failed).error).toContain('injected publication admission refusal');
    expect(grok.getActiveJob()).toBeNull();
    const response = { writeHead: vi.fn(), write: vi.fn(), end: vi.fn(), req: new EventEmitter() };
    expect(grok.attachSseClient(job.jobId, response)).toBe(true);
    expect(response.write.mock.calls[0][0]).toContain('injected publication admission refusal');
    response.req.emit('close');
  } finally { admissionFault.error = null; }
});

// #10749 — a launch that throws must settle through the job's own finalizer and
// release the job-owned scratch dir / prompt file, not leave a phantom
// 'running' job whose SSE stream never terminates and whose temp files leak.
describe('grok provider — launch refusal settlement', () => {
  const scratchDirFor = (jobId) => join(tmpdir(), `portos-grok-${jobId}`);
  const sseClient = () => ({ writeHead: vi.fn(), write: vi.fn(), end: vi.fn(), req: new EventEmitter() });
  const promptFileIn = (args = []) => {
    const path = args[args.indexOf('--prompt-file') + 1];
    return path && path !== '/dev/stdin' ? path : null;
  };

  it.each([
    // Node validates argv synchronously and throws before any child exists.
    ['a real Node argument refusal', { grokPath: 'grok\0probe' }, (seen) => spawn.mockImplementationOnce((bin, args, options) => {
      seen.args = args;
      return realSpawn(bin, args, options);
    }), /Failed to spawn/],
    ['a synthetic launch refusal', {}, (seen) => spawn.mockImplementationOnce((bin, args) => {
      seen.args = args;
      throw new Error('synthetic launch refusal');
    }), /synthetic launch refusal/],
  ])('settles %s once and removes its scratch dir and prompt file', async (_label, params, arrange, reason) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    const seen = {};
    arrange(seen);
    const job = await grok.generateImage({ prompt: 'synthetic', ...params });
    await vi.waitFor(() => expect(existsSync(scratchDirFor(job.jobId))).toBe(false));

    expect(spawnCalls).toHaveLength(0);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0]).toMatchObject({ mode: 'grok', generationId: job.jobId, error: expect.stringMatching(reason) });
    // Windows stages the prompt in a temp file; it must not outlive the refusal.
    const promptFile = promptFileIn(seen.args);
    if (promptFile) expect(existsSync(promptFile)).toBe(false);
    expect(grok.getActiveJob()).toBeNull();
    expect(grok.cancel(job.jobId)).toBe(false);
    const client = sseClient();
    expect(grok.attachSseClient(job.jobId, client)).toBe(true);
    expect(JSON.parse(client.write.mock.calls[0][0].replace(/^data: /, ''))).toMatchObject({ type: 'error', error: expect.stringMatching(reason) });
    client.req.emit('close');

    vi.advanceTimersByTime(SSE_CLEANUP_DELAY_MS);
    expect(grok.attachSseClient(job.jobId, sseClient())).toBe(false);
  });

  it('retains an unsettled maintenance blocker when the refused launch cannot remove its scratch dir', async () => {
    const jobId = 'grok-launch-refusal-cleanup';
    rmGuarded.mockRejectedValueOnce(Object.assign(new Error('Cleanup denied'), { code: 'EACCES' }));
    spawn.mockImplementationOnce(() => { throw new Error('synthetic launch refusal'); });
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    const permit = fixture.admission.admit('image', jobId);
    await permit.run(() => grok.generateImage({ jobId, prompt: 'synthetic' }));
    fixture.admission.begin({ reason: 'Drain renderer', owner: 'Operator' });
    await vi.waitFor(() => expect(rmGuarded).toHaveBeenCalledTimes(1));
    await flush();
    await permit.finish();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(fixture.admission.status()).toMatchObject({
      state: 'draining', blockers: expect.arrayContaining([expect.objectContaining({ resource: jobId, unsettled: true })]),
    });
    await realFiles.rmGuarded(scratchDirFor(jobId), { recursive: true, force: true });
  });

  it('terminates a live child whose setup fails and releases resources only after it physically closes', async () => {
    spawn.mockImplementationOnce((bin, args, options) => {
      const child = makeFakeChild();
      child.stdout.on = () => { throw new Error('synthetic stream setup failure'); };
      spawnCalls.push({ bin, args, cwd: options?.cwd, child, promptFromFile: null });
      return child;
    });
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    const job = await grok.generateImage({ prompt: 'synthetic' });
    const { child } = spawnCalls[0];
    child.pid = 4242;

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('error', new Error('signal delivery failed'));
    await flush();
    expect(failed).not.toHaveBeenCalled();
    expect(existsSync(scratchDirFor(job.jobId))).toBe(true);
    expect(grok.getActiveJob()).toMatchObject({ generationId: job.jobId });

    child.exitCode = 0;
    child.emit('close', 0, null);
    child.emit('close', 0, null);
    await vi.waitFor(() => expect(existsSync(scratchDirFor(job.jobId))).toBe(false));
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0].error).toMatch(/launch setup failed: synthetic stream setup failure/);
    expect(grok.getActiveJob()).toBeNull();
    expect(grok.cancel(job.jobId)).toBe(false);
  });
});

it('cancels during preparation before starting a render', async () => {
  const { imageGenEvents: events } = await import('../imageGenEvents.js');
  const failed = vi.fn();
  const completed = vi.fn();
  events.on('failed', failed);
  events.on('completed', completed);
  const jobId = 'preamble-cancel-imageGen-grok';
  const pending = grok.generateImage({ prompt: 'a quiet gate', jobId });
  expect(grok.cancel(jobId)).toBe('pending');
  await pending;
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(expect.objectContaining({ generationId: jobId, error: 'Canceled' })));
  expect(completed).not.toHaveBeenCalled();
  expect(spawnCalls).toHaveLength(0);
  expect(grok.cancel(jobId)).toBe(false);
});
