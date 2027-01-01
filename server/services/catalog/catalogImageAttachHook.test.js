vi.mock('../catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: vi.fn(async id => id) }));
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the DB layer so the hook's tag/guard/metadata logic is exercised without
// a live Postgres. `rows` stands in for the ingredient's live media, and the
// fake attachGeneratedMedia mirrors the real one's decision (auto → portrait
// when none exists, an already-attached filename is returned untouched). The
// lock and cross-writer orderings are proven in catalogDB.media.db.test.js.
let rows = [];
const attachGeneratedMedia = vi.fn();
const fakeAttachGeneratedMedia = async (_id, mediaKey, { kind, library }) => {
  const existing = rows.find((row) => row.mediaKey === mediaKey);
  if (existing) return { media: { ...existing }, kind: existing.kind, attached: false };
  const target = kind === 'auto' ? (rows.some((row) => row.kind === 'portrait') ? 'reference' : 'portrait') : kind;
  if (target === 'portrait') rows = rows.filter((row) => row.kind !== 'portrait');
  const media = { mediaKey, kind: target, library: library || {} };
  rows.push(media);
  return { media, kind: target, attached: true };
};
const inspectImage = vi.hoisted(() => vi.fn());
vi.mock('../imageRenderInspection.js', () => ({ reviewRenderedImage: inspectImage }));
vi.mock('../musicVideo/plateReview.js', () => ({ resolvePlateReviewer: async () => ({ provider: { id: 'example' }, model: 'vision-example' }) }));
const updateMediaLibrary = vi.fn(async () => ({}));
// Defaults to "ingredient exists" — the 'gone'-path test overrides per-call.
const getIngredient = vi.fn(async () => ({ id: 'ing', deleted: false }));
vi.mock('./catalogDB.js', () => ({ attachGeneratedMedia, getIngredient, updateMediaLibrary }));
vi.mock('./catalogMedia.js', () => ({ readImageGenerationMetadata: async () => ({}) }));
const publishComparisonSheet = vi.hoisted(() => vi.fn(async () => null));
vi.mock('./catalogComparisonSheet.js', () => ({ publishComparisonSheet }));
const checkCatalogSurfaceMap = vi.hoisted(() => vi.fn(async () => ({ ok: true, reasons: [] })));
const claimEmptyViewSlot = vi.hoisted(() => vi.fn(async () => true));
vi.mock('./catalogSurfaceMaps.js', () => ({ checkCatalogSurfaceMap, claimEmptyViewSlot }));
const setImageHidden = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('../imageGen/localGallery.js', () => ({ setImageHidden }));

const { mediaJobEvents } = await import('../mediaJobQueue/index.js');
const { catalogEvents } = await import('./catalogEvents.js');
const hook = await import('./catalogImageAttachHook.js');

const completedImageJob = (params, filename = 'job-abc.png', queuedAt) => ({
  kind: 'image',
  params,
  result: { filename },
  ...(queuedAt ? { queuedAt } : {}),
});
const attachedKeys = () => rows.map(({ mediaKey, kind }) => ({ mediaKey, kind }));

describe('catalogImageAttachHook', () => {
  beforeEach(() => {
    hook.__testing.reset();
    hook.initCatalogImageAttachHook();
    rows = [];
    attachGeneratedMedia.mockReset();
    attachGeneratedMedia.mockImplementation(fakeAttachGeneratedMedia);
    getIngredient.mockReset();
    getIngredient.mockResolvedValue({ id: 'ing', deleted: false });
    updateMediaLibrary.mockClear();
    setImageHidden.mockClear();
  });

  afterEach(async () => {
    await hook.__testing.settled();
    hook.__testing.reset();
  });

  const emit = async (...args) => {
    mediaJobEvents.emit('completed', completedImageJob(...args));
    await hook.__testing.settled();
  };

  it('asks for an automatic kind when the tag names none, so the first render becomes the portrait', async () => {
    await emit({ catalogAttach: { ingredientId: 'ing-1' } }, 'first.png');
    await emit({ catalogAttach: { ingredientId: 'ing-1' } }, 'second.png');
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-1', 'first.png', { kind: 'auto' });
    expect(attachedKeys()).toEqual([{ mediaKey: 'first.png', kind: 'portrait' }, { mediaKey: 'second.png', kind: 'reference' }]);
  });

  it('inspects a catalog sheet against its exact prompt and retains a failed defect on its durable media row', async () => {
    inspectImage.mockResolvedValue({ verdict: 'mismatch', discrepancy: 'Rendering defect: The stool is fused into the bench.' });
    const prompt = 'An empty laboratory. ' + 'Keep the clock visible. '.repeat(150);
    await emit({ prompt, catalogAttach: { ingredientId: 'ing-sheet', kind: 'reference', role: 'sheet:environment', inspect: true } }, 'defect.png');
    expect(inspectImage).toHaveBeenCalledWith(expect.objectContaining({ inputs: { imageId: 'defect.png', planPrompt: prompt } }));
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-sheet', 'defect.png', expect.objectContaining({
      library: { review: { status: 'bad', feedback: 'Rendering defect: The stool is fused into the bench.' } }, preserveExistingOnConflict: true,
    }));
    rows = [{ mediaKey: 'defect.png', kind: 'reference', library: { review: { status: 'good', feedback: 'Director accepted this.' } } }];
    await emit({ prompt, catalogAttach: { ingredientId: 'ing-sheet', kind: 'reference', role: 'sheet:environment', inspect: true } }, 'defect.png');
    expect(updateMediaLibrary).toHaveBeenLastCalledWith('ing-sheet', 'defect.png', 'reference', expect.objectContaining({ review: { status: 'bad', feedback: expect.stringContaining('Rendering defect:') } }), { preserveExisting: true });
  });

  // Uniquely catches a local-model hallucinated render-quality fail rating a good sheet "bad" (#14795).
  it('files an advisory reviewer\'s lone render-quality failure as unreviewed, but a prompt mismatch still as bad', async () => {
    const tag = { ingredientId: 'ing-sheet', kind: 'reference', role: 'sheet:environment', inspect: true };
    const checks = (failing) => ['subject', 'setting', 'empty-set', 'render-quality'].map((id) => ({ id, status: failing.includes(id) ? 'fail' : 'pass', note: 'n' }));
    inspectImage.mockResolvedValue({ verdict: 'mismatch', advisory: true, discrepancy: 'Rendering defect: FRONT appears as FROHT.', checks: checks(['render-quality']) });
    await emit({ prompt: 'p', catalogAttach: tag }, 'a.png');
    expect(attachGeneratedMedia).toHaveBeenLastCalledWith('ing-sheet', 'a.png', expect.objectContaining({
      library: { review: { status: 'unreviewed', feedback: 'Rendering defect: FRONT appears as FROHT.' } } }));
    inspectImage.mockResolvedValue({ verdict: 'mismatch', advisory: true, discrepancy: 'A person is visible.', checks: checks(['empty-set']) });
    await emit({ prompt: 'p', catalogAttach: tag }, 'b.png');
    expect(attachGeneratedMedia).toHaveBeenLastCalledWith('ing-sheet', 'b.png', expect.objectContaining({
      library: { review: { status: 'bad', feedback: 'A person is visible.' } } }));
  });

  it('honors an explicit tag kind', async () => {
    await emit({ catalogAttach: { ingredientId: 'ing-3', kind: 'reference' } }, 'ref.png');
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-3', 'ref.png', { kind: 'reference' });
    expect(attachedKeys()).toEqual([{ mediaKey: 'ref.png', kind: 'reference' }]);
  });

  it('files a late contextual edit as an unassigned reference without replacing the current view', async () => {
    const lineage = { mediaKey: 'frame-a.png', kind: 'reference' };
    rows = [{ mediaKey: 'frame-b.png', kind: 'reference', library: { view: { slot: 'front' } } }];
    claimEmptyViewSlot.mockClear();
    await emit({ catalogAttach: { ingredientId: 'ing-view', kind: 'reference', role: 'view-edit:front',
      library: { guide: false, derivedFrom: lineage } } }, 'late-edit.png');
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-view', 'late-edit.png', expect.objectContaining({
      kind: 'reference', role: 'view-edit:front', library: { guide: false, derivedFrom: lineage },
    }));
    expect(rows).toEqual([
      { mediaKey: 'frame-b.png', kind: 'reference', library: { view: { slot: 'front' } } },
      { mediaKey: 'late-edit.png', kind: 'reference', library: { guide: false, derivedFrom: lineage } },
    ]);
    expect(claimEmptyViewSlot).not.toHaveBeenCalled();
  });

  // Uniquely catches a reference sheet taking the portrait slot of a record
  // A comparison render belongs to two records: without this hand-off the
  // partner never gets the shared sheet and neither record gets its half.
  // A map an image model drew is only useful once checked against its view image.
  it('checks a filed surface map, and still files it when the check cannot run', async () => {
    const events = [];
    const onChanged = (event) => events.push(event.ingredientId);
    catalogEvents.on('primitive-changed', onChanged);
    await emit({ catalogAttach: { ingredientId: 'ing-m', kind: 'reference', role: 'map:depth', surfaceMap: 'depth' } }, 'depth.png');
    checkCatalogSurfaceMap.mockRejectedValueOnce(new Error('unreadable'));
    await emit({ catalogAttach: { ingredientId: 'ing-m', kind: 'reference', role: 'map:mask', surfaceMap: 'mask' } }, 'mask.png');
    await emit({ catalogAttach: { ingredientId: 'ing-m', kind: 'reference', role: 'sheet:face' } }, 'face.png');
    await hook.__testing.settled();
    catalogEvents.off('primitive-changed', onChanged);
    expect(checkCatalogSurfaceMap.mock.calls).toEqual([['ing-m', 'depth.png'], ['ing-m', 'mask.png']]);
    expect(attachedKeys().map((r) => r.mediaKey)).toEqual(expect.arrayContaining(['depth.png', 'mask.png']));
    expect(events.filter((id) => id === 'ing-m')).toHaveLength(3);
  });

  it('hides a filed surface map from the gallery, and a failed hide blocks neither the check nor the filing', async () => {
    setImageHidden.mockRejectedValueOnce(new Error('read-only'));
    await emit({ catalogAttach: { ingredientId: 'ing-h', kind: 'reference', role: 'map:depth', surfaceMap: 'depth' } }, 'hidden-depth.png');
    await emit({ catalogAttach: { ingredientId: 'ing-h', kind: 'reference', role: 'sheet:face' } }, 'face.png');
    expect(setImageHidden.mock.calls).toEqual([['hidden-depth.png', true]]);
    expect(checkCatalogSurfaceMap).toHaveBeenLastCalledWith('ing-h', 'hidden-depth.png');
    expect(attachedKeys().map((r) => r.mediaKey)).toEqual(['hidden-depth.png', 'face.png']);
  });

  it('offers a made view image its slot once filed, and a failed claim never blocks the filing', async () => {
    await emit({ catalogAttach: { ingredientId: 'ing-v', kind: 'reference', viewSlot: 'side' } }, 'side.png');
    claimEmptyViewSlot.mockRejectedValueOnce(new Error('locked'));
    await emit({ catalogAttach: { ingredientId: 'ing-v', kind: 'reference', viewSlot: 'back' } }, 'back.png');
    await emit({ catalogAttach: { ingredientId: 'ing-v', kind: 'reference' } }, 'plain.png');
    await hook.__testing.settled();
    expect(claimEmptyViewSlot.mock.calls).toEqual([['ing-v', 'side.png', 'side'], ['ing-v', 'back.png', 'back']]);
    expect(attachedKeys().map((r) => r.mediaKey)).toEqual(expect.arrayContaining(['side.png', 'back.png', 'plain.png']));
  });

  it('hands a comparison sheet on to its partner, and only a comparison sheet', async () => {
    const events = [];
    const onChanged = (event) => events.push(event.ingredientId);
    catalogEvents.on('primitive-changed', onChanged);
    publishComparisonSheet.mockResolvedValueOnce({ partner: 'ing-b', left: 'half-1.png', right: 'half-2.png' });
    await emit({ catalogAttach: { ingredientId: 'ing-a', kind: 'reference', role: 'sheet:comparison', comparison: { partnerId: 'ing-b' } } }, 'pair.png');
    await emit({ catalogAttach: { ingredientId: 'ing-a', kind: 'reference', role: 'sheet:face' } }, 'face.png');
    catalogEvents.off('primitive-changed', onChanged);
    expect(publishComparisonSheet).toHaveBeenCalledTimes(1);
    expect(publishComparisonSheet).toHaveBeenCalledWith({ ingredientId: 'ing-a', partnerId: 'ing-b', filename: 'pair.png', metadata: {}, derivedFrom: null });
    expect(events).toContain('ing-b');
  });

  // with no media, or losing its `sheet:<variant>` role on the way to the row.
  it('files a role-tagged render as a reference with its role, never the portrait', async () => {
    await emit({ catalogAttach: { ingredientId: 'ing-sheet', kind: 'portrait', role: 'sheet:environment' } }, 'sheet.png');
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-sheet', 'sheet.png', { kind: 'reference', role: 'sheet:environment' });
  });

  it('durably attaches an unreviewed refinement with age, feedback and source lineage after the client leaves', async () => {
    const library = { variant: { age: 27, formId: 'adult' }, guide: false,
      review: { status: 'unreviewed', feedback: 'Keep the face, correct the hair' },
      derivedFrom: { mediaKey: 'original.png', kind: 'reference' } };
    await emit({ catalogAttach: { ingredientId: 'ing-refine', kind: 'reference', role: 'refinement', library } }, 'refined.png');
    expect(attachGeneratedMedia).toHaveBeenCalledWith('ing-refine', 'refined.png', {
      kind: 'reference', role: 'refinement', library, preserveExistingOnConflict: true,
    });
    expect(updateMediaLibrary).not.toHaveBeenCalled();
  });

  it('fills missing lineage on a row the client already filed and notifies other views once', async () => {
    const changed = vi.fn();
    catalogEvents.on('primitive-changed', changed);
    const library = { review: { status: 'unreviewed', feedback: 'Correct the hair' }, derivedFrom: { mediaKey: 'source.png', kind: 'reference' } };
    rows = [{ mediaKey: 'refined.png', kind: 'reference', library: {} }];
    await emit({ catalogAttach: { ingredientId: 'ing-refine', library } }, 'refined.png');
    expect(updateMediaLibrary).toHaveBeenCalledWith('ing-refine', 'refined.png', 'reference', library, { preserveExisting: true });
    expect(changed).toHaveBeenCalledExactlyOnceWith({ ingredientId: 'ing-refine' });
    rows = [{ mediaKey: 'refined.png', kind: 'reference', library }];
    await emit({ catalogAttach: { ingredientId: 'ing-refine', library } }, 'refined.png');
    expect(changed).toHaveBeenCalledOnce();
    catalogEvents.off('primitive-changed', changed);
  });

  it('is a no-op for a render the client already filed, under any kind', async () => {
    const changed = vi.fn();
    catalogEvents.on('primitive-changed', changed);
    rows = [{ mediaKey: 'portrait.png', kind: 'portrait' }, { mediaKey: 'dup.png', kind: 'reference' }];
    await emit({ catalogAttach: { ingredientId: 'ing-8' } }, 'dup.png');
    expect(attachedKeys()).toEqual([{ mediaKey: 'portrait.png', kind: 'portrait' }, { mediaKey: 'dup.png', kind: 'reference' }]);
    expect(updateMediaLibrary).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    catalogEvents.off('primitive-changed', changed);
  });

  it('demotes a stale would-be-portrait to a reference instead of clobbering a newer portrait (#1791)', async () => {
    await emit({ catalogAttach: { ingredientId: 'ing-q', kind: 'portrait' } }, 'new.png', '2026-06-29T00:00:02.000Z');
    await emit({ catalogAttach: { ingredientId: 'ing-q', kind: 'portrait' } }, 'old.png', '2026-06-29T00:00:01.000Z');
    expect(attachGeneratedMedia).toHaveBeenLastCalledWith('ing-q', 'old.png', { kind: 'reference', queuedAt: '2026-06-29T00:00:01.000Z' });
    expect(attachedKeys()).toEqual([{ mediaKey: 'new.png', kind: 'portrait' }, { mediaKey: 'old.png', kind: 'reference' }]);
  });

  it('marks the guard when the client already filed a newer portrait, so a later older portrait is demoted (#1791)', async () => {
    rows = [{ mediaKey: 'new.png', kind: 'portrait' }];
    await emit({ catalogAttach: { ingredientId: 'ing-dup', kind: 'portrait' } }, 'new.png', '2026-06-29T00:00:02.000Z');
    await emit({ catalogAttach: { ingredientId: 'ing-dup' } }, 'old.png', '2026-06-29T00:00:01.000Z');
    expect(attachedKeys()).toEqual([{ mediaKey: 'new.png', kind: 'portrait' }, { mediaKey: 'old.png', kind: 'reference' }]);
  });

  it('skips attaching when the target ingredient was deleted before the render completed', async () => {
    getIngredient.mockResolvedValue(null); // soft- or hard-deleted: getIngredient filters deleted=false
    await emit({ catalogAttach: { ingredientId: 'ing-gone' } }, 'orphan.png');
    expect(attachGeneratedMedia).not.toHaveBeenCalled();
  });

  it('ignores untagged, non-image, and filename-less jobs', async () => {
    await emit({ universeRun: { collectionId: 'c1' } }, 'x.png');
    await emit({}, 'y.png');
    mediaJobEvents.emit('completed', { kind: 'video', params: { catalogAttach: { ingredientId: 'ing-6' } }, result: { filename: 'v.mp4' } });
    mediaJobEvents.emit('completed', { kind: 'image', params: { catalogAttach: { ingredientId: 'ing-6' } }, result: {} });
    await hook.__testing.settled();
    expect(attachGeneratedMedia).not.toHaveBeenCalled();
  });

  it('swallows a DB error without rejecting (best-effort)', async () => {
    attachGeneratedMedia.mockRejectedValueOnce(new Error('db down'));
    // Must not throw / leave an unhandled rejection.
    await emit({ catalogAttach: { ingredientId: 'ing-7' } }, 'z.png');
    expect(rows).toEqual([]);
  });
});
