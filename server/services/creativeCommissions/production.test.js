import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creativeCommissionCreateSchema } from '../../lib/creative/creativeCommissionValidation.js';
import { fileCommissionCast, fileCommissionRenders, resolveCommissionProduction } from './production.js';
import { designPrompt, parseDesigns } from './productionPlan.js';

const io = vi.hoisted(() => ({
  track: vi.fn(), board: vi.fn(), target: vi.fn(), cards: vi.fn(), lookup: vi.fn(), link: vi.fn(), create: vi.fn(), own: vi.fn(), update: vi.fn(), destination: vi.fn(), file: vi.fn(),
}));
vi.mock('../tracks/index.js', () => ({ getTrack: io.track }));
vi.mock('../moodBoard/db.js', () => ({ getBoard: io.board }));
vi.mock('../moodBoard/logic.js', () => ({ boardItemLocalImage: item => item.asset }));
vi.mock('../creativeStyleSources.js', () => ({ styleReferenceImagePaths: () => ['path'] }));
vi.mock('../imageTo3d/models.js', () => ({ assertTargetReady: io.target }));
vi.mock('../imageTo3d/targets.js', () => ({ detectHostCapabilities: async () => ({}) }));
vi.mock('../catalogDB/ingredients.js', () => ({ getIngredientCards: io.cards, getIngredientsByRequestedIds: io.lookup, createIngredient: io.create }));
vi.mock('../catalogDB/refs.js', () => ({ linkIngredientsToCreativeDirector: io.link }));
vi.mock('../catalog/catalogDB.js', () => ({ cdRefRoleForType: type => type }));
vi.mock('../catalog/catalogPrimitives.js', () => ({ createOwnedPrimitive: io.own }));
vi.mock('../creativeDirector/local.js', () => ({ updateProject: io.update }));
vi.mock('../mediaCollections.js', () => ({ findOrCreateUniverseCollection: io.destination, bulkUpdateCollectionItems: io.file }));

const universe = { universeId: 'u-1', universeName: 'Islands', canon: 'Boats fly.' };
const existing = { type: 'character', source: 'existing', ingredientId: 'cat-chr-old' };
const keeper = { type: 'character', id: 'cat-chr-keeper', name: 'Keeper', payload: { physicalDescription: 'Gold hat' } };
const commission = (production, constraints = { universeId: universe.universeId }) => creativeCommissionCreateSchema.parse({
  name: 'The crossing', targetAbility: 'video', schedule: { kind: 'DAILY', atLocalTime: '08:00' },
  brief: { intent: 'Sail home', constraints, production },
});

beforeEach(() => {
  vi.clearAllMocks();
  io.cards.mockResolvedValue([{ ...keeper, id: existing.ingredientId, canonicalId: keeper.id, thumbnailKey: 'gold.png' }]);
  io.lookup.mockResolvedValue(new Map([[keeper.id, keeper]]));
  io.own.mockImplementation(async input => input);
  io.create.mockImplementation(async input => input);
});

