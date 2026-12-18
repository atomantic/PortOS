import { expect, it } from 'vitest';
import { collectMusicVideoReferences, remapMusicVideoReferences } from './bundleReferences.js';

const sample = () => ({ id: 'mv-example', name: 'Fictional', scenes: [{ sceneId: 's1', referenceImageId: 'same.png', videoHistoryId: 'same.png',
  takes: [{ kind: 'image', assetId: 'same.png' }, { kind: 'video', assetId: 'same.png', sourceImageId: 'same.png' }] }],
  concept: { subjects: [{ ingredientId: 'cat-old' }] }, assetMarks: { 'image:same.png': 'good', 'video:same.png': 'bad' } });

it('keeps same-named image and video references distinct across the board, marks and Catalog', () => {
  const project = sample(), refs = collectMusicVideoReferences(project, { items: [{ kind: 'image', ref: 'same.png' }, { kind: 'video', ref: 'same.png' }] }, []);
  expect([...refs.images]).toEqual(['same.png']); expect([...refs.videos]).toEqual(['same.png']);
  const restored = remapMusicVideoReferences(project, { images: new Map([['same.png', 'image-local.png']]), videos: new Map([['same.png', 'video-local']]), catalog: new Map([['cat-old', 'cat-new']]) });
  expect(restored.scenes[0]).toMatchObject({ referenceImageId: 'image-local.png', videoHistoryId: 'video-local',
    takes: [{ kind: 'image', assetId: 'image-local.png' }, { kind: 'video', assetId: 'video-local', sourceImageId: 'image-local.png' }] });
  expect(restored.assetMarks).toEqual({ 'image:image-local.png': 'good', 'video:video-local': 'bad' });
  expect(restored.concept.subjects[0].ingredientId).toBe('cat-new');
});

it('refuses unsupported document compositions, live jobs and ambiguous untyped asset references', () => {
  expect(() => collectMusicVideoReferences({ ...sample(), composition: { mode: 'document' } }, null, [])).toThrow(/documents and drafts/);
  expect(() => collectMusicVideoReferences({ ...sample(), composition: { mode: 'eidoverse' } }, null, [])).toThrow(/Eidoverse.*external dependency/);
  expect(() => collectMusicVideoReferences({ ...sample(), composition: { mode: 'blender' } }, null, [])).toThrow(/Blender workspaces/);
  expect(() => collectMusicVideoReferences({ ...sample(), composition: 'code' }, null, [])).toThrow(/Invalid/);
  expect(() => collectMusicVideoReferences({ ...sample(), concept: { universeId: 'external' } }, null, [])).toThrow(/external/);
  expect(() => collectMusicVideoReferences({ ...sample(), createdAt: {} }, null, [])).toThrow(/Invalid/);
  expect(() => collectMusicVideoReferences({ ...sample(), renderResume: { attempt: 1 } }, null, [])).toThrow(/active/);
  expect(() => collectMusicVideoReferences({ ...sample(), other: { assetId: 'same.png' } }, null, [])).toThrow(/untyped/);
});


it('accepts bounded code as data but rejects invalid source sections', () => {
  const project = { ...sample(), composition: { mode: 'code', codeVideo: { sections: [{ id: 's1', source: 'function render(ctx) { ctx.fillRect(0, 0, 1, 1); }' }] } } };
  expect(() => collectMusicVideoReferences(project, null, [])).not.toThrow();
  expect(() => collectMusicVideoReferences({ ...project, composition: { mode: 'code', codeVideo: { sections: [{ id: 's1', source: 'fetch("https://example.invalid")' }] } } }, null, [])).toThrow(/Invalid Music Video code/);
});
