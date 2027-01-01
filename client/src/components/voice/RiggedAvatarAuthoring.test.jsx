import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RiggedAvatarAuthoring from './RiggedAvatarAuthoring.jsx';
import { buildRiggedAvatarTask } from './riggedAvatarAuthoring.js';

const mocks = vi.hoisted(() => ({
  addCosTask: vi.fn(),
  getCosTask: vi.fn(),
  generateCatalogSurfaceMap: vi.fn(),
  attachCatalogIngredientGeneratedImage: vi.fn(),
  createCatalogIngredient: vi.fn(),
  refetchHolders: vi.fn(),
  refetchMedia: vi.fn(),
  taskUpdateCallback: null,
  socketEvents: new Map(),
  selectedProviderId: 'coding-provider',
  selectedModel: 'coding-model',
  records: [],
  media: [],
  missingMedia: [],
}));

vi.mock('../../services/apiAgents.js', () => ({
  addCosTask: mocks.addCosTask,
  getCosTask: mocks.getCosTask,
}));
vi.mock('../../services/apiCatalog.js', () => ({
  attachCatalogIngredientGeneratedImage: mocks.attachCatalogIngredientGeneratedImage,
  createCatalogIngredient: mocks.createCatalogIngredient,
  generateCatalogSurfaceMap: mocks.generateCatalogSurfaceMap,
  getCatalogImageHolders: vi.fn(),
  getCatalogIngredientDetails: vi.fn(),
}));
vi.mock('../../hooks/useCosTaskUpdates.js', () => ({
  useCosTaskUpdates: (cb) => { mocks.taskUpdateCallback = cb; },
}));
vi.mock('../../hooks/useSocketEvent.js', () => ({
  useSocketEvent: (event, cb, options = {}) => {
    if (options.enabled === false) return;
    mocks.socketEvents.set(event, cb);
  },
}));
vi.mock('../../hooks/useSocketResource.js', () => ({
  useSocketResource: (_fn, options) => {
    const isHolders = options.resourceKey === 'portrait.png' || options.resourceKey === 'portrait-2.png';
    return {
      data: isHolders ? { records: mocks.records } : { media: mocks.media, missingMedia: mocks.missingMedia },
      loading: false,
      error: null,
      refetch: isHolders ? mocks.refetchHolders : mocks.refetchMedia,
    };
  },
}));
vi.mock('../../hooks/useProviderModels.js', () => ({
  default: () => ({
    providers: [
      { id: 'coding-provider', enabled: true },
      { id: 'alt-provider', enabled: true },
    ],
    selectedProviderId: mocks.selectedProviderId,
    selectedModel: mocks.selectedModel,
    availableModels: ['coding-model', 'alt-model'],
    loading: false,
    setSelectedProviderId: vi.fn((id) => { mocks.selectedProviderId = id; }),
    setSelectedModel: vi.fn((id) => { mocks.selectedModel = id; }),
  }),
}));
vi.mock('../ProviderModelSelector.jsx', () => ({ default: () => <div>Modeling provider selection</div> }));
vi.mock('../media/CatalogPickerPane.jsx', () => ({
  default: ({ onPickIngredient }) => (
    <button type="button" onClick={() => onPickIngredient({ id: 'existing-character', type: 'character' })}>
      Existing character
    </button>
  ),
}));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const open = (onSelectRig = vi.fn(), extraProps = {}) => {
  const rendered = render(
    <MemoryRouter>
      <RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={onSelectRig} {...extraProps} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: '3D avatar setup' }));
  return { select: onSelectRig, ...rendered };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskUpdateCallback = null;
  mocks.socketEvents.clear();
  mocks.selectedProviderId = 'coding-provider';
  mocks.selectedModel = 'coding-model';
  mocks.records = [{
    ingredientId: 'character-1',
    name: 'Test Avatar',
    type: 'character',
    kind: 'portrait',
    maps: [
      { mediaKey: 'depth-good.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true } },
      { mediaKey: 'depth-failed.png', type: 'depth', check: { ok: false } },
      { mediaKey: 'normals.png', type: 'normals', check: { ok: true } },
    ],
  }];
  mocks.media = [
    { mediaKey: 'finished.glb', kind: 'model', caption: 'Studio head avatar' },
    { mediaKey: 'absent.glb', kind: 'model' },
    { mediaKey: 'deleted.glb', kind: 'model', deleted: true },
  ];
  mocks.missingMedia = [{ mediaKey: 'absent.glb' }];
  mocks.addCosTask.mockResolvedValue({ id: 'task-fixture' });
  mocks.getCosTask.mockResolvedValue({ task: { id: 'task-fixture', status: 'pending' }, source: 'user' });
  mocks.generateCatalogSurfaceMap.mockResolvedValue({ started: true });
  mocks.refetchHolders.mockResolvedValue(undefined);
  mocks.refetchMedia.mockResolvedValue(undefined);
});

