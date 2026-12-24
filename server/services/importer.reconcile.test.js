import './importer.test.fixture.js';
import { describe, it, expect } from 'vitest';
const importerSvc = await import('./importer.js');
const universeSvc = await import('./universeBuilder.js');
const seriesSvc = await import('./pipeline/series.js');

describe('mergeSeasons (pure helper)', () => {
  const stubBuildSeason = (input) => ({
    id: `built-${input.number}`,
    number: input.number,
    title: input.title,
    logline: input.logline,
    synopsis: input.synopsis,
    endingHook: input.endingHook,
    episodeCountTarget: input.episodeCountTarget,
    status: input.status,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  });

  it('auto-assigns sequential numbers when incoming seasons omit number', () => {
    const incoming = [
      { title: 'A' },
      { title: 'B' },
      { title: 'C' },
    ];
    const result = importerSvc.mergeSeasons([], incoming, stubBuildSeason);
    const numbers = result.map((s) => s.number).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3]);
  });

  it('preserves existing ids when incoming season number matches', () => {
    const existing = [
      { id: 'existing-1', number: 1, title: 'Old', logline: '', synopsis: '', updatedAt: '2020-01-01T00:00:00.000Z' },
    ];
    const incoming = [{ number: 1, title: 'Old', logline: '', synopsis: '' }];
    const result = importerSvc.mergeSeasons(existing, incoming, stubBuildSeason);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('existing-1');
  });

  it('bumps updatedAt only when an importable field changes', () => {
    const existing = [
      { id: 'e1', number: 1, title: 'Original', logline: 'L1', synopsis: 'S1', updatedAt: '2020-01-01T00:00:00.000Z' },
    ];
    // No change → updatedAt preserved
    const noChange = importerSvc.mergeSeasons(existing, [{ number: 1, title: 'Original' }], stubBuildSeason);
    expect(noChange[0].updatedAt).toBe('2020-01-01T00:00:00.000Z');
    // Title change → updatedAt bumped (to a value newer than the original)
    const titleChange = importerSvc.mergeSeasons(existing, [{ number: 1, title: 'New title' }], stubBuildSeason);
    expect(titleChange[0].updatedAt > '2020-01-01T00:00:00.000Z').toBe(true);
  });

  it('retains existing seasons that the incoming list does not touch', () => {
    const existing = [
      { id: 'e1', number: 1, title: 'One', logline: '', synopsis: '' },
      { id: 'e2', number: 2, title: 'Two', logline: '', synopsis: '' },
    ];
    const incoming = [{ number: 1, title: 'One updated' }];
    const result = importerSvc.mergeSeasons(existing, incoming, stubBuildSeason);
    expect(result).toHaveLength(2);
    expect(result.find((s) => s.number === 2)?.id).toBe('e2');
  });

  it('skips over existing numbers when auto-assigning', () => {
    const existing = [
      { id: 'e1', number: 1, title: 'One', logline: '', synopsis: '' },
      { id: 'e2', number: 3, title: 'Three', logline: '', synopsis: '' },
    ];
    const incoming = [{ title: 'New A' }, { title: 'New B' }];
    const result = importerSvc.mergeSeasons(existing, incoming, stubBuildSeason);
    const newNumbers = result.filter((s) => s.id.startsWith('built-')).map((s) => s.number).sort((a, b) => a - b);
    // nextFree = max(1,3) + 1 = 4 → [4, 5]
    expect(newNumbers).toEqual([4, 5]);
  });

  // Round-7 review: distinguish absent-vs-empty per AGENTS.md's "LLM
  // response merging" convention. An empty string is the user's intent
  // to clear the field; null/undefined is the LLM omitting it and the
  // existing value should win.
  it('absent string fields (null/undefined) preserve the existing value', () => {
    const existing = [
      { id: 'e1', number: 1, title: 'Kept', logline: 'L', synopsis: 'S', endingHook: 'H', updatedAt: '2020-01-01T00:00:00.000Z' },
    ];
    const incoming = [{ number: 1, title: undefined, logline: null }];
    const result = importerSvc.mergeSeasons(existing, incoming, stubBuildSeason);
    expect(result[0].title).toBe('Kept');
    expect(result[0].logline).toBe('L');
    // No change in any tracked field → updatedAt preserved
    expect(result[0].updatedAt).toBe('2020-01-01T00:00:00.000Z');
  });

  it('empty-string fields are treated as an intentional clear and bump updatedAt', () => {
    const existing = [
      { id: 'e1', number: 1, title: 'Original', logline: 'L', synopsis: 'S', endingHook: 'H', updatedAt: '2020-01-01T00:00:00.000Z' },
    ];
    const incoming = [{ number: 1, logline: '', synopsis: '' }];
    const result = importerSvc.mergeSeasons(existing, incoming, stubBuildSeason);
    expect(result[0].logline).toBe('');
    expect(result[0].synopsis).toBe('');
    // Title not present → preserved.
    expect(result[0].title).toBe('Original');
    // A clear is a change → updatedAt bumps.
    expect(result[0].updatedAt > '2020-01-01T00:00:00.000Z').toBe(true);
  });

  it('throws ERR_VALIDATION when auto-assign would exceed the season number cap (99)', () => {
    const existing = Array.from({ length: 99 }, (_, i) => ({
      id: `e${i + 1}`, number: i + 1, title: `S${i + 1}`, logline: '', synopsis: '',
    }));
    expect(() => importerSvc.mergeSeasons(existing, [{ title: 'overflow' }], stubBuildSeason)).toThrow(expect.objectContaining({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringContaining('99'),
    }));
  });

  // Round-11 review: legacy seasons with `title: undefined` would
  // previously churn updatedAt on every no-op re-import — the change
  // check compared `'Season N'` (the default applied to the new value)
  // against `undefined` (the existing value), always producing a
  // truthy diff. Fix applies the same default to both sides of the
  // comparison so a re-import with no edits is correctly a no-op.
  it('does NOT bump updatedAt for a legacy season with undefined title and no incoming edit', () => {
    const existing = [
      { id: 'e1', number: 1, /* title: undefined */ logline: '', synopsis: '', updatedAt: '2020-01-01T00:00:00.000Z' },
    ];
    // Incoming season omits every editable field — pure no-op.
    const result = importerSvc.mergeSeasons(existing, [{ number: 1 }], stubBuildSeason);
    expect(result[0].updatedAt).toBe('2020-01-01T00:00:00.000Z');
  });

  // Round-8 review: the pure helper now rejects duplicate explicit incoming
  // numbers directly — commitImport's route gate caught this for HTTP
  // callers, but a future direct consumer would otherwise silently collapse
  // two entries sharing a number into one merge target.
  it('throws ERR_VALIDATION on duplicate explicit incoming season numbers', () => {
    expect(() => importerSvc.mergeSeasons([], [
      { number: 1, title: 'A' },
      { number: 1, title: 'B' },
    ], stubBuildSeason)).toThrow(expect.objectContaining({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringMatching(/duplicate explicit season number 1/i),
    }));
  });
});