describe('commission catalog production', () => {
  it('refuses invalid mixtures and model-authored identity fields at the configuration boundary', () => {
    for (const subjects of [
      [existing, existing], [{ type: 'object', source: 'new', count: 12 }, existing],
      [{ ...existing, type: 'idea' }], [{ ...existing, source: 'temporary' }], [{ ...existing, source: 'new' }],
      [{ ...existing, sheet: true }],
    ]) expect(() => commission({ subjects })).toThrow();
    expect(() => commission({ fileInUniverse: true }, {})).toThrow();
    expect(() => commission({ openingFrame: true, references: { mode: 'auto', modelId: 'stale' } })).toThrow();
  });

  it('stops before planning if the chosen destination or a subject disappeared, changed type or merged', async () => {
    const input = commission({ subjects: [existing], fileInUniverse: true });
    await expect(resolveCommissionProduction(input, {})).rejects.toThrow(/universe/);
    await expect(resolveCommissionProduction(commission({ destination: 'film' }, { moodBoardId: 'gone' }), {})).rejects.toThrow(/style board/);
    io.cards.mockResolvedValueOnce([]);
    await expect(resolveCommissionProduction(input, universe)).rejects.toThrow(/missing/);
    io.cards.mockResolvedValueOnce([{ ...keeper, type: 'place', id: existing.ingredientId }]);
    await expect(resolveCommissionProduction(input, universe)).rejects.toThrow(/changed type/);
    io.cards.mockResolvedValueOnce([{ ...keeper, id: existing.ingredientId, canonicalId: keeper.id }, keeper]);
    await expect(resolveCommissionProduction(commission({ subjects: [existing, { ...existing, ingredientId: keeper.id }] }), universe))
      .rejects.toThrow(/same catalog entry/);
    expect(io.own).not.toHaveBeenCalled();
  });

  it('expands quantities, links the chosen identity and saves only requested inventions, once across a partial failure', async () => {
    const input = commission({ fileInUniverse: true, openingFrame: true, subjects: [
      existing, { type: 'character', source: 'new', count: 2, sheet: true },
      { type: 'place', source: 'temporary' }, { type: 'object', source: 'new' },
    ] });
    const production = await resolveCommissionProduction(input, universe);
    expect(production.subjects[0]).toMatchObject({ name: 'Keeper', description: 'Gold hat', thumbnail: 'gold.png', ingredientId: keeper.id });
    const designs = ['Pilot', 'Deckhand', 'Lagoon', 'Compass'].map((name, i) => ({ slot: i + 2, name, description: 'Golden ' + name }));
    const subjects = parseDesigns(JSON.stringify({ designs }), { commissionProduction: production });
    expect(subjects[3].ingredientId).toBeUndefined();
    expect(io.own).not.toHaveBeenCalled();
    const project = { id: 'cd-1', commissionProduction: { ...production, subjects } };
    io.link.mockRejectedValueOnce(new Error('Offline'));
    await expect(fileCommissionCast(project)).rejects.toThrow('Offline');
    expect(io.update).not.toHaveBeenCalled();
    const added = io.own.mock.calls.map(([entry]) => entry);
    expect(added.map(x => x.name)).toEqual(['Pilot', 'Deckhand', 'Compass']);
    expect(added[0].payload).toEqual({ physicalDescription: 'Golden Pilot' });
    expect(added[2].payload).toEqual({ description: 'Golden Compass' });
    for (const [entry, id, key] of io.own.mock.calls) {
      expect(id).toBe('u-1');
      expect(key).toContain(entry.id);
    }
    io.lookup.mockResolvedValueOnce(new Map([keeper, ...added].map(row => [row.id, row])));
    await fileCommissionCast(project);
    expect(io.own).toHaveBeenCalledTimes(3);
    expect(io.link).toHaveBeenLastCalledWith(project.id, [keeper, ...added]);
    const patch = io.update.mock.calls[0][1];
    expect(patch.cast.map(x => x.name)).toEqual(['Keeper', 'Pilot', 'Deckhand', 'Compass']);
    expect(patch.commissionProduction.castFiled).toBe(true);
    expect(io.create).not.toHaveBeenCalled();
  });

  it('samples each expanded slot from a single board read, keeping the separate cinematography board', async () => {
    io.board.mockResolvedValue({ name: 'Shapes', items: [
      { id: 'remote', type: 'link', url: 'https://example.invalid' },
      { id: 'pin', type: 'text', text: 'Copper buttons' },
    ] });
    const production = await resolveCommissionProduction(commission({
      destination: 'film', subjects: [{ source: 'new', type: 'character', count: 2, sampleBoardId: 'shapes' }],
    }), { ...universe, moodBoardId: 'light' });
    expect(io.board).toHaveBeenCalledExactlyOnceWith('shapes');
    expect(production.moodBoardId).toBe('light');
    expect(production.subjects.map(s => s.sample.itemId)).toEqual(['pin', 'pin']);
    const prompt = designPrompt({ directive: { goal: 'Go' }, commissionProduction: production });
    expect(prompt).toContain('Copper buttons');
    expect(prompt).not.toContain('https://');
    io.board.mockResolvedValueOnce({ items: [] });
    await expect(resolveCommissionProduction(commission({ subjects: [{ ...existing, sampleBoardId: 'empty' }] }), {})).rejects.toThrow(/usable items/);
  });

  it('gives the designer the whole catalog description of an existing subject', async () => {
    const physicalDescription = 'Gold hat. '.repeat(180).trim();
    io.cards.mockResolvedValue([{ ...keeper, payload: { physicalDescription } }]);
    const production = await resolveCommissionProduction(commission({ subjects: [{ ...existing, ingredientId: keeper.id }] }), universe);
    expect(production.subjects[0].description).toBe(physicalDescription);
  });

  it('requires a sheet for image-only samples and preserves their local reference', async () => {
    const asset = { kind: 'image', filename: 'pin.png' };
    io.board.mockResolvedValue({ items: [{ id: 'pin', type: 'image', asset }] });
    const subject = { ...existing, sampleBoardId: 'art' };
    await expect(resolveCommissionProduction(commission({ subjects: [subject] }), {})).rejects.toThrow(/only has pictures/);
    const production = await resolveCommissionProduction(commission({ openingFrame: true, subjects: [{ ...subject, sheet: true }] }), {});
    expect(production.subjects[0].sample.image).toEqual(asset);
  });

  it('rejects missing music before starting the video and keeps a playable library track', async () => {
    const config = { destination: 'music-video-project', trackId: 'track-1' };
    expect(() => commission({ ...config, destination: 'film' })).toThrow();
    io.track.mockResolvedValueOnce(null).mockResolvedValueOnce({ audioFilename: 'song.wav' });
    await expect(resolveCommissionProduction(commission(config), {})).rejects.toThrow(/no audio/);
    await expect(resolveCommissionProduction(commission(config), {})).resolves.toMatchObject(config);
  });

  it('checks the 3D generator before paying for a source image', async () => {
    io.target.mockImplementationOnce(() => { throw new Error('Missing generator'); });
    await expect(resolveCommissionProduction({ targetAbility: 'image', brief: {
      production: { destination: 'image-to-3d', model3dTarget: 'trellis2', subjects: [] },
    } }, {})).rejects.toThrow('Missing generator');
    expect(io.target).toHaveBeenCalledWith('trellis2', {});
  });

  it('can save to the catalog alone when the universe supplies only a look', async () => {
    const production = await resolveCommissionProduction(commission({ subjects: [{ type: 'place', source: 'new' }] }), universe);
    const subjects = parseDesigns('{"designs":[{"slot":1,"name":"Bay","description":"Still water"}]}', { commissionProduction: production });
    await fileCommissionCast({ id: 'cd-1', commissionProduction: { ...production, subjects } });
    expect(io.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'place', name: 'Bay' }));
    expect(io.own).not.toHaveBeenCalled();
  });

  it('files the actual sheet, opening frame and clip under both the commission and universe', async () => {
    io.destination.mockResolvedValue({ id: 'world' });
    await fileCommissionRenders({ collectionId: 'job', commissionProduction: universe, plan: { steps: [
      { status: 'done', toolName: 'media_enqueueImageJob', result: { jobId: 'i1', filename: 'sheet.webp' } },
      { status: 'done', toolName: 'media_enqueueImageJob', result: { jobId: 'i2' } },
      { status: 'done', toolName: 'media_enqueueVideoJob', result: { jobId: 'v1' } },
      { status: 'failed', toolName: 'media_enqueueVideoJob', result: { jobId: 'v2' } },
    ] } });
    for (const id of ['job', 'world']) expect(io.file).toHaveBeenCalledWith(id, { add: [
      { kind: 'image', ref: 'sheet.webp' }, { kind: 'image', ref: 'i2.png' }, { kind: 'video', ref: 'v1' },
    ] }, { preserveRemovals: true });
  });
});
