import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  exportUniverseMarkdown: vi.fn(),
  getUniverse: vi.fn(),
  restoreUniverseStarter: vi.fn(),
  importUniverseMarkdown: vi.fn(),
  waitForUniverseWrites: vi.fn(),
}));
const downloadMock = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const hookMocks = vi.hoisted(() => ({
  useUniverseDraft: vi.fn(),
  useUniverseExpand: vi.fn(),
  useUniverseGallery: vi.fn(),
  useUniverseRender: vi.fn(),
  useUniverseTabs: vi.fn(),
  useUniverseBucketActions: vi.fn(),
}));

vi.mock('../../services/apiUniverseBuilder.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...apiMocks,
  WORLD_CATEGORY_KEY_MAX: 64,
}));
vi.mock('../../lib/downloadBlob', () => downloadMock);
vi.mock('../ui/Toast', () => ({ default: toastMock }));
vi.mock('./useUniverseDraft', () => ({ default: hookMocks.useUniverseDraft }));
vi.mock('./useUniverseExpand', () => ({ default: hookMocks.useUniverseExpand }));
vi.mock('./useUniverseGallery', () => ({ default: hookMocks.useUniverseGallery }));
vi.mock('./useUniverseRender', () => ({ default: hookMocks.useUniverseRender }));
vi.mock('./useUniverseTabs', () => ({ default: hookMocks.useUniverseTabs }));
vi.mock('./useUniverseBucketActions', () => ({ default: hookMocks.useUniverseBucketActions }));
vi.mock('../EntityCombobox', () => ({ default: ({ onPick }) => <button type="button" onClick={() => onPick({ id: 'u2' })}>Pick second universe</button> }));
vi.mock('../media/MediaPreview', () => ({ default: () => null }));
vi.mock('../sharing/OriginBadge', () => ({ default: () => null }));
vi.mock('../sharing/ShareToButton', () => ({ default: () => null }));
vi.mock('../sharing/SyncToPeerButton', () => ({ default: () => null }));
vi.mock('../ui/TabPills', () => ({ default: () => null, TabPanel: ({ children }) => children }));
vi.mock('./CompositeSheetsEditor', () => ({ default: () => null }));
vi.mock('./RenderTab', () => ({ default: () => null }));
vi.mock('./UniverseBibleTab', () => ({ default: () => null }));
vi.mock('./graph/UniverseGraphTab', () => ({ default: () => null }));
vi.mock('./UniverseCategoryEditor', () => ({ CategoryEditor: () => null }));
vi.mock('./UniverseTrunkPanels', () => ({ OtherTab: () => null, TrunkView: () => null }));
vi.mock('../icons', () => {
  const Icon = () => null;
  return {
    ArrowLeft: Icon, BookOpen: Icon, FolderTree: Icon, ImagePlus: Icon, Layers: Icon,
    ListTodo: Icon, Loader2: Icon, MapPin: Icon, Network: Icon, Package: Icon, Plus: Icon, Save: Icon,
    Trash2: Icon, Upload: Icon, Users: Icon, AlertTriangle: Icon, X: Icon,
  };
});

import UniverseBuilder from '../../pages/UniverseBuilder.jsx';
import UniverseBuilderPage from './UniverseBuilderPage.jsx';

const navigateRef = { current: null };

function NavigationProbe() {
  navigateRef.current = useNavigate();
  return null;
}

const makeDraft = (id) => ({
  id,
  name: id === 'u1' ? 'First World' : 'Second World',
  categories: {},
  compositeSheets: [],
  characters: [],
  places: [],
  objects: [],
  influences: { embrace: [], avoid: [] },
  styleReferences: [],
  origin: null,
});

