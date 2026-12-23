import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const emitToOperators = vi.hoisted(() => vi.fn());
vi.mock('../socketIo.js', async (importOriginal) => ({ ...(await importOriginal()), emitToOperators }));

const { setupSimpleBridges } = await import('./simpleBridges.js');
const { musicVideoEvents } = await import('../musicVideo/events.js');

beforeAll(() => setupSimpleBridges());
afterEach(() => emitToOperators.mockClear());

const archived = {
  reviewedRevisions: { 'basis-a': { draft: { cast: 'Synthetic figure' } } },
  approvalHistory: [{ stage: 'art', basis: 'basis-a' }],
};
const project = {
  id: 'example-project',
  scenes: [{ sceneId: 'shot-1', referenceImageId: 'used.png', takes: [
    { takeId: 'take-1', kind: 'image', assetId: 'used.png', prompt: 'Used wording' },
    { takeId: 'take-2', kind: 'image', assetId: 'unused.png', prompt: 'Unused wording' },
  ] }],
  productionReview: {
    ...archived,
    feedback: [{ id: 'feedback-1', stage: 'art', target: 'Cast', text: 'Warmer light', basis: 'basis-a' }],
    approvals: { art: { basis: 'basis-a', approved: true, inputs: { draft: 'Synthetic figure' }, values: { cast: 'x' } } },
  },
};

describe('music-video frames that carry the stored project record', () => {
  it.each([
    ['production', 'music-video:production', { runId: 'run-1', run: { id: 'run-1', status: 'running' }, action: null }],
    ['auto-review', 'music-video:auto-review', { runId: 'run-1', run: { id: 'run-1' }, action: null }],
    ['dev-artifact', 'music-video:dev-artifact', { artifactId: 'artifact-1' }],
    ['cast-and-sets', 'music-video:cast-and-sets', { stage: null }],
    ['cover-art', 'music-video:cover-art', {}],
  ])('bridges %s as the open project reads, and keeps the fields operators read', (event, channel, extra) => {
    musicVideoEvents.emit(event, { projectId: project.id, ...extra, project });

    expect(emitToOperators).toHaveBeenCalledTimes(1);
    const [sentChannel, frame] = emitToOperators.mock.calls[0];
    expect(sentChannel).toBe(channel);
    expect(frame).toMatchObject({ projectId: project.id, ...extra });
    expect(frame.project.id).toBe(project.id);
    expect(frame.project.productionReview).not.toHaveProperty('reviewedRevisions');
    expect(frame.project.productionReview).not.toHaveProperty('approvalHistory');
    expect(frame.project.productionReview.feedback).toEqual(project.productionReview.feedback);
    expect(frame.project.productionReview.approvals.art).toMatchObject({ basis: 'basis-a', approved: true });
    expect(frame.project.productionReview.approvals.art).not.toHaveProperty('inputs');
    expect(frame.project.scenes[0].takes).toEqual([project.scenes[0].takes[0], { takeId: 'take-2', kind: 'image', assetId: 'unused.png', promptOmitted: true }]);
  });

  it('leaves the emitted project record itself intact', () => {
    musicVideoEvents.emit('production', { projectId: project.id, runId: 'run-1', run: {}, action: null, project });
    expect(project.productionReview.reviewedRevisions).toEqual(archived.reviewedRevisions);
    expect(project.productionReview.approvals.art.inputs).toEqual({ draft: 'Synthetic figure' });
    expect(project.scenes[0].takes[1].prompt).toBe('Unused wording');
  });

  it('passes a frame without a project through unchanged', () => {
    musicVideoEvents.emit('cover-art', { projectId: project.id });
    expect(emitToOperators).toHaveBeenCalledWith('music-video:cover-art', { projectId: project.id });
  });
});
