import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import { acceptCastSetsImageEdit, discardCastSetsImageEdit, previewCastSetsImageEdit,
  requestCastSetsImageEdit, settleCastSetsImageEdit } from './castAndSetsImageEdit.js';
import { getProject, mutateProjectRecord } from '../projects/projects.js';

vi.mock('../projects/projects.js', () => ({ getProject: vi.fn(), mutateProjectRecord: vi.fn() }));
vi.mock('./castAndSets.js', () => ({ CAST_SETS_MAX_KEY_NOTES: 8, CAST_SETS_MAX_IMAGE_HISTORY: 20 }));
vi.mock('../../../lib/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal()), resolveGalleryImage: vi.fn(),
}));

const projectId = 'project-1';
const input = { key: 'character', revision: 3, imageId: 'source.png', instruction: 'Remove the lantern' };
const modelInput = { sentPrompt: 'Remove the lantern only', promptAdditions: [{ id: 'edit', label: 'Edit', text: 'Preserve the rest' }] };
const stage = () => ({
  revision: input.revision, status: 'approved', route: { mode: 'codex' }, approvedAt: '2026-01-01T00:00:00.000Z',
  plan: { character: { label: 'Character', prompt: 'A figure with a lantern' } },
  images: { character: { status: 'done', imageId: input.imageId, jobId: 'source-job', inspection: { verdict: 'pass' } } },
});
let project;
let deps;
const request = () => requestCastSetsImageEdit(projectId, input, deps);
const image = () => project.castAndSets.images.character;
const decision = () => ({ key: input.key, requestId: image().edit.requestId });
const settle = (overrides = {}) => settleCastSetsImageEdit({
  projectId, key: input.key, editRequestId: image().edit?.requestId, jobId: 'edit-job', filename: 'edit.png', ...overrides,
}, deps.publish);

beforeEach(() => {
  vi.resetAllMocks();
  project = { id: projectId, castAndSets: stage() };
  getProject.mockImplementation(async () => project);
  mutateProjectRecord.mockImplementation(async (_id, update) => {
    const result = update(project);
    project = result.project;
    return result;
  });
  resolveGalleryImage.mockImplementation((file) => file === 'missing.png' ? null : `/example/gallery/${file}`);
  deps = {
    processId: 'process-1',
    getSettings: vi.fn(async () => ({})),
    resolveEditRoute: vi.fn(async (_project, _settings) => ({ mode: 'codex', model: null })),
    imageParams: vi.fn(async (_settings, route, params) => ({ ...params, mode: route.mode })),
    previewPrompt: vi.fn(async () => modelInput),
    enqueue: vi.fn(async () => ({ jobId: 'edit-job' })),
    publish: vi.fn(),
  };
});

