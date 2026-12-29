import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMISSION_DESTINATIONS, commissionOutputLink } from '../../lib/creative/commissionProduction.js';
import { filmScript } from '../../lib/film/filmScript.js';
import { sanitizeStoryboard } from '../../lib/storyboard/storyboardRecord.js';
import { finishCommissionDestination } from './destinations.js';

const io = vi.hoisted(() => ({ project: null, create: vi.fn(), attach: vi.fn(), link: vi.fn(), director: vi.fn() }));
vi.mock('../creativeDirector/local.js', () => ({
  getProject: async () => structuredClone(io.project),
  updateProject: async (_id, patch) => Object.assign(io.project, patch),
}));
vi.mock('../catalogDB/refs.js', () => ({ linkIngredientsToRefsBatch: io.link }));
vi.mock('../writersRoom/local.js', () => ({ createWork: io.create, updateWork: io.attach, linkToCreativeDirector: io.director }));
vi.mock('../musicVideo/projects/projects.js', () => ({ createProject: io.create }));
vi.mock('../musicVideo/mediaPool.js', () => ({ addLibraryMediaToPool: io.attach }));
vi.mock('../storyboards/index.js', () => ({ createStoryboard: io.create }));
vi.mock('../imageTo3d/models.js', () => ({ createModel: io.create }));
vi.mock('../blenderModels/models.js', () => ({ createBlenderModel: io.create }));
vi.mock('../blenderModels/references.js', () => ({ updateBlenderModelReferenceSource: io.attach }));
vi.mock('../decks.js', () => ({ createDeck: io.create, getDeck: async () => ({ cards: [{ id: 'card-1', imageRefs: [] }] }), updateCard: io.attach }));
vi.mock('../moodBoard/index.js', () => ({ createBoard: io.create, addBoardItem: io.attach }));
vi.mock('../fableLoom/records.js', () => ({ createLoom: io.create }));

function project(destination) {
  const video = COMMISSION_DESTINATIONS[destination].ability === 'video';
  const image = (stepId, jobId) => ({
    stepId, status: 'done', toolName: 'media_enqueueImageJob',
    args: { params: { prompt: 'Islands' } }, result: { jobId, filename: jobId + '.webp' },
  });
  return {
    id: 'cd-1', commissionId: 'c-1', status: 'rendering', targetDurationSeconds: 8, styleSpec: 'Ink',
    renderBackend: { video: { mode: 'local', modelId: 'example' } },
    commissionProduction: {
      destination, ...(destination === 'music-video-project' && { trackId: 'track-1', references: { mode: 'local', modelId: 'example' } }), title: 'The crossing', intent: 'Sail home.', model3dTarget: 'trellis2',
      projectText: 'The ship sails.', universeId: 'u-1', moodBoardId: 'b-1', openingFrame: video,
      subjects: [
        { type: 'character', ingredientId: 'cat-chr-fixed', name: 'Keeper', description: 'Blue coat', sheet: true },
        { type: 'place', name: 'Bay', description: 'Still water' },
      ],
    },
    plan: { steps: [image('sheet-1', 'sheet'), ...(video ? [image('opening-frame', 'opening'), {
      stepId: 'render-1', status: 'done', toolName: 'media_enqueueVideoJob',
      args: { params: { prompt: 'Sail' } }, result: { jobId: 'clip', durationSeconds: 7.625 },
    }] : [image('render-1', 'finished')])] },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  io.create.mockResolvedValue({ id: 'native-1' });
});