describe('guided 3D avatar setup workflow', () => {
  it('hides graphics jargon, raw mediaKey filenames, and technical controls while Advanced is collapsed', () => {
    const { container } = open(vi.fn(), { currentRig: { mediaKey: 'finished.glb' } });
    const text = container.textContent;
    for (const banned of [
      'Depth candidate',
      'Normal candidate',
      'inverse-depth gradients',
      '8-bit samples',
      'Select a Catalog GLB',
      'voice rig contract',
      'depth-good.png',
      'normals.png',
      'finished.glb',
      'portrait.png',
    ]) {
      expect(text).not.toContain(banned);
    }
    expect(screen.queryByText('Modeling provider selection')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Creative Catalog/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Studio head avatar' })).toBeInTheDocument();
  });

  it('auto-selects the latest passing depth map and queues a build on one click without activating a rig', async () => {
    const { select } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'coding-provider',
      model: 'coding-model',
      worktreeChangesExpected: false,
      noCodeOutput: true,
      openPR: false,
      includeDigitalTwin: false,
      prompt: expect.stringContaining('"depthMap":"depth-good.png"'),
    }), { silent: true }));
    await waitFor(() => expect(mocks.getCosTask).toHaveBeenCalledWith('task-fixture', { silent: true }));
    expect(screen.getByRole('status')).toHaveTextContent('3D avatar build queued');
    expect(select).not.toHaveBeenCalled();
  });

  it('prepares depth locally when no passing depth map exists, then queues the modeling task automatically', async () => {
    mocks.records[0].maps = [];
    const { rerender } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));

    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledWith('character-1', {
      mediaKey: 'portrait.png', kind: 'portrait', type: 'depth', mode: 'local-depth',
    }, { silent: true }));
    expect(screen.getByRole('status')).toHaveTextContent('Preparing 3D shape locally');
    expect(mocks.addCosTask).not.toHaveBeenCalled();

    // Simulate catalog:primitive-changed delivering the passing local depth map.
    mocks.records = [{
      ...mocks.records[0],
      maps: [{ mediaKey: 'depth-fresh.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true } }],
    }];
    rerender(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={vi.fn()} /></MemoryRouter>);

    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('"depthMap":"depth-fresh.png"'),
    }), { silent: true }));
  });

  it('recovers from an async local depth inference failure with no candidate map attached and exposes Retry', async () => {
    mocks.records[0].maps = [];
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));

    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toHaveTextContent('Preparing 3D shape locally');
    expect(screen.getByRole('button', { name: 'Preparing 3D shape…' })).toBeDisabled();

    // Local inference fails without attaching any failed depth map candidate to the record.
    act(() => {
      mocks.socketEvents.get('catalog:local-depth')?.({
        ingredientId: 'character-1',
        mediaKey: 'portrait.png',
        status: 'failed',
        error: 'Depth model is not installed',
      });
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Depth model is not installed');
    expect(screen.getByRole('button', { name: 'Build 3D avatar' })).toBeEnabled();
    expect(mocks.addCosTask).not.toHaveBeenCalled();

    // Clicking Retry starts local depth preparation again.
    fireEvent.click(screen.getByRole('button', { name: 'Retry build' }));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledTimes(2));
  });

  it('hands off to modeling queue when a passing depth map arrives before the initial depth request settles', async () => {
    mocks.records[0].maps = [];
    let resolveDepthRequest;
    mocks.generateCatalogSurfaceMap.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDepthRequest = resolve; }),
    );

    const { rerender } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledTimes(1));

    // Passing-map socket update arrives while the initial POST is still in flight (pending.current === true).
    mocks.records = [{
      ...mocks.records[0],
      maps: [{ mediaKey: 'depth-early.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true } }],
    }];
    rerender(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={vi.fn()} /></MemoryRouter>);
    expect(mocks.addCosTask).not.toHaveBeenCalled();

    // Once the initial POST/refetch settles, the automatic queue handoff runs without getting dropped.
    await act(async () => { resolveDepthRequest({ started: true, local: true }); });
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('"depthMap":"depth-early.png"'),
    }), { silent: true }));
  });

  it('keeps the requested provider pinned during prep and cancels prep if the linked character changes', async () => {
    mocks.records = [
      { ingredientId: 'character-1', name: 'Test Avatar', type: 'character', kind: 'portrait', maps: [] },
      { ingredientId: 'character-2', name: 'Second Avatar', type: 'character', kind: 'portrait', maps: [] },
    ];
    const { rerender } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledTimes(1));

    // Changing provider/model in Advanced while preparing must not silently change the queued build.
    mocks.selectedProviderId = 'alt-provider';
    mocks.selectedModel = 'alt-model';
    rerender(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={vi.fn()} /></MemoryRouter>);

    act(() => {
      mocks.socketEvents.get('catalog:local-depth')?.({
        ingredientId: 'character-1',
        mediaKey: 'portrait.png',
        status: 'completed',
        filename: 'depth-pinned.png',
        check: { ok: true, reasons: [] },
      });
    });

    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'coding-provider',
      model: 'coding-model',
      prompt: expect.stringContaining('"depthMap":"depth-pinned.png"'),
    }), { silent: true }));

    // Switching character while preparing cancels the in-flight prep so an older completion is ignored.
    mocks.addCosTask.mockClear();
    fireEvent.change(screen.getByLabelText('Linked character'), { target: { value: 'character-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByLabelText('Linked character'), { target: { value: 'character-1' } });
    act(() => {
      mocks.socketEvents.get('catalog:local-depth')?.({
        ingredientId: 'character-2',
        mediaKey: 'portrait.png',
        status: 'completed',
        filename: 'depth-stale.png',
        check: { ok: true, reasons: [] },
      });
    });
    expect(mocks.addCosTask).not.toHaveBeenCalled();
  });

  it('tracks live CoS status transitions, auto-refreshes models on completion, and applies in one click', async () => {
    const { select, rerender } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledTimes(1));

    act(() => { mocks.taskUpdateCallback?.({ id: 'task-fixture', status: 'in_progress' }); });
    expect(screen.getByRole('status')).toHaveTextContent('Building 3D avatar');

    // When the task completes, a new GLB is returned by the refreshed media list.
    mocks.refetchMedia.mockImplementation(async () => {
      mocks.media = [{ mediaKey: 'fresh-avatar.glb', kind: 'model' }, ...mocks.media];
    });
    act(() => { mocks.taskUpdateCallback?.({ id: 'task-fixture', status: 'completed' }); });

    await waitFor(() => expect(mocks.refetchMedia).toHaveBeenCalledTimes(1));
    rerender(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait.png" onSelectRig={select} /></MemoryRouter>);

    await waitFor(() => expect(screen.getByLabelText(/Saved 3D avatars/)).toHaveValue('fresh-avatar.glb'));
    expect(screen.getByText(/New 3D avatar ready/)).toBeInTheDocument();
    expect(select).not.toHaveBeenCalled();

    // Unavailable and deleted models remain excluded.
    expect(screen.queryByRole('option', { name: /absent/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /deleted/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Use this 3D avatar' }));
    await waitFor(() => expect(select).toHaveBeenCalledWith({ mediaKey: 'fresh-avatar.glb' }));
  });

  it('shows a plain failure summary with retry and translates server compatibility errors inline', async () => {
    const select = vi.fn().mockRejectedValue(new Error('Rig needs the named OpenXR mouth, tongue and blink morph targets.'));
    open(select);
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledTimes(1));

    act(() => { mocks.taskUpdateCallback?.({ id: 'task-fixture', status: 'failed', error: 'Blender export failed' }); });
    expect(screen.getByRole('alert')).toHaveTextContent('Blender export failed');

    mocks.addCosTask.mockResolvedValueOnce({ id: 'task-retry' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry build' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledTimes(2));

    // Selecting an incompatible model translates the server error into plain language.
    fireEvent.change(screen.getByLabelText(/Saved 3D avatars/), { target: { value: 'finished.glb' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this 3D avatar' }));
    expect(await screen.findByText(/missing the facial animation shapes needed for talking and blinking/i)).toBeInTheDocument();
  });

  it('exposes maps, local normal derivation, provider selector, prompt preview, and external links inside Advanced', async () => {
    mocks.generateCatalogSurfaceMap.mockResolvedValue({ local: true, filename: 'derived-normals.png', usable: true });

    open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('Modeling provider selection')).toBeInTheDocument();
    expect(screen.getByText('Review exact modeling instructions')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Test Avatar in Creative Catalog/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open task in Chief of Staff' })).toHaveAttribute('href', '/cos/tasks?task=task-fixture&source=user');
    expect(screen.queryByRole('option', { name: /depth-failed/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Normal map'), { target: { value: 'normals.png' } });
    fireEvent.click(screen.getByRole('button', { name: 'Derive approximate normals locally' }));
    await waitFor(() => expect(mocks.generateCatalogSurfaceMap).toHaveBeenCalledWith('character-1', {
      mediaKey: 'portrait.png', kind: 'portrait', type: 'normals', mode: 'local-normals', depthKey: 'depth-good.png',
    }, { silent: true }));
  });

  it('builds from an aligned depth map over a newer misaligned one, and names an override', async () => {
    mocks.records[0].maps = [
      { mediaKey: 'depth-shifted.png', type: 'depth', source: { mode: 'codex' }, check: { ok: true }, registration: 'mismatch', overridden: false, usable: false },
      { mediaKey: 'depth-good.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true }, registration: 'uncertain', overridden: false, usable: true },
      { mediaKey: 'normals-chosen.png', type: 'normals', source: { mode: 'codex' }, check: { ok: true }, registration: 'mismatch', overridden: true, usable: true },
    ];
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByLabelText('Depth map')).toHaveValue('depth-good.png');
    expect(screen.queryByRole('option', { name: /alignment mismatch$/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'codex #1 · alignment mismatch, used by your choice' })).toBeInTheDocument();
    expect(screen.getByText(/did not pass quality or alignment checks and are hidden/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(mocks.addCosTask).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mocks.addCosTask.mock.calls[0])).toContain('depth-good.png');
  });

  it('resets active build tracking when the channel portrait changes', async () => {
    const { rerender } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Build 3D avatar' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('3D avatar build queued'));

    rerender(<MemoryRouter><RiggedAvatarAuthoring avatarFilename="portrait-2.png" onSelectRig={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '3D avatar setup' })).toHaveAttribute('aria-expanded', 'false');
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