describe('Cast & Sets image edits', () => {
  it('previews the saved source as the sole edit input without writing or queueing', async () => {
    expect(await previewCastSetsImageEdit(projectId, input, deps)).toEqual(modelInput);
    expect(deps.previewPrompt).toHaveBeenCalledWith({
      settings: {}, mode: 'codex', params: expect.objectContaining({
        initImagePath: '/example/gallery/source.png', initImageStrength: 0.15, prompt: expect.stringContaining(input.instruction),
        musicVideo: { projectId, castAndSets: { key: input.key, revision: input.revision, editRequestId: expect.any(String) } },
      }),
    });
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('sends the edit on the resolved renderer, records it, and leaves the stored route alone', async () => {
    deps.resolveEditRoute.mockResolvedValueOnce({ mode: 'fal', model: 'example-model' });
    await request();
    expect(deps.enqueue).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ mode: 'fal' }) }));
    expect(deps.previewPrompt).toHaveBeenCalledWith(expect.objectContaining({ mode: 'fal' }));
    expect(image().edit.modelInput.route).toEqual({ mode: 'fal', model: 'example-model' });
    expect(project.castAndSets.route).toEqual({ mode: 'codex' });
  });

  it('refuses with CAST_SETS_EDIT_UNSUPPORTED naming the enabled tools when no allowed renderer can edit', async () => {
    project.automation = { tools: ['image:external'] };
    deps.resolveEditRoute.mockResolvedValue(null);
    for (const run of [request, () => previewCastSetsImageEdit(projectId, input, deps)]) {
      await expect(run()).rejects.toMatchObject({ status: 409, code: 'CAST_SETS_EDIT_UNSUPPORTED', message: expect.stringContaining('external') });
    }
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    expect(image().edit).toBeUndefined();
  });

  it('reserves, settles and accepts the candidate with its exact prompt and source provenance', async () => {
    await request();
    const { requestId } = decision();
    expect(deps.enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image', params: expect.objectContaining({
      musicVideo: { projectId, castAndSets: { key: input.key, revision: input.revision, editRequestId: requestId } },
    }) }));
    expect(deps.publish.mock.calls[0][1].castAndSets.images.character.edit).toMatchObject({ status: 'queued', jobId: null });
    expect(image()).toMatchObject({ imageId: input.imageId, edit: { jobId: 'edit-job', status: 'queued', modelInput } });
    await expect(acceptCastSetsImageEdit(projectId, decision(), deps.processId)).rejects.toMatchObject({ code: 'CAST_SETS_EDIT_STALE' });

    expect(await settle()).toBe(true);
    expect(image()).toMatchObject({ imageId: input.imageId, edit: { imageId: 'edit.png', status: 'done' } });
    const accepted = await acceptCastSetsImageEdit(projectId, decision(), deps.processId);
    expect(accepted.stage).toMatchObject({ revision: 4, status: 'imaging', manualImageEditReview: true, approvedAt: null,
      keyNotes: { character: [input.instruction] } });
    expect(image()).toMatchObject({ imageId: 'edit.png', edit: null, inspection: null, history: [input.imageId],
      submittedRevision: 4, submittedPrompt: modelInput.sentPrompt, promptAdditions: modelInput.promptAdditions,
      submittedReferences: [{ kind: 'image', filename: input.imageId }] });
  });

  it('refuses to reserve an edit when the saved prompt changes during preview at the same revision', async () => {
    deps.previewPrompt.mockImplementationOnce(async () => {
      const current = project.castAndSets;
      project = { ...project, castAndSets: { ...current, plan: {
        character: { ...current.plan.character, prompt: 'A different figure' },
      } } };
      return modelInput;
    });
    await expect(request()).rejects.toMatchObject({ status: 409, code: 'CAST_SETS_EDIT_STALE' });
    expect(image().edit).toBeUndefined();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it('keeps a queue refusal separate from the saved image', async () => {
    deps.enqueue.mockRejectedValueOnce(new Error('Queue closed'));
    await request();
    expect(image()).toMatchObject({ imageId: input.imageId, status: 'done',
      edit: { status: 'failed', jobId: null, imageId: null, error: expect.stringContaining('could not be queued') } });
  });

  it('ignores a mismatched job and a completion after discard', async () => {
    await request();
    const { requestId } = decision();
    deps.publish.mockClear();
    expect(await settle({ jobId: 'another-job' })).toBe(false);
    expect(deps.publish).not.toHaveBeenCalled();
    expect(image().edit.status).toBe('queued');

    await discardCastSetsImageEdit(projectId, decision(), deps.publish);
    expect(await settle({ editRequestId: requestId })).toBe(false);
    expect(image()).toMatchObject({ imageId: input.imageId, edit: null });
    expect(deps.publish).toHaveBeenCalledExactlyOnceWith(projectId, project);
  });

  it('marks missing output as failed without changing saved inspection evidence', async () => {
    await request();
    expect(await settle({ filename: 'missing.png' })).toBe(true);
    expect(image()).toMatchObject({ imageId: input.imageId, inspection: { verdict: 'pass' },
      edit: { status: 'failed', imageId: null } });
  });

  describe('with several images edited at once', () => {
    const second = { key: 'set', revision: input.revision, imageId: 'set-source.png', instruction: 'Dim the lamp' };
    const setImage = () => project.castAndSets.images.set;
    const requestSet = () => requestCastSetsImageEdit(projectId, second, deps);
    const settleSet = (overrides = {}) => settleCastSetsImageEdit({
      projectId, key: 'set', editRequestId: setImage().edit?.requestId, jobId: 'edit-job', filename: 'set-edit.png', ...overrides }, deps.publish);
    const acceptSet = () => acceptCastSetsImageEdit(projectId, { key: 'set', requestId: setImage().edit.requestId }, deps.processId);
    beforeEach(() => {
      project.castAndSets.plan.set = { label: 'Set', prompt: 'A lamp room' };
      project.castAndSets.images.set = { status: 'done', imageId: second.imageId, jobId: 'set-job' };
    });

    it('lets each edit be accepted after another image edit was accepted', async () => {
      await request();
      await requestSet();
      await settle();
      await settleSet();
      await acceptCastSetsImageEdit(projectId, decision(), deps.processId);
      expect(project.castAndSets.revision).toBe(input.revision + 1);
      project.castAndSets.status = 'review';
      await acceptSet();
      expect(setImage()).toMatchObject({ imageId: 'set-edit.png', edit: null });
      expect(project.castAndSets.revision).toBe(input.revision + 2);
    });

    it('settles an edit that was still rendering when another was accepted to done', async () => {
      await request();
      await requestSet();
      await settle();
      await acceptCastSetsImageEdit(projectId, decision(), deps.processId);
      expect(await settleSet()).toBe(true);
      expect(setImage().edit).toMatchObject({ status: 'done', imageId: 'set-edit.png' });
    });

    it('fails, never strands as queued, an edit whose own image changed, and refuses to accept it', async () => {
      await request();
      await requestSet();
      project.castAndSets.images.set = { ...setImage(), imageId: 'chosen.png', submittedRevision: 9 };
      expect(await settleSet()).toBe(true);
      expect(setImage().edit).toMatchObject({ status: 'failed', imageId: null, error: expect.stringContaining('changed while this edit rendered') });
      await expect(acceptSet()).rejects.toMatchObject({ code: 'CAST_SETS_EDIT_STALE' });
    });
  });
});