describe('commission projects', () => {
  it.each(Object.keys(COMMISSION_DESTINATIONS))('files %s once with the right completed media and an editor link', async kind => {
    io.project = project(kind);
    await Promise.all([finishCommissionDestination('cd-1'), finishCommissionDestination('cd-1')]);
    expect(io.create).toHaveBeenCalledOnce();
    expect(io.project.commissionOutput).toEqual({ kind, id: 'native-1', ready: true });
    expect(commissionOutputLink(io.project.commissionOutput).to).toBe(COMMISSION_DESTINATIONS[kind].path + 'native-1');
    const [input, extra] = io.create.mock.calls[0];
    switch (kind) {
      case 'film': {
        expect(input).toMatchObject({ kind: 'screenplay', universeId: 'u-1' });
        expect(io.director).toHaveBeenCalledWith('native-1', { projectId: 'cd-1' });
        expect(io.link).toHaveBeenCalledWith([{ ingredientId: 'cat-chr-fixed', refKind: 'work', refId: 'native-1', role: 'reference' }]);
        const film = filmScript(input.body);
        expect(film.issues).toEqual([]);
        expect(film.scenes).toMatchObject([{ action: 'The ship sails.', endSec: 7.625, takes: [{ filename: 'clip.mp4' }] }]);
        expect(io.attach).toHaveBeenCalledWith('native-1', { posterFile: 'opening.webp', moodBoardId: 'b-1' });
        break;
      }
      case 'music-video-project':
        expect(input).toMatchObject({
          trackId: 'track-1', imageModelId: 'example',
          concept: { prompt: 'The ship sails.', subjects: [{ ingredientId: 'cat-chr-fixed' }, { localOnly: true }] },
          videoSettings: { backend: 'local', modelId: 'example' }, visualSpec: { moodBoardId: 'b-1' },
        });
        expect(io.attach.mock.calls[0][1]).toEqual([{ kind: 'image', assetId: 'sheet.webp' }, { kind: 'image', assetId: 'opening.webp' }, { kind: 'video', assetId: 'clip' }]);
        break;
      case 'storyboard': {
        expect(io.link).toHaveBeenCalledWith([{ ingredientId: 'cat-chr-fixed', refKind: 'storyboard', refId: 'native-1', role: 'cast' }]);
        const board = sanitizeStoryboard({ id: 'sb-1', ...input, ...extra });
        expect(board.beats[0].panels).toMatchObject([{ takes: [{ image: 'finished.webp' }], castIds: ['cat-chr-fixed'] }]);
        break;
      }
      case 'image-to-3d':
        expect(input).toMatchObject({ filename: 'finished.webp', target: 'trellis2' });
        break;
      case 'blender-model':
        expect(io.attach).toHaveBeenCalledWith('native-1', { images: [{ filename: 'finished.webp' }] });
        break;
      case 'mood-board':
        expect(io.attach).toHaveBeenCalledWith('native-1', expect.objectContaining({ mediaKey: 'image:finished.webp' }));
        break;
      case 'tarot':
      case 'playing':
        expect(input.kind).toBe(kind);
        expect(io.attach).toHaveBeenCalledWith('native-1', 'card-1', { imageRefs: ['finished.webp'], prompt: 'Islands' });
        break;
      case 'story':
        expect(input).toMatchObject({ body: 'The ship sails.', kind: 'short-story' });
        expect(io.attach.mock.calls[0][1].posterFile).toBe('finished.webp');
        break;
      case 'loom':
        expect(input.premise).toBe('The ship sails.');
        break;
    }
  });

  it('files panels in the requested order when a retry rendered the first panel last', async () => {
    io.project = project('storyboard');
    const { steps } = io.project.plan;
    steps.unshift({ ...steps[1], stepId: 'render-2', result: { jobId: 'next', filename: 'next.png' } });
    await finishCommissionDestination('cd-1');
    expect(io.create.mock.calls[0][1].beats[0].panels.map(p => p.takes[0].image)).toEqual(['finished.webp', 'next.png']);
  });

  it('resumes the same native project after its attachment fails', async () => {
    io.project = project('film');
    io.attach.mockRejectedValueOnce(new Error('Offline'));
    await expect(finishCommissionDestination('cd-1')).rejects.toThrow('Offline');
    expect(io.project.commissionOutput).toEqual({ kind: 'film', id: 'native-1' });
    await finishCommissionDestination('cd-1');
    expect(io.create).toHaveBeenCalledOnce();
    expect(io.project.commissionOutput.ready).toBe(true);
  });

  it('never creates a project from reference sheets alone or from a stopped run', async () => {
    io.project = project('film');
    io.project.status = 'paused';
    await finishCommissionDestination('cd-1');
    io.project.status = 'rendering';
    io.project.plan.steps.pop();
    await expect(finishCommissionDestination('cd-1')).rejects.toThrow(/required render/);
    expect(io.create).not.toHaveBeenCalled();
  });
});