// ---------------------------------------------------------------------------
// Reconcile draft parent universe (issue #851)
//
// An import-draft universe (ephemeral + importDraft, created by analyzeImport)
// must be promoted to a normal syncing record when a COMMITTED (non-draft)
// series is linked to it WITHOUT going through commitImport — otherwise the
// universe holds real work but silently never syncs. The promotion mirrors
// commitImport: clear BOTH importDraft and ephemeral. It must NOT fire when a
// draft series is linked (that's commitImport's job) or when the parent isn't
// a draft.
// ---------------------------------------------------------------------------
describe('reconcile draft parent universe (issue #851)', () => {
  it('promotes a draft universe when a committed series is linked via updateSeries', async () => {
    // Draft universe shell, exactly as analyzeImport would stamp it.
    const draftUni = await universeSvc.createUniverse({
      name: 'Draft Parent', ephemeral: true, importDraft: true,
    });
    // A separate, committed (non-draft) universe the series starts under.
    const realUni = await universeSvc.createUniverse({ name: 'Committed Home' });
    const committedSeries = await seriesSvc.createSeries({ name: 'Real Work', universeId: realUni.id });
    expect(committedSeries.importDraft).not.toBe(true);

    // Manually re-home the committed series onto the draft universe.
    await seriesSvc.updateSeries(committedSeries.id, { universeId: draftUni.id });

    const promoted = await universeSvc.getUniverse(draftUni.id);
    expect(promoted.importDraft).not.toBe(true);
    expect(promoted.ephemeral).not.toBe(true);
  });

  it('promotes a draft universe when a committed series is CREATED already linked to it', async () => {
    const draftUni = await universeSvc.createUniverse({
      name: 'Draft Parent 2', ephemeral: true, importDraft: true,
    });
    await seriesSvc.createSeries({ name: 'Born Committed', universeId: draftUni.id });

    const promoted = await universeSvc.getUniverse(draftUni.id);
    expect(promoted.importDraft).not.toBe(true);
    expect(promoted.ephemeral).not.toBe(true);
  });

  it('does NOT promote a draft universe when a DRAFT series is linked (commitImport owns that)', async () => {
    const draftUni = await universeSvc.createUniverse({
      name: 'Still Draft', ephemeral: true, importDraft: true,
    });
    // A draft-shell series, as analyzeImport stamps it — linking it must leave
    // the universe a draft so the orphan GC + commitImport keep their contract.
    const draftSeries = await seriesSvc.createSeries({
      name: 'Draft Child', universeId: draftUni.id, ephemeral: true, importDraft: true,
    });
    expect(draftSeries.importDraft).toBe(true);

    const after = await universeSvc.getUniverse(draftUni.id);
    expect(after.importDraft).toBe(true);
    expect(after.ephemeral).toBe(true);
  });

  it('leaves a private (ephemeral-only, non-draft) universe untouched when a committed series is linked', async () => {
    // `ephemeral` alone is a user's "keep local" choice — linking a series must
    // not un-privatize it. Only `importDraft` parents get promoted.
    const privateUni = await universeSvc.createUniverse({ name: 'Private', ephemeral: true });
    expect(privateUni.importDraft).not.toBe(true);
    const realUni = await universeSvc.createUniverse({ name: 'Elsewhere' });
    const series = await seriesSvc.createSeries({ name: 'A Series', universeId: realUni.id });

    await seriesSvc.updateSeries(series.id, { universeId: privateUni.id });

    const after = await universeSvc.getUniverse(privateUni.id);
    expect(after.ephemeral).toBe(true);
    expect(after.importDraft).not.toBe(true);
  });

  it('leaves a non-draft universe untouched when a committed series links to it', async () => {
    const normalUni = await universeSvc.createUniverse({ name: 'Normal' });
    const realUni = await universeSvc.createUniverse({ name: 'Origin' });
    const series = await seriesSvc.createSeries({ name: 'Moving Series', universeId: realUni.id });

    await seriesSvc.updateSeries(series.id, { universeId: normalUni.id });

    const after = await universeSvc.getUniverse(normalUni.id);
    expect(after.importDraft).not.toBe(true);
    expect(after.ephemeral).not.toBe(true);
  });

  it('does NOT promote a draft universe when an EPHEMERAL (private, non-draft) series is linked', async () => {
    // An ephemeral series is the user signaling "keep this local" — it carries
    // no syncing work, so promoting (un-privatizing) its parent would push
    // peers a universe whose only child never syncs. Only a series that itself
    // reaches peers should pull its draft parent into sync.
    const draftUni = await universeSvc.createUniverse({
      name: 'Draft Parent 3', ephemeral: true, importDraft: true,
    });
    const privateSeries = await seriesSvc.createSeries({
      name: 'Private Committed', universeId: draftUni.id, ephemeral: true,
    });
    expect(privateSeries.importDraft).not.toBe(true);
    expect(privateSeries.ephemeral).toBe(true);

    const after = await universeSvc.getUniverse(draftUni.id);
    expect(after.importDraft).toBe(true);
    expect(after.ephemeral).toBe(true);
  });
});