const fn = () => vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  navigateRef.current = null;
  apiMocks.waitForUniverseWrites.mockResolvedValue(true);
  hookMocks.useUniverseDraft.mockImplementation(({ selectedId }) => {
    const draft = makeDraft(selectedId);
    return {
      activeProviderId: null,
      addCategory: fn(),
      assignBucketKind: fn(),
      availableBackends: [],
      availableLoras: [],
      clearPendingCanonAdditions: fn(),
      draft,
      draftReady: true,
      draftReadError: null,
      retryDraft: fn(),
      draftRef: { current: draft },
      effectiveDefaultMode: null,
      flushDraftIfDirty: vi.fn().mockResolvedValue(true),
      handleCanonChange: fn(),
      handleCreateNamed: fn(),
      handleDelete: fn(),
      handleSave: fn(),
      imageCfg: {},
      imageModels: [],
      loading: false,
      markDraftSaved: fn(),
      mountedRef: { current: true },
      newCategoryName: '',
      pendingCanonAdditionsRef: { current: {} },
      pendingDeleteId: null,
      providerLabel: '',
      providerModels: [],
      providers: [],
      adoptStyleGuideFromBoard: fn(),
      persistStyleReference: fn(),
      removeCategory: fn(),
      removeStyleReference: fn(),
      runs: [],
      saving: false,
      setCanonDirty: fn(),
      setDraft: fn(),
      setNewCategoryName: fn(),
      setPendingDeleteId: fn(),
      setRenderPin: fn(),
      setRuns: fn(),
      setSaving: fn(),
      setWorlds: fn(),
      styleProbeDirty: false,
      syncEntryIdsFromServer: fn(),
      toggleLock: fn(),
      universes: [],
      updateCategory: fn(),
      updateCompositeSheets: fn(),
      updateDraft: fn(),
    };
  });
  hookMocks.useUniverseExpand.mockReturnValue({
    expanding: false, handleExpand: fn(), refine: fn(),
  });
  hookMocks.useUniverseGallery.mockReturnValue({
    previewItems: [], preview: null, setPreview: fn(), previewActions: {
      handleClean: fn(), handleContinue: fn(), handleRemix: fn(),
      handleRemoveWatermark: fn(), handleSendToImage: fn(), handleSendToVideo: fn(),
    }, openPreviewByFilename: fn(), openVariationPreview: fn(), annotations: {},
    updateAnnotation: fn(), bumpGalleryRefresh: fn(),
  });
  hookMocks.useUniverseRender.mockReturnValue({
    canRender: false, clearPendingForEntry: fn(), handleRender: fn(),
    pendingHeadByEntryId: {}, renderOpts: {}, rendering: false, runRender: fn(), setRenderOpts: fn(),
  });
  hookMocks.useUniverseTabs.mockReturnValue({
    activeBucket: null, activeTab: 'bible', bucketsByKind: {
      characters: [], places: [], objects: [], other: [],
    }, hasOtherBuckets: false, setBucket: fn(), setTab: fn(),
  });
  hookMocks.useUniverseBucketActions.mockReturnValue({
    autoSorting: false, handleAutoSort: fn(), handleGenerateInCategory: fn(),
    handlePromoteVariation: fn(), promoting: false,
  });
});

