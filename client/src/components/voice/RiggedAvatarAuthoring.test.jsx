import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RiggedAvatarAuthoring from './RiggedAvatarAuthoring.jsx';
import { buildRiggedAvatarTask } from './riggedAvatarAuthoring.js';

const mocks = vi.hoisted(() => ({
  addCosTask: vi.fn(), generateCatalogSurfaceMap: vi.fn(), attachCatalogIngredientGeneratedImage: vi.fn(),
  makeApproximateNormalsFile: vi.fn(), uploadGalleryImage: vi.fn(), createCatalogIngredient: vi.fn(), refetch: vi.fn(), attachCatalogExistingSurfaceMap: vi.fn(),
  records: [], media: [], missingMedia: [],
}));
vi.mock('../../services/apiAgents.js', () => ({ addCosTask: mocks.addCosTask }));
vi.mock('../../services/apiCatalog.js', () => ({
  attachCatalogIngredientGeneratedImage: mocks.attachCatalogIngredientGeneratedImage,
  attachCatalogExistingSurfaceMap: mocks.attachCatalogExistingSurfaceMap,
  createCatalogIngredient: mocks.createCatalogIngredient,
  generateCatalogSurfaceMap: mocks.generateCatalogSurfaceMap,
  getCatalogImageHolders: vi.fn(), getCatalogIngredientDetails: vi.fn(),
}));
vi.mock('../../services/apiImageVideo.js', () => ({ uploadGalleryImage: mocks.uploadGalleryImage }));
vi.mock('./riggedAvatarNormals.js', () => ({ makeApproximateNormalsFile: mocks.makeApproximateNormalsFile }));
vi.mock('../../hooks/useSocketResource.js', () => ({ useSocketResource: (_fn, options) => ({
  data: options.resourceKey === 'portrait.png' ? { records: mocks.records } : { media: mocks.media, missingMedia: mocks.missingMedia },
  loading: false, error: null, refetch: mocks.refetch,
}) }));
vi.mock('../../hooks/useProviderModels.js', () => ({ default: () => ({
  providers: [{ id: 'coding-provider', enabled: true }], selectedProviderId: 'coding-provider', selectedModel: 'coding-model',
  availableModels: ['coding-model'], loading: false, setSelectedProviderId: vi.fn(), setSelectedModel: vi.fn(),
}) }));
vi.mock('../ProviderModelSelector.jsx', () => ({ default: () => <div>Modeling provider selection</div> }));
vi.mock('../media/CatalogPickerPane.jsx', () => ({ default: ({ onPickIngredient }) => <button type="button" onClick={() => onPickIngredient({ id: 'existing-character', type: 'character' })}>Existing character</button> }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const open = (onSelectRig = vi.fn()) => {
  render(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={onSelectRig} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Make or select a rigged avatar'));
  return onSelectRig;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.records = [{ ingredientId: 'character-1', name: 'Test Avatar', type: 'character', kind: 'portrait', maps: [
    { mediaKey: 'depth-good.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true } },
    { mediaKey: 'depth-failed.png', type: 'depth', check: { ok: false } },
    { mediaKey: 'normals.png', type: 'normals', check: { ok: true } },
  ] }];
  mocks.media = [{ mediaKey: 'finished.glb', kind: 'model' }, { mediaKey: 'absent.glb', kind: 'model' }, { mediaKey: 'deleted.glb', kind: 'model', deleted: true }];
  mocks.missingMedia = [{ mediaKey: 'absent.glb' }];
  mocks.addCosTask.mockResolvedValue({ id: 'task-fixture' });
  mocks.generateCatalogSurfaceMap.mockResolvedValue({ started: true });
});

describe('rig authoring workflow', () => {
  it('queues the exact reviewed task using selected maps, never changes the renderer', async () => {
    const select = open();
    const queue = screen.getByRole('button', { name: 'Queue modeling task' });
    expect(queue).toBeDisabled();
    expect(screen.queryByRole('option', { name: /depth-failed/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Depth candidate'), { target: { value: 'depth-good.png' } });
    fireEvent.change(screen.getByLabelText('Normal candidate'), { target: { value: 'normals.png' } });
    fireEvent.click(queue);
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'coding-provider', model: 'coding-model', worktreeChangesExpected: false, noCodeOutput: true, openPR: false, includeDigitalTwin: false,
      prompt: expect.stringContaining('"normals":"normals.png"'),
    }), { silent: true }));
    expect(await screen.findByRole('link', { name: 'Track the modeling task' })).toHaveAttribute('href', '/cos/tasks?task=task-fixture&source=user');
    expect(select).not.toHaveBeenCalled();
  });

  it('starts only local depth and excludes unavailable or retired models from explicit selection', async () => {
    const select = open();
    fireEvent.click(screen.getByText('Estimate depth locally'));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledWith('character-1', {
      mediaKey: 'portrait.png', kind: 'portrait', type: 'depth', mode: 'local-depth',
    }, { silent: true }));
    expect(screen.queryByRole('option', { name: 'absent.glb' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'deleted.glb' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Choose a finished model/), { target: { value: 'finished.glb' } });
    fireEvent.click(screen.getByText('Validate and select model'));
    await waitFor(() => expect(select).toHaveBeenCalledWith({ mediaKey: 'finished.glb' }));
  });

  it('derives from a passing local depth map and files the normals against the same portrait', async () => {
    const file = new File(['test'], 'normals.png', { type: 'image/png' });
    mocks.makeApproximateNormalsFile.mockResolvedValue(file);
    mocks.uploadGalleryImage.mockResolvedValue({ filename: 'derived-normals.png' });
    mocks.attachCatalogExistingSurfaceMap.mockResolvedValue({ attached: true, check: { ok: true } });
    open();
    const derive = screen.getByText('Derive approximate normals from local depth');
    expect(derive).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Depth candidate'), { target: { value: 'depth-good.png' } });
    fireEvent.click(derive);
    await waitFor(() => expect(mocks.attachCatalogExistingSurfaceMap).toHaveBeenCalledWith('character-1', {
      mediaKey: 'portrait.png', kind: 'portrait', type: 'normals', mapKey: 'derived-normals.png',
    }, { silent: true }));
    expect(mocks.makeApproximateNormalsFile).toHaveBeenCalledWith('depth-good.png');
    expect(mocks.uploadGalleryImage).toHaveBeenCalledWith(file, { silent: true });
  });

  it('links to an existing character without creating another record', async () => {
    mocks.records = [];
    mocks.attachCatalogIngredientGeneratedImage.mockResolvedValue({ attached: true });
    open();
    fireEvent.click(screen.getByText('Link or create character'));
    fireEvent.click(screen.getByText('Existing character'));
    await waitFor(() => expect(mocks.attachCatalogIngredientGeneratedImage).toHaveBeenCalledWith('existing-character', { mediaKey: 'portrait.png' }, { silent: true }));
    expect(mocks.createCatalogIngredient).not.toHaveBeenCalled();
  });

  it('specifies local derived approximate normals and model media filing when no normal is selected', () => {
    const task = buildRiggedAvatarTask({ characterId: 'character-1', avatarFilename: 'portrait.png', depthKey: 'depth-good.png', provider: 'coding-provider' });
    expect(task.prompt).toContain('"normals":null');
    expect(task.prompt).toContain('approximate camera-space normals');
    expect(task.prompt).toContain('POST /api/catalog/ingredients/{id}/media/upload');
    expect(task.prompt).toContain('no external URIs');
    expect(task.prompt).toContain('Leave channel renderer and avatar settings untouched');
  });
});
