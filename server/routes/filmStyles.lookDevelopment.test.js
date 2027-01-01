import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import {
  COOL_EXTERIOR_PALETTE, COOL_EXTERIOR_VISION, MANUAL_PREVIEW_BODY, WARM_INTERIOR_PALETTE,
} from '../lib/film/look/fixtures/lookDevelopmentFixture.js';
import { filmLookPreset } from '../lib/film/filmLook.js';

// Two placeholder gallery files stand for the operator's frames; measurement and the model are doubled.
const GALLERY = { 'reference-exterior.png': COOL_EXTERIOR_PALETTE, 'take-interior.png': WARM_INTERIOR_PALETTE };
vi.mock('../lib/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveGalleryImage: vi.fn((name) => (Object.hasOwn(GALLERY, name) ? `/gallery/${name}` : null)),
}));
vi.mock('../services/moodBoard/extractTaste.js', () => ({
  measureImagePalette: vi.fn(async (path) => [...(GALLERY[path.replace('/gallery/', '')] || [])]),
  boardItemImagePath: vi.fn(() => null),
}));
vi.mock('../services/moodBoard/index.js', () => ({
  getBoard: vi.fn(async (id) => (id === 'board-a' ? { id, items: [{ id: 'pin-1', type: 'text' }] } : null)),
}));
vi.mock('../services/aiProvider.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveAPIProvider: vi.fn(async () => ({ id: 'vision-api', type: 'api' })),
}));
vi.mock('../services/promptRunner.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runPromptThroughProvider: vi.fn(async () => ({ text: JSON.stringify(COOL_EXTERIOR_VISION), model: 'vlm-test' })),
}));

const promptRunner = await import('../services/promptRunner.js');
const { default: filmStylesRoutes } = await import('./filmStyles.js');
const { buildLookPlan } = await import('../lib/film/look/lookDevelopment.js');

const app = express();
app.use(express.json());
app.use('/api/film-styles', filmStylesRoutes);
app.use(errorMiddleware);
const preview = (body) => request(app).post('/api/film-styles/look-development/preview').send(body);

const SKILL = join(import.meta.dirname, '../../.agents/skills/portos-look-development/SKILL.md');
const skillExamples = () => [...readFileSync(SKILL, 'utf8').matchAll(/```json look-preview\n(.+)\n```/g)].map(([, json]) => JSON.parse(json));

beforeEach(() => vi.clearAllMocks());

describe('POST /api/film-styles/look-development/preview', () => {
  it('answers the documented skill examples from the fixture without calling a model', async () => {
    const examples = skillExamples();
    expect(examples).toHaveLength(2);
    expect(examples[0]).toEqual(MANUAL_PREVIEW_BODY);
    const [withTake, noFootage] = await Promise.all(examples.map(preview));
    expect(withTake.status).toBe(200);
    expect(withTake.body.inputs).toMatchObject({ external: [], cost: 'none', prompt: null });
    expect(withTake.body.suggestions.map((s) => s.element).sort()).toEqual(['table lamp', 'window']);
    expect(withTake.body.filmLook.changes.find((c) => c.id === 'warmth').after).toBeLessThan(0);
    expect(noFootage.status).toBe(200);
    expect(noFootage.body.source).toBeNull();
    expect(noFootage.body.captureBrief.length).toBeGreaterThan(0);
    expect(promptRunner.runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('returns the same values the shared plan builder gives the editors', async () => {
    const response = await preview(MANUAL_PREVIEW_BODY);
    const direct = buildLookPlan({
      mode: 'manual',
      reference: { kind: 'image', label: 'reference-exterior.png', palette: COOL_EXTERIOR_PALETTE },
      source: { kind: 'image', label: 'take-interior.png', palette: WARM_INTERIOR_PALETTE },
      manual: MANUAL_PREVIEW_BODY.manual,
      scope: MANUAL_PREVIEW_BODY.scope,
    });
    expect(response.body.filmLook).toEqual(direct.filmLook);
    expect(response.body.breakdown).toEqual(direct.breakdown);
  });

  it('starts from the preset of a current look sent by name (#28422)', async () => {
    const response = await preview({ ...MANUAL_PREVIEW_BODY, current: { filmLook: { preset: 'vhs' } } });
    expect(response.status).toBe(200);
    expect(response.body.filmLook.base).toEqual(filmLookPreset('vhs'));
  });

  it('runs the chosen vision model with both frames, shows the sent prompt and keeps identity out', async () => {
    const response = await preview({ ...MANUAL_PREVIEW_BODY, mode: 'vision', providerId: 'vision-api', model: 'vlm-test' });
    expect(response.status).toBe(200);
    const call = promptRunner.runPromptThroughProvider.mock.calls[0][0];
    expect(call).toMatchObject({ source: 'film-look-development', screenshots: ['/gallery/reference-exterior.png', '/gallery/take-interior.png'] });
    expect(response.body.inputs).toMatchObject({ cost: 'provider', prompt: call.prompt, external: [{ provider: 'vision-api', model: 'vlm-test', images: 2 }] });
    expect(response.body.inputs.promptAdditions.map((a) => a.id)).toEqual(['creative-latitude']);
    expect(JSON.stringify([response.body.guidance, response.body.relight])).not.toMatch(/violinist|music stand|two-shot/i);
    expect(response.body.unsupported.map((u) => u.id)).toContain('set-dressing');
  });

  it('refuses frames outside the gallery and vision without a reference', async () => {
    const missing = await preview({ ...MANUAL_PREVIEW_BODY, source: { kind: 'image', filename: 'not-here.png' } });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('LOOK_FRAME_NOT_FOUND');
    const traversal = await preview({ ...MANUAL_PREVIEW_BODY, reference: { kind: 'image', filename: '../secrets.png' } });
    expect(traversal.status).toBe(400);
    const unknownPin = await preview({ reference: { kind: 'mood-board-item', boardId: 'board-a', itemId: 'pin-9' } });
    expect(unknownPin.status).toBe(404);
    const textPin = await preview({ reference: { kind: 'mood-board-item', boardId: 'board-a', itemId: 'pin-1' } });
    expect(textPin.body.code).toBe('LOOK_FRAME_NOT_LOCAL');
    expect((await preview({ mode: 'vision', reference: null })).status).toBe(400);
    expect((await preview({ scope: { kind: 'shot' } })).status).toBe(400);
  });
});
