import { acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';

const spawnCalls = [];
const makeFakeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
};

vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawn: vi.fn((bin, args, options) => {
      const child = makeFakeChild();
      spawnCalls.push({ bin, args, cwd: options?.cwd, options, child });
      return child;
    }),
  };
});

// The install's agy model catalog, which generateImage reads (through a
// deferred import of services/provider/providers.js) to clamp the effort ladder and to
// re-point a rotated-out shipped default. Empty = "no catalog", the shape a
// fresh install / uninitialized toolkit produces.
const catalog = vi.hoisted(() => ({ models: [] }));
vi.mock('../provider/providers.js', () => ({
  getProviderById: async (id) => (id === 'antigravity-cli' ? { id, models: catalog.models, defaultModel: catalog.defaultModel } : null),
}));

const TEST_ROOT = join(tmpdir(), `portos-agy-test-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_ROOT, 'data-images');
const FAKE_DATA_DIR = join(TEST_ROOT, 'data');
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  actual.PATHS.images = FAKE_IMAGES_DIR;
  return {
    ...actual,
    ensureDir: vi.fn(async (dir) => mkdir(dir, { recursive: true })),
  };
});
const { recordAgyImageUsage } = vi.hoisted(() => ({ recordAgyImageUsage: vi.fn(async () => {}) }));
vi.mock('../agyMediaUsage.js', () => ({ recordAgyImageUsage }));

const agy = await import('./agy.js');
const { AGY_IMAGEGEN_DEFAULT_MODEL } = await import('../../lib/image/imageGenCapabilities.js');
const { imageGenEvents } = await import('../imageGenEvents.js');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const stagingPathFor = (jobId) => join(tmpdir(), `portos-agy-${jobId}`, 'output.png');

const closeChild = async (index = 0, code = 1) => {
  spawnCalls[index].child.exitCode = code;
  spawnCalls[index].child.emit('close', code, null);
  await flush();
};

beforeEach(async () => {
  catalog.models = [];
  spawnCalls.length = 0;
  imageGenEvents.removeAllListeners();
  agy._internals.setHarvestTimeoutForTests(10);
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
  await mkdir(FAKE_DATA_DIR, { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  agy._internals.setHarvestTimeoutForTests();
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
});

describe('agy image provider', () => {
  it('lists installed models after closing stdin', async () => {
    const pending = agy.listModels({ agyPath: '/opt/agy' });
    expect(spawnCalls[0].bin).toBe('/opt/agy');
    expect(spawnCalls[0].args).toEqual(['models']);
    expect(spawnCalls[0].child.stdin.end).toHaveBeenCalledTimes(1);
    spawnCalls[0].child.stdout.emit('data', 'gemini-image\ncustom/image-v2\n');
    spawnCalls[0].child.emit('close', 0, null);
    await expect(pending).resolves.toEqual({
      models: ['gemini-image', 'custom/image-v2'],
      error: null,
    });
  });

  // agy 2026-08 prints `<id>\t<Label>` rows, not the bare ids this parser was
  // originally written against — so every row failed the id test and the picker
  // reported "agy models returned no model ids" with a full, healthy catalog on
  // stdout. Transcribed verbatim from the real binary.
  it('lists models from the tab-labelled output agy prints today', async () => {
    const pending = agy.listModels({ agyPath: '/opt/agy' });
    spawnCalls[0].child.stdout.emit('data', [
      'gemini-3.6-flash-high\tGemini 3.6 Flash (High)',
      'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
      'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
      '',
    ].join('\n'));
    spawnCalls[0].child.emit('close', 0, null);
    await expect(pending).resolves.toEqual({
      models: ['gemini-3.6-flash-high', 'gemini-3.1-pro-high', 'claude-sonnet-4-6'],
      error: null,
    });
  });

  it('spawns listModels with safeChildProcessOptions, an unrefed timeout timer, and 1 MiB stdout/stderr caps', async () => {
    const prevMalloc = process.env.MallocStackLogging;
    process.env.MallocStackLogging = '1';
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const pending = agy.listModels({ agyPath: '/opt/agy' });
      const { options, child } = spawnCalls[0];
      expect(options.windowsHide).toBe(true);
      expect(options.env).toBeDefined();
      expect(options.env.MallocStackLogging).toBeUndefined();

      const timer = setTimeoutSpy.mock.results.at(-1)?.value;
      expect(timer?.hasRef?.()).toBe(false);

      // Oversized stdout past 1 MiB should keep the leading models and drop trailing overflow.
      const padding = ' '.repeat(1024 * 1024);
      child.stdout.emit('data', `gemini-image\n${padding}\n`);
      child.stdout.emit('data', 'late-overflow-model\n');
      child.emit('close', 0, null);
      await expect(pending).resolves.toEqual({
        models: ['gemini-image'],
        error: null,
      });

      // Oversized stderr on failure is capped at 1 MiB.
      const pendingErr = agy.listModels({ agyPath: '/opt/agy' });
      const errChild = spawnCalls[1].child;
      errChild.stderr.emit('data', 'e'.repeat(1024 * 1024 + 512));
      errChild.stderr.emit('data', 'MORE');
      errChild.emit('close', 1, null);
      const errResult = await pendingErr;
      expect(errResult.models).toEqual([]);
      expect(errResult.error.length).toBe(1024 * 1024);
      expect(errResult.error.endsWith('MORE')).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      if (prevMalloc === undefined) delete process.env.MallocStackLogging;
      else process.env.MallocStackLogging = prevMalloc;
    }
  });

  it('kills and resolves with a timeout error if listModels exceeds 15s', async () => {
    vi.useFakeTimers();
    const pending = agy.listModels({ agyPath: '/opt/agy' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(spawnCalls[0].child.kill).toHaveBeenCalledWith('SIGTERM');
    await expect(pending).resolves.toEqual({
      models: [],
      error: 'agy models timed out',
    });
  });

  it('spawns headlessly with the selected model and a directed one-image prompt', async () => {
    const job = await agy.generateImage({
      prompt: 'a fox beneath the stars',
      negativePrompt: 'watermark',
      model: 'gemini-3-pro-image',
    });

    expect(job.mode).toBe('agy');
    expect(job.model).toBe('gemini-3-pro-image');
    expect(spawnCalls).toHaveLength(1);
    const { bin, args } = spawnCalls[0];
    expect(bin).toBe('agy');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).toEqual(expect.arrayContaining(['--model', 'gemini-3-pro-image', '--print']));
    const prompt = args[args.indexOf('--print') + 1];
    expect(prompt).toContain('image-generator');
    expect(prompt).toContain('invoke_subagent');
    expect(prompt).toContain('generate_image');
    expect(prompt).toContain('exactly one image');
    expect(prompt).toContain('a fox beneath the stars');
    expect(prompt).toContain('Avoid: watermark');
    expect(prompt).toContain('working directory: output.png');
    expect(prompt).toContain('copy that file as-is to output.png');
    expect(prompt).not.toContain(stagingPathFor(job.jobId));
    expect(prompt).toContain('do not modify any code or workspace content');
    await closeChild();
  });

  // resolveImageInputPath requires the file to exist under PATHS.images.
  const stageGalleryImages = async (...names) => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    for (const name of names) await writeFile(join(FAKE_IMAGES_DIR, name), `fixture for ${name}`);
  };

  it('directs an init image at the tool ImagePaths parameter with a fidelity phrase', async () => {
    await stageGalleryImages('source.png');
    await agy.generateImage({
      prompt: 'edit this',
      initImagePath: 'source.png',
      initImageStrength: 0.1,
    });
    expect(spawnCalls).toHaveLength(1);
    const { args } = spawnCalls[0];
    const prompt = args[args.indexOf('--print') + 1];
    expect(prompt).toContain('ImagePaths');
    expect(prompt).toContain('in this order: input-1.png');
    expect(prompt).not.toContain(FAKE_IMAGES_DIR);
    expect(prompt).toContain('the source image to edit');
    // Low strength → composition-preserving fidelity phrase.
    expect(prompt).toMatch(/preserve composition/i);
    await closeChild();
  });

  it('stages a reference-only render in order and caps it at the tool 3-image limit', async () => {
    await stageGalleryImages('ref-a.png', 'ref-b.jpg', 'ref-c.webp', 'ref-d.png');
    await agy.generateImage({
      prompt: 'a fox',
      referenceImagePaths: ['ref-a.png', 'ref-b.jpg', 'ref-c.webp', 'ref-d.png'],
    });
    const { args } = spawnCalls[0];
    const prompt = args[args.indexOf('--print') + 1];
    expect(prompt).toContain('as input images (ImagePaths), in this order: input-1.png, input-2.jpg, input-3.webp\n');
    expect(prompt).not.toContain(FAKE_IMAGES_DIR);
    expect(prompt).not.toContain('ref-a.png');
    expect(await Promise.all(['input-1.png', 'input-2.jpg', 'input-3.webp'].map(name =>
      readFile(join(spawnCalls[0].cwd, name), 'utf8')))).toEqual([
      'fixture for ref-a.png', 'fixture for ref-b.jpg', 'fixture for ref-c.webp',
    ]);
    expect(existsSync(join(spawnCalls[0].cwd, 'input-4.png'))).toBe(false);
    expect(prompt).toContain('visual references');
    await closeChild();
  });

  it('still requires a prompt even with input images (Prompt is a required tool param)', async () => {
    await stageGalleryImages('source.png');
    await expect(agy.generateImage({
      prompt: '',
      initImagePath: 'source.png',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    expect(spawnCalls).toHaveLength(0);
  });

  // A catalog can outrun the install's PortOS version, retiring the shipped pin
  // under it (see AGY_IMAGEGEN_DEFAULT_MODEL for the incident). The default is
  // PortOS's own choice, so it re-points to the cheapest tier still listed.
  it('re-points the shipped default when the catalog no longer lists it', async () => {
    catalog.models = ['gemini-4.2-flash-high', 'gemini-4.2-flash-low', 'claude-sonnet-4-6'];
    const job = await agy.generateImage({
      prompt: 'a fox',
      model: AGY_IMAGEGEN_DEFAULT_MODEL,
      modelIsShippedDefault: true,
    });

    expect(job.model).toBe('gemini-4.2-flash-low');
    const { args } = spawnCalls[0];
    expect(args).toEqual(expect.arrayContaining(['--model', 'gemini-4.2-flash', '--effort', 'low']));
    expect(args).not.toContain(AGY_IMAGEGEN_DEFAULT_MODEL);
    await closeChild();
  });

  // With no model chosen anywhere, renders follow the Antigravity provider preset's default.
  it('drives with the preset default model when no agent model is chosen', async () => {
    catalog.models = ['gemini-5-neon-high', 'gemini-5-neon-medium', 'gemini-5-neon-low'];
    catalog.defaultModel = 'gemini-5-neon-medium';
    try {
      const job = await agy.generateImage({ prompt: 'a fox', model: AGY_IMAGEGEN_DEFAULT_MODEL, modelIsShippedDefault: true });
      expect(job.model).toBe('gemini-5-neon-medium');
      expect(spawnCalls[0].args).toEqual(expect.arrayContaining(['--model', 'gemini-5-neon', '--effort', 'medium']));
      await closeChild();
    } finally { delete catalog.defaultModel; }
  });

  it('leaves the model to agy when the preset default is the configured-default sentinel', async () => {
    catalog.models = ['antigravity-configured-default', 'gemini-5-neon-low'];
    catalog.defaultModel = 'antigravity-configured-default';
    try {
      const job = await agy.generateImage({ prompt: 'a fox', model: AGY_IMAGEGEN_DEFAULT_MODEL, modelIsShippedDefault: true });
      expect(job.model).toBeNull();
      expect(spawnCalls[0].args).not.toContain('--model');
      expect(spawnCalls[0].args).not.toContain('--effort');
      await closeChild();
    } finally { delete catalog.defaultModel; }
  });

  it('keeps a chosen model over the preset default', async () => {
    catalog.models = ['gemini-5-neon-medium', 'gemini-5-neon-low'];
    catalog.defaultModel = 'gemini-5-neon-medium';
    try {
      const job = await agy.generateImage({ prompt: 'a fox', model: 'gemini-5-neon-low' });
      expect(job.model).toBe('gemini-5-neon-low');
      await closeChild();
    } finally { delete catalog.defaultModel; }
  });

  it('explains a refused model or effort in one actionable line', () => {
    const refused = 'error: invalid model selection (--model "gemini-3.8-flash" --effort "low"): --effort is not supported for model "gemini-3.8-flash"';
    expect(agy.describeAgyFailure('', refused, 'gemini-3.8-flash-low')).toMatch(/^Agy refused the agent model gemini-3\.8-flash-low, so no image was made\..*Media Gen Settings/);
    expect(agy.describeAgyFailure('model foo is not recognized as a known model', '', null)).toMatch(/its default agent model/);
    expect(agy.describeAgyFailure('', 'rate limited', 'x')).toBeNull();
  });

  // A pin the USER typed is a deliberate choice: substituting it would render
  // something else under agy's name and bury agy's own "unknown model" error.
  // It rides through verbatim — with no --effort, since the catalog knows no
  // tiers for it and agy validates the PAIR.
  it('never substitutes a user-pinned model the catalog does not list', async () => {
    catalog.models = ['gemini-4.2-flash-low', 'claude-sonnet-4-6'];
    const job = await agy.generateImage({ prompt: 'a fox', model: 'private-build-low' });

    expect(job.model).toBe('private-build-low');
    const { args } = spawnCalls[0];
    expect(args).toEqual(expect.arrayContaining(['--model', 'private-build-low']));
    expect(args).not.toContain('--effort');
    await closeChild();
  });

  // The gate is PROVENANCE, not string equality: the same id is PortOS's to
  // re-point when it inherited it, and the user's to keep when they typed it.
  // resolveCloudProviderConfig is the only layer that still knows which.
  it('leaves the shipped id alone when the user pinned it themselves', async () => {
    catalog.models = ['gemini-4.2-flash-low'];
    const job = await agy.generateImage({
      prompt: 'a fox',
      model: AGY_IMAGEGEN_DEFAULT_MODEL,
      modelIsShippedDefault: false,
    });

    expect(job.model).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
    expect(spawnCalls[0].args).not.toContain('gemini-4.2-flash');
    await closeChild();
  });

  // agy rejects the PAIR, not the model: "gemini-3.1-pro has no 'medium'
  // effort (available: low, high)". The catalog is what narrows the ladder.
  it('clamps a baked effort tier the chosen base does not offer', async () => {
    catalog.models = ['gemini-3.1-pro-high', 'gemini-3.1-pro-low'];
    await agy.generateImage({ prompt: 'a fox', model: 'gemini-3.1-pro-medium' });

    const { args } = spawnCalls[0];
    expect(args).toEqual(expect.arrayContaining(['--model', 'gemini-3.1-pro', '--effort', 'low']));
    expect(args).not.toContain('medium');
    await closeChild();
  });

  it('rejects invalid custom model ids', async () => {
    await expect(agy.generateImage({
      prompt: 'a fox',
      model: 'model; rm -rf /',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    expect(spawnCalls).toHaveLength(0);
  });

  it('imports only a signature-verified directed PNG into the gallery', async () => {
    const completed = vi.fn();
    imageGenEvents.on('completed', completed);
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    for (const name of ['source.png', 'ref-a.png', 'ref-b.png', 'overflow.png']) await writeFile(join(FAKE_IMAGES_DIR, name), 'fake');
    const job = await agy.generateImage({
      prompt: 'a fox', initImagePath: join(FAKE_IMAGES_DIR, 'source.png'),
      referenceImagePaths: ['ref-a.png', 'ref-b.png', 'overflow.png'],
    });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fakepngbody'),
    ]);
    await writeFile(stagingPathFor(job.jobId), png);
    const releaseCut = await acquireBackupSnapshotCut();
    try {
    await closeChild(0, 0);
      await new Promise(resolve => setImmediate(resolve));
      expect(existsSync(join(FAKE_IMAGES_DIR, job.filename)), 'provider completion must wait outside a held snapshot').toBe(false);
    } finally { releaseCut(); }

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && completed.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(completed).toHaveBeenCalledTimes(1);
    expect(existsSync(join(FAKE_IMAGES_DIR, job.filename))).toBe(true);
    expect(await readFile(join(FAKE_IMAGES_DIR, job.filename))).toEqual(png);
    const sidecar = JSON.parse(await readFile(join(FAKE_IMAGES_DIR, `${job.jobId}.metadata.json`), 'utf8'));
    // Provenance records the FIXED server-side image model, distinct from the
    // agent/session model that drove the CLI (#3231).
    expect(sidecar.imageModel).toBe('imagen-3.0-generate-002');
    const { args } = spawnCalls[0];
    expect(sidecar.sentPrompt).toBe(args[args.indexOf('--print') + 1]);
    expect(sidecar.initImageFilename).toBe('source.png');
    expect(sidecar.inputProvenance).toBe('cli-requested');
    expect(sidecar.referenceImageFilenames).toEqual(['ref-a.png', 'ref-b.png']);
    expect(recordAgyImageUsage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: job.jobId, inputImages: 3,
    }));
  });

  // agy is a coding agent: when generate_image is quota-exhausted it can still
  // satisfy "a PNG exists at this path" by writing a script that draws one. The
  // bytes pass the signature gate, so the residue left by the script is what
  // catches it (see fabricationGuard.js).
  it('rejects a PNG the agent drew with code instead of generate_image', async () => {
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    const job = await agy.generateImage({ prompt: 'a character sheet' });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('drawn by matplotlib'),
    ]);
    await writeFile(stagingPathFor(job.jobId), png);
    await writeFile(join(tmpdir(), `portos-agy-${job.jobId}`, 'render_sheet.py'), 'import matplotlib');
    await closeChild(0, 0);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && failed.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0].error).toContain('drawn by code');
    expect(existsSync(join(FAKE_IMAGES_DIR, job.filename))).toBe(false);
  });

  it('forbids fabricating the image by any other means', () => {
    const prompt = agy._internals.buildAgyPrompt({ prompt: 'a fox' });
    expect(prompt).toContain('Only the built-in image-generator subagent or generate_image tool may produce this image');
    expect(prompt).toContain('Reporting the failure is the correct outcome');
  });

  it('never states pixel dimensions, which generate_image cannot honor', () => {
    // AspectRatio is the only size knob (#3231). A "target dimensions" line is
    // an unsatisfiable instruction that invites the agent to reach for code —
    // and it leaked into the artwork as a rendered caption.
    const prompt = agy._internals.buildAgyPrompt({
      prompt: 'a fox', width: 832, height: 1216,
    });
    expect(prompt).not.toContain('832');
    expect(prompt).not.toContain('1216');
    expect(prompt).toContain('Pass AspectRatio "2:3" to image-generator (or generate_image).');
  });

  // The tool's AspectRatio parameter defaults to '1:1', so a render that names
  // only pixel dimensions comes back square no matter what was asked for —
  // measured against agy 1.1.8 (1024×1024 with no ratio, 1376×768 with 16:9).
  // These lock the directive in place; without it, wide comic pages silently
  // render square.
  describe('buildAgyPrompt aspect ratio', () => {
    const build = (width, height) => agy._internals.buildAgyPrompt({
      prompt: 'a fox', width, height,
    });

    it.each([
      [1024, 1024, '1:1'],
      [1920, 1080, '16:9'],
      [1080, 1920, '9:16'],
      [1024, 768, '4:3'],
      [768, 1024, '3:4'],
      [1500, 1000, '3:2'],
      [1000, 1500, '2:3'],
    ])('directs the nearest supported ratio for %ix%i', (width, height, ratio) => {
      expect(build(width, height)).toContain(`Pass AspectRatio "${ratio}" to image-generator (or generate_image).`);
    });

    it('snaps an unsupported ratio to the closest supported one', () => {
      // 21:9 ultrawide has no exact match — 16:9 is nearest.
      expect(build(2560, 1080)).toContain('Pass AspectRatio "16:9" to image-generator (or generate_image).');
    });

    it('omits the directive entirely when dimensions are absent', () => {
      const prompt = agy._internals.buildAgyPrompt({ prompt: 'a fox' });
      expect(prompt).not.toContain('AspectRatio');
    });

    it('keeps the ratio directive out of the image prompt line', () => {
      // Anything on the "Image prompt:" line becomes part of what gets drawn —
      // a directive that leaks in there is rendered as content.
      const promptLine = build(1920, 1080).split('\n').find((l) => l.startsWith('Image prompt:'));
      expect(promptLine).toBe('Image prompt: a fox');
    });
  });

  it('fails closed when the directed output is not an image', async () => {
    const failed = vi.fn();
    imageGenEvents.on('failed', failed);
    const job = await agy.generateImage({ prompt: 'a fox' });
    await writeFile(stagingPathFor(job.jobId), 'not an image');
    await closeChild(0, 0);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && failed.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(failed).toHaveBeenCalledTimes(1);
    expect(existsSync(join(FAKE_IMAGES_DIR, job.filename))).toBe(false);
  });
});