describe('UniverseBuilderPage draft admission', () => {
  it('guards universe switches and route exits, but allows search changes and a saved draft to leave', async () => {
    const defaultDraft = hookMocks.useUniverseDraft.getMockImplementation();
    let dirty = true;
    hookMocks.useUniverseDraft.mockImplementation(args => ({ ...defaultDraft(args), isDirty: dirty }));
    const view = () => (
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
          <Route path="/universes" element={<p>Universe index</p>} />
          <Route path="/away" element={<p>Other page</p>} />
        </Routes>
      </MemoryRouter>
    );
    const { rerender } = render(view());
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    await act(() => navigateRef.current('/universes/u1?tab=cast&bucket=heroes&series=s1'));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    await act(() => navigateRef.current('/universes/u2'));
    expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('link', { name: 'All Universes' }));
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await act(() => navigateRef.current('/away'));
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();

    dirty = false;
    rerender(view());
    expect(await screen.findByText('Other page')).toBeInTheDocument();
    const cleanUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it('discards the draft when the user confirms a universe switch', async () => {
    const defaultDraft = hookMocks.useUniverseDraft.getMockImplementation();
    hookMocks.useUniverseDraft.mockImplementation(args => ({ ...defaultDraft(args), isDirty: args.selectedId === 'u1' }));
    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes><Route path="/universes/:universeId" element={<UniverseBuilderPage />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pick second universe' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(hookMocks.useUniverseDraft).toHaveBeenLastCalledWith(expect.objectContaining({ selectedId: 'u2' })));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });

  it('offers a retry for failed setup reads on the new universe route', () => {
    const defaultDraft = hookMocks.useUniverseDraft.getMockImplementation();
    const refresh = vi.fn();
    hookMocks.useUniverseDraft.mockImplementation(args => ({ ...defaultDraft(args), setupFailed: true, refresh }));
    render(<MemoryRouter initialEntries={['/universes/new']}><UniverseBuilder create /></MemoryRouter>);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load universe setup data');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('announces different headings on the create and edit routes', async () => {
    render(
      <MemoryRouter initialEntries={['/universes/new']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/new" element={<UniverseBuilder create />} />
          <Route path="/universes/:universeId" element={<UniverseBuilder />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'New Universe' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();

    await act(() => navigateRef.current('/universes/u1'));
    expect(screen.getByRole('heading', { level: 1, name: 'Universe Builder' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('hides draft actions while loading and exposes an inline retry on failure', () => {
    const draft = hookMocks.useUniverseDraft({ selectedId: 'u1' });
    const retryDraft = vi.fn();
    hookMocks.useUniverseDraft.mockReturnValue({ ...draft, draftReady: false, draftReadError: null, retryDraft });
    const view = () => <MemoryRouter initialEntries={['/universes/u1']}>
      <Routes><Route path="/universes/:universeId" element={<UniverseBuilderPage />} /></Routes>
    </MemoryRouter>;
    const { rerender } = render(view());
    expect(screen.getByRole('status')).toHaveTextContent('Loading universe');
    expect(screen.queryByRole('button', { name: /^Save$/ })).not.toBeInTheDocument();
    hookMocks.useUniverseDraft.mockReturnValue({ ...draft, draftReady: false, draftReadError: 'World unavailable', retryDraft });
    rerender(view());
    expect(screen.getByRole('alert')).toHaveTextContent('World unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading universe' }));
    expect(retryDraft).toHaveBeenCalledTimes(1);
    hookMocks.useUniverseDraft.mockReturnValue({ ...draft, draftReady: true });
    rerender(view());
    expect(screen.getByRole('button', { name: /^Save$/ })).toBeEnabled();
  });
});

describe('UniverseBuilderPage Markdown export', () => {
  it('does not download a response after navigating to another universe', async () => {
    let resolveExport;
    apiMocks.exportUniverseMarkdown.mockReturnValueOnce(new Promise((resolve) => {
      resolveExport = resolve;
    }));

    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Export .md' }));
    await waitFor(() => expect(apiMocks.exportUniverseMarkdown).toHaveBeenCalledWith('u1', { silent: true }));

    act(() => { navigateRef.current('/universes/u2'); });
    await act(async () => { resolveExport('# First World\n'); });

    expect(downloadMock.downloadBlob).not.toHaveBeenCalled();
  });

  it('downloads the current universe Markdown with the shared filename and MIME type', async () => {
    apiMocks.exportUniverseMarkdown.mockResolvedValueOnce('# First World\n');

    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Export .md' }));
    await waitFor(() => expect(downloadMock.downloadBlob).toHaveBeenCalledWith(
      '# First World\n', 'first-world.md', 'text/markdown',
    ));
    expect(toastMock.success).toHaveBeenCalledWith('Downloaded first-world.md');
  });

  it('refuses export when a pending universe write exceeds the wait bound', async () => {
    apiMocks.waitForUniverseWrites.mockResolvedValueOnce(false);

    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Export .md' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(
      'Changes are still saving — try the export again in a moment',
    ));
    expect(apiMocks.exportUniverseMarkdown).not.toHaveBeenCalled();
  });
});

describe('UniverseBuilderPage Markdown import', () => {
  it('imports a selected Markdown file into the current universe', async () => {
    const markdown = '# Imported World\n\n**Premise:** A new story premise.';
    const file = new File([markdown], 'imported-world.md', { type: 'text/markdown' });
    file.text = vi.fn().mockResolvedValue(markdown);
    apiMocks.importUniverseMarkdown.mockResolvedValueOnce({
      id: 'u1',
      name: 'Imported World',
      categories: {},
      characters: [],
      places: [],
      objects: [],
      influences: { embrace: [], avoid: [] },
    });

    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
    await waitFor(() => expect(apiMocks.importUniverseMarkdown).toHaveBeenCalledWith(
      'u1', markdown, { silent: true },
    ));
    expect(toastMock.success).toHaveBeenCalledWith('Imported Markdown into Imported World');
  });

  it('reports an invalid file without saving the existing draft or calling import', async () => {
    const file = new File(['## Characters\n\n### Mira'], 'not-a-universe.md', { type: 'text/markdown' });
    file.text = vi.fn().mockResolvedValue('## Characters\n\n### Mira');

    render(
      <MemoryRouter initialEntries={['/universes/u1']}>
        <NavigationProbe />
        <Routes>
          <Route path="/universes/:universeId" element={<UniverseBuilderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(
      'Markdown must start with a top-level # universe title.',
    ));
    expect(apiMocks.importUniverseMarkdown).not.toHaveBeenCalled();
    expect(apiMocks.waitForUniverseWrites).not.toHaveBeenCalled();
  });
});


describe('Reality starter restore', () => {
  const mount = (id = 'universe-reality') => render(
    <MemoryRouter initialEntries={[`/universes/${id}`]}>
      <NavigationProbe />
      <Routes><Route path="/universes/:universeId" element={<UniverseBuilderPage />} /></Routes>
    </MemoryRouter>,
  );
  const confirm = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Restore latest starter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore starter' }));
  };

  it('offers restore only for shipped Reality and requires confirmation', () => {
    const view = mount('custom');
    expect(screen.queryByRole('button', { name: 'Restore latest starter' })).not.toBeInTheDocument();
    view.unmount();
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Restore latest starter' }));
    expect(screen.getByText(/Characters, places, objects and images are kept/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(apiMocks.restoreUniverseStarter).not.toHaveBeenCalled();
  });

  it.each(['expand', 'refine'])('blocks restore while %s is in flight, including an already-open confirmation', operation => {
    const expansion = hookMocks.useUniverseExpand();
    const view = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Restore latest starter' }));
    hookMocks.useUniverseExpand.mockReturnValue({
      ...expansion,
      expanding: operation === 'expand',
      refine: { running: operation === 'refine' },
    });
    view.rerender(
      <MemoryRouter initialEntries={['/universes/universe-reality']}>
        <NavigationProbe />
        <Routes><Route path="/universes/:universeId" element={<UniverseBuilderPage />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restore starter' }));
    expect(apiMocks.restoreUniverseStarter).not.toHaveBeenCalled();
    expect(apiMocks.waitForUniverseWrites).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Restore latest starter' })).toBeDisabled();
  });

  it('saves dirty edits before restoring and adopts the returned record', async () => {
    const state = hookMocks.useUniverseDraft({ selectedId: 'universe-reality' });
    hookMocks.useUniverseDraft.mockReturnValue(state);
    const result = { ...state.draft, premise: 'Latest shipped text' };
    apiMocks.getUniverse.mockResolvedValue({ updatedAt: '2026-01-01T00:00:00.000Z' });
    apiMocks.restoreUniverseStarter.mockResolvedValue(result);
    mount();
    confirm();
    await waitFor(() => expect(state.setDraft).toHaveBeenCalledWith(expect.objectContaining({ id: result.id, premise: result.premise })));
    expect(state.flushDraftIfDirty).toHaveBeenCalled();
    expect(apiMocks.restoreUniverseStarter).toHaveBeenCalledWith('universe-reality', '2026-01-01T00:00:00.000Z', { silent: true });
    expect(state.markDraftSaved).toHaveBeenCalledWith(state.setDraft.mock.calls[0][0]);
  });

  it('stops when dirty edits cannot save', async () => {
    const state = hookMocks.useUniverseDraft({ selectedId: 'universe-reality' });
    state.flushDraftIfDirty.mockResolvedValue(false);
    hookMocks.useUniverseDraft.mockReturnValue(state);
    mount();
    confirm();
    await waitFor(() => expect(state.flushDraftIfDirty).toHaveBeenCalled());
    expect(apiMocks.restoreUniverseStarter).not.toHaveBeenCalled();
  });

  it('keeps the draft and surfaces a concurrent-edit refusal', async () => {
    const state = hookMocks.useUniverseDraft({ selectedId: 'universe-reality' });
    hookMocks.useUniverseDraft.mockReturnValue(state);
    apiMocks.getUniverse.mockResolvedValue({ updatedAt: '2026-01-01T00:00:00.000Z' });
    apiMocks.restoreUniverseStarter.mockRejectedValue(new Error('Universe changed. Reload it.'));
    mount();
    confirm();
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Universe changed. Reload it.'));
    expect(state.setDraft).not.toHaveBeenCalled();
  });

  it('does not replace a different universe after navigation', async () => {
    let resolveRestore;
    apiMocks.getUniverse.mockResolvedValue({ updatedAt: '2026-01-01T00:00:00.000Z' });
    apiMocks.restoreUniverseStarter.mockImplementation(() => new Promise(resolve => { resolveRestore = resolve; }));
    mount();
    confirm();
    await waitFor(() => expect(resolveRestore).toBeTypeOf('function'));
    act(() => navigateRef.current('/universes/custom'));
    const state = hookMocks.useUniverseDraft.mock.results.at(-1).value;
    await act(async () => resolveRestore(makeDraft('universe-reality')));
    expect(state.setDraft).not.toHaveBeenCalled();
  });
});
