import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ root: null, calls: [], staged: [], providers: {} }));

vi.mock('../../lib/paths.js', async (importOriginal) => {
  const original = await importOriginal();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  state.root = await mkdtemp(joinPath(tmpdir(), 'mood-refine-test-'));
  return {
    ...original,
    PATHS: { ...original.PATHS, images: joinPath(state.root, 'images'), imageRefs: joinPath(state.root, 'image-refs') },
  };
});
vi.mock('../provider/providers.js', () => ({
  getProviderById: vi.fn(async (id) => state.providers[id] || null),
}));
vi.mock('../aiProvider.js', () => ({
  resolveAPIProvider: vi.fn(async () => state.providers.api),
  parseLLMJSON: (text) => JSON.parse(text),
}));
vi.mock('../promptRunner.js', () => ({
  assertProvider: (provider, { message }) => { if (!provider) throw new Error(message); },
  assertVisionRunUsedImages: vi.fn(),
  runPromptThroughProvider: vi.fn(async (args) => {
    state.calls.push(args);
    state.staged.push(args.cwd ? await readdir(args.cwd) : null);
    return { text: JSON.stringify(state.answer), provider: args.provider, model: 'model-x' };
  }),
}));

const { mergeReferencePalette, previewBoardTasteRefine, refineBoardTaste } = await import('./refineTaste.js');

const demoAnswer = {
  feels: 'phosphor at dusk',
  rules: ['ground covers 60% of the frame', 'status lamps sit in the top 10%', 'type stays under 3 sizes'],
  avoid: ['pure white'],
  signature: 'a curved glass bezel',
  application: 'CORE: a desk terminal',
  roles: ['ground', 'ink'],
  tokens: { ground: '#1a1a1c', surface: '#1a1a1c', ink: '#c8c4b8', inkSoft: '#c8c4b8', line: '#1a1a1c', accent: '#c8c4b8', font: 'mono', radius: '2px' },
  css: '.shell { display: grid; }',
  regions: [
    { id: 'palette', name: 'Palette · phosphor', html: '<div>ground</div>' },
    { id: 'fonts', name: 'Fonts · mono', html: '<div>Aa</div>' },
    { id: 'type', name: 'Type scale · readout', html: '<p>Ready</p>' },
    { id: 'signature', name: 'Signature · bezel', html: '<div>glass</div>' },
    { id: 'widget', name: 'Widget · command row', html: '<div>ready</div>' },
    { id: 'application', name: 'Application · CORE', html: '<div class="shell"><nav>CORE</nav><main><p>phosphor ready, command row live</p></main></div>' },
  ],
};

function makeBoard() {
  return {
    id: 'mb-1',
    items: [
      { id: 'p1', type: 'image', mediaKey: 'image:one.png' },
      { id: 'p2', type: 'image', mediaKey: 'image:two.jpg' },
      { id: 'remote', type: 'image', imageUrl: 'https://example.com/x.png' },
    ],
    taste: {
      feels: 'old feel', rules: ['a 1', 'b 2', 'c 3'], avoid: [], signature: 'sig', application: 'OLD app',
      palette: [{ hex: '#1a1a1c', share: 0.6, role: 'ground' }, { hex: '#c8c4b8', share: 0.2, role: 'ink' }],
      measured: true, sampledItemCount: 2, sourceItemIds: ['p1', 'p2'], imageItemIds: ['p1', 'p2', 'remote'],
      demoHtml: '<!doctype html><html><body><section class="application taste-root">OLD</section></body></html>',
      extractedAt: '2026-12-01T00:00:00.000Z',
    },
  };
}

beforeEach(async () => {
  state.calls = [];
  state.staged = [];
  state.answer = demoAnswer;
  state.providers = {
    api: { id: 'api', name: 'API', type: 'api', enabled: true },
    'claude-tui': { id: 'claude-tui', name: 'Claude TUI', type: 'tui', command: 'claude', enabled: true },
    off: { id: 'off', type: 'tui', command: 'claude', enabled: false },
  };
  await mkdir(join(state.root, 'images'), { recursive: true });
  await writeFile(join(state.root, 'images', 'one.png'), 'pin one');
  await writeFile(join(state.root, 'images', 'two.jpg'), 'pin two');
  await writeFile(join(state.root, 'images', 'ref.webp'), 'reference');
});
afterAll(() => rm(state.root, { recursive: true, force: true }));

describe('refineBoardTaste', () => {
  it('attaches the picked pins and reference to a provider that reads images natively', async () => {
    const taste = await refineBoardTaste({
      board: makeBoard(), providerId: 'api', itemIds: ['p2'], instructions: 'Make the nav denser', referenceImage: 'ref.webp',
    });
    const [call] = state.calls;
    expect(call.screenshots).toEqual([join(state.root, 'images', 'two.jpg'), join(state.root, 'images', 'ref.webp')]);
    expect(call.toolFree).toBe(true);
    expect(call.allowFallback).toBe(true);
    expect(call.cwd).toBeUndefined();
    expect(call.maxTokens).toBeUndefined();
    expect(call.outputReserveTokens).toBeUndefined();
    expect(call.source).toBe('mood-board-refine-taste');
    expect(call.prompt).toContain('Make the nav denser');
    expect(call.prompt).toContain('OLD');
    expect(taste.demoHtml).toContain('CORE');
    expect(taste.imageItemIds).toEqual(['p1', 'p2', 'remote']);
    expect(taste.providerId).toBe('api');
  });

  it('hands a TUI agent copies in its working folder and names them in the prompt', async () => {
    await refineBoardTaste({ board: makeBoard(), providerId: 'claude-tui', itemIds: ['p1', 'p2'], instructions: 'Warmer' });
    const [call] = state.calls;
    expect(call.screenshots).toBeUndefined();
    expect(call.toolFree).toBe(false);
    expect(call.allowFallback).toBe(false);
    expect(state.staged[0].sort()).toEqual(['pin-1.png', 'pin-2.jpg']);
    expect(call.prompt).toContain('./pin-1.png');
    expect(call.prompt).toContain('./pin-2.jpg');
    expect(existsSync(call.cwd)).toBe(false);
  });

  it('leaves camera tags out of the copies it hands the agent', async () => {
    const photo = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#804020' } })
      .withExif({ IFD0: { Make: 'SyntheticCamera' } }).jpeg().toBuffer();
    await writeFile(join(state.root, 'images', 'two.jpg'), photo);
    const { runPromptThroughProvider } = await import('../promptRunner.js');
    let staged;
    vi.mocked(runPromptThroughProvider).mockImplementationOnce(async ({ cwd }) => {
      staged = await readFile(join(cwd, 'pin-1.jpg'));
      return { text: JSON.stringify(state.answer), model: 'model-x' };
    });
    await refineBoardTaste({ board: makeBoard(), providerId: 'claude-tui', itemIds: ['p2'], instructions: 'Warmer' });
    expect(staged.includes('SyntheticCamera')).toBe(false);
  });

  it('sends exactly the prompt the preview shows', async () => {
    const input = { providerId: 'claude-tui', itemIds: ['p1'], instructions: 'Keep the bezel' };
    const preview = await previewBoardTasteRefine({ board: makeBoard(), ...input });
    await refineBoardTaste({ board: makeBoard(), ...input });
    expect(state.calls[0].prompt).toBe(preview.sentPrompt);
    expect(preview.imageDelivery).toBe('files');
    expect(preview.promptAdditions.map((part) => part.id)).toContain('refine-current-demo');
    expect(preview.images).toEqual([{ kind: 'pin', label: 'Pin 1', file: 'pin-1.png', itemId: 'p1' }]);
  });

  it('refuses a board without a demo, a pin with no local file, and a disabled provider', async () => {
    const bare = { ...makeBoard(), taste: null };
    await expect(refineBoardTaste({ board: bare, providerId: 'api', instructions: 'x' })).rejects.toMatchObject({ code: 'NO_DESIGN_DEMO' });
    await expect(refineBoardTaste({ board: makeBoard(), providerId: 'api', itemIds: ['remote'], instructions: 'x' }))
      .rejects.toMatchObject({ code: 'REFINE_PIN_NOT_LOCAL' });
    await expect(refineBoardTaste({ board: makeBoard(), providerId: 'off', instructions: 'x' }))
      .rejects.toMatchObject({ code: 'REFINE_PROVIDER_UNAVAILABLE' });
    await expect(refineBoardTaste({ board: makeBoard(), providerId: 'api', referenceImage: 'missing.png', instructions: 'x' }))
      .rejects.toMatchObject({ code: 'REFINE_REFERENCE_NOT_FOUND' });
    expect(state.calls).toHaveLength(0);
  });

  it('removes the scratch folder when an image cannot be copied into it', async () => {
    await mkdir(join(state.root, 'images', 'folder.png'), { recursive: true });
    const board = { ...makeBoard(), items: [{ id: 'dir', type: 'image', mediaKey: 'image:folder.png' }] };
    const staged = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('portos-mood-refine-')).sort();
    const before = await staged();
    await expect(refineBoardTaste({ board, providerId: 'claude-tui', itemIds: ['dir'], instructions: 'x' })).rejects.toThrow();
    expect(await staged()).toEqual(before);
    expect(state.calls).toHaveLength(0);
  });

  it('rejects an answer that cannot rebuild the demo', async () => {
    state.answer = { ...demoAnswer, regions: demoAnswer.regions.filter((region) => !region.name.startsWith('Application')) };
    await expect(refineBoardTaste({ board: makeBoard(), providerId: 'api', instructions: 'x' })).rejects.toMatchObject({ code: 'TASTE_BAD_JSON' });
  });
});

describe('mergeReferencePalette', () => {
  it('weighs the reference equally with the board and keeps every board color', () => {
    const merged = mergeReferencePalette(
      [{ hex: '#111111', share: 0.8, role: 'ground' }, { hex: '#222222', share: 0.2, role: 'ink' }],
      [{ hex: '#ff0000', share: 0.92 }, { hex: '#111111', share: 0.08 }],
    );
    expect(merged).toEqual([
      { hex: '#ff0000', share: 0.46 },
      { hex: '#111111', share: 0.44 },
      { hex: '#222222', share: 0.1 },
    ]);
    expect(mergeReferencePalette([{ hex: '#111111', share: 1, role: 'g' }], [])).toEqual([{ hex: '#111111', share: 1 }]);
  });
});
