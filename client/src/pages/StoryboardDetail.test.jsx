import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation, useParams } from '../lib/router/index.js';
import StoryboardDetail from './StoryboardDetail';
import StoryboardEditor from '../components/storyboards/StoryboardEditor';
import toast from '../components/ui/Toast';
import { updateStoryboardBeat } from '../services/apiStoryboards.js';

vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));

const api = vi.hoisted(() => ({
  getStoryboard: vi.fn(),
  listMoodBoardNames: vi.fn(),
  updateStoryboard: vi.fn(),
  addStoryboardBeat: vi.fn(),
  addStoryboardPanel: vi.fn(),
  updateStoryboardPanel: vi.fn(),
  addStoryboardPanelTake: vi.fn(),
  createBlankSketch: vi.fn(),
  getMediaSketch: vi.fn(),
  saveMediaSketch: vi.fn(),
  runStoryboardPanelNode: vi.fn(),
  correctStoryboardPanel: vi.fn(),
  drawStoryboardPanel: vi.fn(),
  updateStoryboardRecipe: vi.fn(),
  getStoryboardMakeEmpty: vi.fn(),
  getStoryboardPanelMake: vi.fn(),
  previewStoryboardPanelNode: vi.fn(),
  startStoryboardMakeEmpty: vi.fn(),
  cancelMakeEmptyPanels: vi.fn(),
  listStoryboardRecipes: vi.fn(),
  saveStoryboardRecipe: vi.fn(),
  deleteStoryboardRecipe: vi.fn(),
  extractStoryboardBeats: vi.fn(),
  addStoryboardBeats: vi.fn(),
  uploadFile: vi.fn(),
  sendStoryboardPanelToFableLoom: vi.fn(),
  getUploadUrl: (filename) => `/api/uploads/${filename}`,
}));
vi.mock('../services/apiStoryboards.js', () => {
  const rest = ['deleteStoryboardBeat', 'deleteStoryboardPanel', 'moveStoryboardBeat', 'moveStoryboardPanel',
    'removeStoryboardPanelTake', 'selectStoryboardPanelTake', 'updateStoryboardBeat',
    'updateStoryboardPanelNode'];
  return {
    getStoryboard: api.getStoryboard,
    updateStoryboard: api.updateStoryboard,
    addStoryboardBeat: api.addStoryboardBeat,
    addStoryboardPanel: api.addStoryboardPanel,
    updateStoryboardPanel: api.updateStoryboardPanel,
    addStoryboardPanelTake: api.addStoryboardPanelTake,
    runStoryboardPanelNode: api.runStoryboardPanelNode,
    correctStoryboardPanel: api.correctStoryboardPanel,
    drawStoryboardPanel: api.drawStoryboardPanel,
    updateStoryboardRecipe: api.updateStoryboardRecipe,
    getStoryboardMakeEmpty: api.getStoryboardMakeEmpty,
    getStoryboardPanelMake: api.getStoryboardPanelMake,
    previewStoryboardPanelNode: api.previewStoryboardPanelNode,
    startStoryboardMakeEmpty: api.startStoryboardMakeEmpty,
    cancelMakeEmptyPanels: api.cancelMakeEmptyPanels,
    listStoryboardRecipes: api.listStoryboardRecipes,
    saveStoryboardRecipe: api.saveStoryboardRecipe,
    deleteStoryboardRecipe: api.deleteStoryboardRecipe,
    extractStoryboardBeats: api.extractStoryboardBeats,
    addStoryboardBeats: api.addStoryboardBeats,
    sendStoryboardPanelToFableLoom: api.sendStoryboardPanelToFableLoom,
    ...Object.fromEntries(rest.map((name) => [name, vi.fn(() => Promise.resolve([]))])),
  };
});
vi.mock('../services/apiMoodBoard.js', () => ({
  listMoodBoardNames: api.listMoodBoardNames,
  getMoodBoard: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../services/apiImageVideo.js', () => ({
  createBlankSketch: api.createBlankSketch,
  getMediaSketch: api.getMediaSketch,
  saveMediaSketch: api.saveMediaSketch,
}));
vi.mock('../services/apiMedia.js', () => ({
  uploadFile: api.uploadFile,
  getUploadUrl: api.getUploadUrl,
}));
vi.mock('../services/apiCatalog.js', () => ({
  listCatalogIngredientsByIds: vi.fn(() => Promise.resolve([])),
}));
const socketMock = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('../services/socket', () => ({ default: socketMock }));
vi.mock('../components/imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('../components/IngredientPicker', () => ({ default: () => null }));
vi.mock('../components/musicVideo/MusicVideoLlmPicker', () => ({ default: () => null }));
vi.mock('../components/imageGen/RecordRenderPinRow', () => ({ default: () => null }));
vi.mock('../components/threads/RecordThreadsStrip', () => ({ default: () => null }));
const clipboard = vi.hoisted(() => ({ copyToClipboard: vi.fn() }));
vi.mock('../lib/clipboard', () => clipboard);
vi.mock('../components/ui/Toast');

const panel = (id, extra = {}) => ({
  id, action: '', dialogue: '', framing: null, camera: '', seconds: null,
  castIds: [], environmentIds: [], objectIds: [], notes: '', takes: [], selectedTakeId: null, ...extra,
});
const board = (extra = {}) => ({
  id: 'sb-1', name: 'Here to Dance', logline: '', aspectRatio: '16:9', artStyle: 'pencil',
  universeId: null, moodBoardId: null, createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:01.000Z',
  beats: [{ id: 'beat-1', title: 'Opening', what: '', why: '', emotion: '', musicalRole: 'intro', sectionHint: '', panels: [panel('panel-1')] }],
  ...extra,
});

const boardWithPanels = (...panels) => board({ beats: [{ ...board().beats[0], panels }] });

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

const renderAt = (path, savedPanelLink) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/storyboards/:id" element={<StoryboardDetail />} />
      <Route path="/storyboards/:id/panel/:panelId" element={<StoryboardDetail />} />
      <Route path="*" element={null} />
    </Routes>
    <LocationProbe />
    {savedPanelLink && <Link to={savedPanelLink}>Open saved panel link</Link>}
  </MemoryRouter>,
);

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset?.();
  api.listMoodBoardNames.mockResolvedValue([]);
  api.getStoryboardMakeEmpty.mockResolvedValue({ batch: null, panelCount: 0, steps: [] });
  api.getStoryboardPanelMake.mockResolvedValue({ linkedRefs: [] });
  api.previewStoryboardPanelNode.mockResolvedValue({ sentPrompt: 'The next prompt', promptAdditions: [], sentRefs: [], skippedRefs: [] });
});

describe('StoryboardDetail', () => {
  it('resets drawer and make-empty confirmation state when navigating between boards', async () => {
    api.getStoryboard.mockImplementation((id) => Promise.resolve(board({
      id, name: id, plot: `${id} plot`,
      beats: [{ ...board().beats[0], panels: [panel(`${id}-panel`)] }],
    })));
    api.getStoryboardMakeEmpty.mockImplementation(() => Promise.resolve({ batch: null, panelCount: 1, steps: [{ type: 'image', title: 'Image', model: 'Example', frames: 1 }] }));
    render(
      <MemoryRouter initialEntries={['/storyboards/sb-1?plot=open']}>
        <Routes>
          <Route path="/storyboards/:id" element={<StoryboardDetail />} />
          <Route path="/storyboards/:id/panel/:panelId" element={<StoryboardDetail />} />
        </Routes>
        <Link to="/storyboards/sb-2">Open second board</Link>
        <LocationProbe />
      </MemoryRouter>,
    );

    const plot = await screen.findByLabelText('Plot summary');
    fireEvent.change(plot, { target: { value: 'Unsaved first board plot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close beats from plot' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Make empty panels' }));
    expect(await screen.findByLabelText('Make empty panels')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Open second board' }));
    expect(await screen.findByRole('button', { name: 'Beats from plot' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Make empty panels')).toBeNull();
    expect(screen.getByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Beats from plot' }));
    expect(await screen.findByLabelText('Plot summary')).toHaveValue('sb-2 plot');
  });

  // Uniquely catches the embedded editor losing its board-first view, the side panel's previous / next panel,
  // or the music video's panel growing back timing, dialogue or camera fields its shots own.
  it('opens a music video\'s board as the panel grid and steps between panels in the side panel', async () => {
    api.getStoryboard.mockResolvedValue(board({ beats: [
      { id: 'beat-1', title: 'Intro', what: '', why: '', emotion: '', musicalRole: 'intro', sectionHint: '', panels: [panel('panel-1')] },
      { id: 'beat-2', title: 'Chorus', what: '', why: '', emotion: '', musicalRole: 'chorus', sectionHint: '', panels: [panel('panel-2')] },
    ] }));
    function Embedded() {
      const { panelId } = useParams();
      return <StoryboardEditor embedded boardId="sb-1" panelId={panelId} boardPath="/music-video/mv-1/board" />;
    }
    render(
      <MemoryRouter initialEntries={['/music-video/mv-1/board/panel/panel-1']}>
        <Routes>
          <Route path="/music-video/:projectId/board" element={<Embedded />} />
          <Route path="/music-video/:projectId/board/panel/:panelId" element={<Embedded />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>,
    );
    const panelDialog = await screen.findByRole('dialog', { name: 'Panel 1' });
    expect(screen.getByText('Board', { selector: '[role=tab] *' }).closest('[role=tab]')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByLabelText('Logline')).toBeNull();
    expect(within(panelDialog).queryByLabelText('Camera move')).toBeNull();
    expect(within(panelDialog).queryByLabelText('Seconds (estimate)')).toBeNull();
    expect(within(panelDialog).queryByLabelText('Dialogue or lyric')).toBeNull();
    expect(within(panelDialog).getByRole('button', { name: 'Previous panel' })).toBeDisabled();
    fireEvent.click(within(panelDialog).getByRole('button', { name: 'Next panel' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/music-video/mv-1/board/panel/panel-2'));
    expect(await screen.findByRole('dialog', { name: 'Panel 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next panel' })).toBeDisabled();
  });

  it('edits a music video\'s board in place: panels open under the step and keep its query', async () => {
    api.getStoryboard.mockResolvedValue(board());
    function Embedded() {
      const { panelId } = useParams();
      return <StoryboardEditor embedded boardId="sb-1" panelId={panelId} boardPath="/music-video/mv-1/board" />;
    }
    render(
      <MemoryRouter initialEntries={['/music-video/mv-1/board?mvPanel=render&view=board']}>
        <Routes>
          <Route path="/music-video/:projectId/board" element={<Embedded />} />
          <Route path="/music-video/:projectId/board/panel/:panelId" element={<Embedded />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>,
    );
    const source = await screen.findByRole('link', { name: 'Open in Storyboards' });
    fireEvent.click(await screen.findByRole('button', { name: /^Open panel 1/ }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/music-video/mv-1/board/panel/panel-1?mvPanel=render&view=board'));
    expect(source).toHaveAttribute('href', '/storyboards/sb-1');
    expect(source.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('button', { name: /Song brief/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Make video/ })).toBeNull();
  });

  // Uniquely catches drawing on a frame leaving the panel (or starting a blank sketch), or the marks not
  // being saved as the frame's markup before the correction runs.
  it('draws on the selected frame in place, then saves the marks and redraws with the note', async () => {
    const framed = board({ beats: [{ ...board().beats[0], panels: [panel('panel-1', {
      takes: [{ id: 'take-1', source: 'generated', image: 'frame-a.png' }], selectedTakeId: 'take-1',
    })] }] });
    api.getStoryboard.mockResolvedValue(framed);
    api.getMediaSketch.mockResolvedValue({ sketch: null });
    api.saveMediaSketch.mockResolvedValue({ sketch: {} });
    api.correctStoryboardPanel.mockResolvedValue({ ...framed, updatedAt: '2026-10-22T00:00:02.000Z' });
    renderAt('/storyboards/sb-1/panel/panel-1');

    expect(screen.queryByRole('button', { name: 'Sketch' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Draw on frame' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/storyboards/sb-1/panel/panel-1?correct=open'));
    expect(api.createBlankSketch).not.toHaveBeenCalled();
    expect(api.getMediaSketch).toHaveBeenCalledWith('image:frame-a.png', { silent: true });
    fireEvent.load(screen.getByAltText('Media being annotated'));
    expect(screen.getByRole('toolbar', { name: 'Drawing tools' })).toBeInTheDocument();
    const redraw = screen.getByRole('button', { name: 'Redraw' });
    expect(redraw).toBeDisabled();
    fireEvent.change(screen.getByLabelText('What to change'), { target: { value: 'Move her to the left third' } });
    fireEvent.click(redraw);
    await waitFor(() => expect(api.correctStoryboardPanel).toHaveBeenCalledWith('sb-1', 'panel-1', { takeId: 'take-1', note: 'Move her to the left third' }));
    expect(api.saveMediaSketch).toHaveBeenCalledWith('image:frame-a.png', expect.objectContaining({ strokes: [] }));
    expect(api.saveMediaSketch.mock.invocationCallOrder[0]).toBeLessThan(api.correctStoryboardPanel.mock.invocationCallOrder[0]);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/storyboards/sb-1/panel/panel-1'));
  });

  it('changes the board\'s art style', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.updateStoryboard.mockResolvedValue(board({ artStyle: 'production-sketch', updatedAt: '2026-10-22T00:00:02.000Z' }));
    renderAt('/storyboards/sb-1');
    fireEvent.change(await screen.findByLabelText('Art style'), { target: { value: 'production-sketch' } });
    await waitFor(() => expect(api.updateStoryboard).toHaveBeenCalledWith('sb-1', { artStyle: 'production-sketch' }));
    expect(screen.getByLabelText('Art style').value).toBe('production-sketch');
  });

  it('keeps the newest board when an earlier save answers last', async () => {
    api.getStoryboard.mockResolvedValue(board());
    let resolveOlder;
    api.updateStoryboard
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve; }))
      .mockImplementationOnce(() => Promise.resolve(board({ name: 'Second', updatedAt: '2026-10-22T00:00:03.000Z' })));
    renderAt('/storyboards/sb-1');

    const name = await screen.findByLabelText('Storyboard name');
    fireEvent.change(name, { target: { value: 'First' } });
    fireEvent.blur(name);
    fireEvent.change(name, { target: { value: 'Second' } });
    fireEvent.blur(name);
    await waitFor(() => expect(name.value).toBe('Second'));

    await act(async () => { resolveOlder(board({ name: 'First', updatedAt: '2026-10-22T00:00:02.000Z' })); });
    expect(name.value).toBe('Second');
  });

  // Uniquely catches the side panel losing insert before/after (at the right index) or its labeled delete.
  it('inserts a panel beside the open one and opens it, and deletes from the side panel', async () => {
    api.getStoryboard.mockResolvedValue(board({ beats: [{ ...board().beats[0], panels: [panel('panel-1'), panel('panel-2')] }] }));
    api.addStoryboardPanel.mockResolvedValue({
      board: board({ updatedAt: '2026-10-22T00:00:02.000Z', beats: [{ ...board().beats[0], panels: [panel('panel-1'), panel('panel-new'), panel('panel-2')] }] }),
      panelId: 'panel-new',
    });
    renderAt('/storyboards/sb-1/panel/panel-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Insert after' }));
    await waitFor(() => expect(api.addStoryboardPanel).toHaveBeenCalledWith('sb-1', 'beat-1', { index: 1 }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/storyboards/sb-1/panel/panel-new'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete panel' }));
    expect(screen.getByText('Delete panel 2 from beat 1?')).toBeInTheDocument();
  });

  it('opens a new panel at its deep link and saves its action on blur', async () => {
    api.getStoryboard.mockResolvedValue(board());
    const withPanel = board({
      updatedAt: '2026-10-22T00:00:02.000Z',
      beats: [{ ...board().beats[0], panels: [panel('panel-1'), panel('panel-2')] }],
    });
    api.addStoryboardPanel.mockResolvedValue({ board: withPanel, panelId: 'panel-2' });
    api.updateStoryboardPanel.mockImplementation((_id, _panelId, patch) => Promise.resolve(board({
      updatedAt: '2026-10-22T00:00:03.000Z',
      beats: [{ ...board().beats[0], panels: [panel('panel-1'), panel('panel-2', patch)] }],
    })));
    renderAt('/storyboards/sb-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Panel' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/storyboards/sb-1/panel/panel-2'));
    expect(api.addStoryboardPanel).toHaveBeenCalledWith('sb-1', 'beat-1', {});

    const action = await screen.findByLabelText('Action');
    fireEvent.change(action, { target: { value: 'She laces her skates' } });
    fireEvent.blur(action);
    await waitFor(() => expect(api.updateStoryboardPanel).toHaveBeenCalledWith('sb-1', 'panel-2', { action: 'She laces her skates' }));
    expect(await screen.findByLabelText('Open panel 2: She laces her skates')).toBeInTheDocument();
  });

  it.each([
    ['Action', 'Doors open', '', { action: 'Doors open' }],
    ['Dialogue or lyric', 'Hello', '', { dialogue: 'Hello' }],
    ['Seconds (estimate)', '4', null, { seconds: 4 }],
    ['Notes', 'Check framing', '', { notes: 'Check framing' }],
  ])('saves an uncommitted %s draft to its own panel when stepping, not the next one', async (label, draft, saved, patch) => {
    api.getStoryboard.mockResolvedValue(boardWithPanels(panel('panel-1'), panel('panel-2')));
    api.updateStoryboardPanel.mockResolvedValue(boardWithPanels(panel('panel-1'), panel('panel-2')));
    const tab = label === 'Notes' ? '?panelTab=notes' : '';
    // The Next button opens Shot. Use a saved Notes link to stay on that tab across panels.
    renderAt(`/storyboards/sb-1/panel/panel-1${tab}`, tab && `/storyboards/sb-1/panel/panel-2${tab}`);

    const first = within(await screen.findByRole('dialog', { name: 'Panel 1' }));
    fireEvent.change(within(first.getByRole('tabpanel')).getByLabelText(label), { target: { value: draft } });
    fireEvent.click(tab ? screen.getByText('Open saved panel link') : first.getByRole('button', { name: 'Next panel' }));

    const second = within(await screen.findByRole('dialog', { name: 'Panel 2' }));
    const field = within(second.getByRole('tabpanel')).getByLabelText(label);
    expect(field).toHaveValue(saved);
    fireEvent.blur(field);
    expect(api.updateStoryboardPanel).toHaveBeenCalledTimes(1);
    expect(api.updateStoryboardPanel).toHaveBeenCalledWith('sb-1', 'panel-1', patch);
  });

  it('closes the panel and take delete confirmations when stepping to another panel', async () => {
    api.getStoryboard.mockResolvedValue(boardWithPanels(...[1, 2].map((n) => panel(`panel-${n}`, {
      takes: [{ id: `take-${n}`, source: 'generated', image: `frame-${n}.png` }], selectedTakeId: `take-${n}`,
    }))));
    renderAt('/storyboards/sb-1/panel/panel-1');

    const first = within(await screen.findByRole('dialog', { name: 'Panel 1' }));
    fireEvent.click(first.getByRole('button', { name: 'Take' }));
    expect(first.getByText(/Remove this take from the panel/)).toBeInTheDocument();
    fireEvent.click(first.getByRole('button', { name: 'Delete panel' }));
    expect(first.getByText('Delete panel 1 from beat 1?')).toBeInTheDocument();
    fireEvent.click(first.getByRole('button', { name: 'Next panel' }));

    const second = within(await screen.findByRole('dialog', { name: 'Panel 2' }));
    expect(second.queryByText(/Remove this take from the panel/)).toBeNull();
    expect(second.queryByText(/Delete panel 2 from beat/)).toBeNull();
  });

  it('keeps an in-flight recipe run on its original panel', async () => {
    const current = boardWithPanels(panel('panel-1'), panel('panel-2'));
    api.getStoryboard.mockResolvedValue(current);
    let finishRun;
    api.runStoryboardPanelNode.mockImplementationOnce(() => new Promise((resolve) => { finishRun = resolve; }));
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make', '/storyboards/sb-1/panel/panel-2?panelTab=make');

    const first = within(await screen.findByRole('dialog', { name: 'Panel 1' }));
    fireEvent.click(first.getByRole('button', { name: /^Make .*: Image$/ }));
    expect(first.getByText('Running…')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Open saved panel link'));

    const second = within(await screen.findByRole('dialog', { name: 'Panel 2' }));
    expect(second.getByRole('button', { name: /^Make .*: Image$/ })).toBeEnabled();
    expect(second.queryByText('Running…')).toBeNull();
    expect(api.runStoryboardPanelNode).toHaveBeenCalledWith('sb-1', 'panel-1', 'node-image');
    await act(async () => { finishRun(current); });
  });

  it('clears stale Make references after a failed refresh and the error after the last link is removed', async () => {
    const withLinks = (castIds, updatedAt) => ({
      ...boardWithPanels(panel('panel-1', { castIds })), updatedAt,
    });
    api.getStoryboard.mockResolvedValueOnce(withLinks(['cast-1'], '2026-10-22T00:00:01.000Z'))
      .mockResolvedValueOnce(withLinks(['cast-2'], '2026-10-22T00:00:02.000Z'))
      .mockResolvedValueOnce(withLinks([], '2026-10-22T00:00:03.000Z'));
    api.getStoryboardPanelMake.mockResolvedValueOnce({ linkedRefs: [{ image: 'cast.png', label: 'First cast' }] })
      .mockRejectedValueOnce(new Error('offline'));
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make');

    expect(await screen.findByRole('img', { name: 'First cast' })).toBeInTheDocument();
    const refresh = socketMock.on.mock.calls.findLast(([event]) => event === 'storyboard:make')[1];
    await act(async () => { refresh({ storyboardId: 'sb-1' }); });
    expect(await screen.findByText(/Couldn't load the cast and set images/)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'First cast' })).toBeNull();

    await act(async () => { refresh({ storyboardId: 'sb-1' }); });
    expect(screen.queryByText(/Couldn't load the cast and set images/)).toBeNull();
    expect(api.getStoryboardPanelMake).toHaveBeenCalledTimes(2);
  });

  it('finishes a pending sketch on its original panel without taking over the next panel', async () => {
    const current = boardWithPanels(panel('panel-1'), panel('panel-2'));
    api.getStoryboard.mockResolvedValue(current);
    let finishMint;
    api.createBlankSketch.mockImplementationOnce(() => new Promise((resolve) => { finishMint = resolve; }));
    api.addStoryboardPanelTake.mockResolvedValue({ board: current, takeId: 'take-1' });
    renderAt('/storyboards/sb-1/panel/panel-1');

    const first = within(await screen.findByRole('dialog', { name: 'Panel 1' }));
    fireEvent.click(first.getByRole('button', { name: 'Sketch' }));
    expect(first.getByRole('button', { name: 'Sketch' })).toBeDisabled();
    fireEvent.click(first.getByRole('button', { name: 'Next panel' }));

    const second = within(await screen.findByRole('dialog', { name: 'Panel 2' }));
    expect(second.getByRole('button', { name: 'Sketch' })).toBeEnabled();
    await act(async () => { finishMint({ key: 'sketch:abc-123' }); });

    expect(api.addStoryboardPanelTake).toHaveBeenCalledWith('sb-1', 'panel-1', { source: 'sketch', sketchKey: 'sketch:abc-123' });
    expect(screen.getByTestId('location').textContent).toBe('/storyboards/sb-1/panel/panel-2');
  });

  it('starts a sketch as a panel take and returns to the panel after drawing', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.createBlankSketch.mockResolvedValue({ key: 'sketch:abc-123' });
    api.addStoryboardPanelTake.mockResolvedValue({ board: board({ updatedAt: '2026-10-22T00:00:02.000Z' }), takeId: 'take-1' });
    renderAt('/storyboards/sb-1/panel/panel-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Sketch' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent)
      .toBe(`/media/annotate/sketch%3Aabc-123?returnTo=${encodeURIComponent('/storyboards/sb-1/panel/panel-1')}`));
    expect(api.addStoryboardPanelTake).toHaveBeenCalledWith('sb-1', 'panel-1', { source: 'sketch', sketchKey: 'sketch:abc-123' });
  });

  it('sends a panel made from a FableLoom scene back as its scene art', async () => {
    const linked = board({
      source: { kind: 'fableloom', loomId: 'loom-1', episodeId: 'ep-1' },
      beats: [{ id: 'beat-1', title: 'Arrival', what: '', why: '', emotion: '', musicalRole: null, sectionHint: '', panels: [
        panel('panel-1', { sourceSceneId: 'node-1', takes: [{ id: 'take-1', source: 'generated', image: 'harbor.png', sketchKey: null }], selectedTakeId: 'take-1' }),
      ] }],
    });
    api.getStoryboard.mockResolvedValue(linked);
    api.sendStoryboardPanelToFableLoom.mockResolvedValue({ board: linked, node: { id: 'node-1', image: 'harbor.png' } });
    renderAt('/storyboards/sb-1/panel/panel-1');

    expect(await screen.findByRole('link', { name: 'FableLoom episode' })).toHaveAttribute('href', '/fableloom/loom-1/ep-1/board');
    fireEvent.click(screen.getByRole('button', { name: 'Use as scene art' }));
    await waitFor(() => expect(api.sendStoryboardPanelToFableLoom).toHaveBeenCalledWith('sb-1', 'panel-1'));
  });

  it('says so when the linked panel is gone', async () => {
    api.getStoryboard.mockResolvedValue(board());
    renderAt('/storyboards/sb-1/panel/panel-missing');
    expect(await screen.findByText('This panel is no longer on the storyboard.')).toBeTruthy();
  });

  it('runs a recipe node from the Prompts tab and duplicates a node from its right-click menu', async () => {
    // A board that wired the optional prompt enhancer between the shot and the image.
    const wired = {
      nodes: [
        { id: 'node-text', type: 'text', title: 'Shot description', settings: { source: 'panel' }, x: 0, y: 0 },
        { id: 'node-writer', type: 'llm', title: 'Prompt writer', settings: {}, x: 260, y: 0 },
        { id: 'node-image', type: 'image', title: 'Image', settings: { count: 1 }, x: 520, y: 0 },
      ],
      edges: [{ from: 'node-text', to: 'node-writer', toPort: 'prompt' }, { from: 'node-writer', to: 'node-image', toPort: 'prompt' }],
    };
    api.getStoryboard.mockResolvedValue(board({ recipe: wired, beats: [{ ...board().beats[0], panels: [panel('panel-1', { action: 'Doors swing open' })] }] }));
    api.runStoryboardPanelNode.mockResolvedValue(board({
      recipe: wired,
      updatedAt: '2026-10-22T00:00:02.000Z',
      beats: [{ ...board().beats[0], panels: [panel('panel-1', {
        action: 'Doors swing open',
        make: { nodes: { 'node-writer': { text: 'A pencil frame of doors', status: 'done', error: '', sentPrompt: '', promptAdditions: [], providerId: 'example', model: '', runId: 'r1', jobIds: [], failedJobIds: [], takeIds: [], excludedRefs: [], extraRefs: [], sentRefs: [], runAt: null } } },
      })] }],
    }));
    api.updateStoryboardRecipe.mockImplementation(async (_id, recipe) => board({ recipe, updatedAt: '2026-10-22T00:00:03.000Z' }));
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make');

    const textNode = await screen.findByRole('region', { name: 'Shot description node' });
    expect(textNode.textContent).toContain('Doors swing open');

    fireEvent.click(screen.getByRole('button', { name: 'Run: Prompt writer' }));
    await waitFor(() => expect(api.runStoryboardPanelNode).toHaveBeenCalledWith('sb-1', 'panel-1', 'node-writer'));
    await waitFor(() => expect(screen.getByLabelText('Written prompt (yours to edit)').value).toBe('A pencil frame of doors'));

    fireEvent.contextMenu(screen.getByRole('region', { name: 'Image node' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Duplicate/ }));
    await waitFor(() => expect(api.updateStoryboardRecipe).toHaveBeenCalled());
    const [, recipe] = api.updateStoryboardRecipe.mock.calls[0];
    const copy = recipe.nodes.find((n) => n.title === 'Image copy');
    expect(copy).toMatchObject({ type: 'image', settings: { count: 1 } });
    // The copy keeps the original's inputs.
    expect(recipe.edges.filter((e) => e.to === copy.id).map((e) => e.toPort)).toEqual(['prompt']);
  });

  it('opens the recipe canvas at its deep link and selects a node into the URL', async () => {
    api.getStoryboard.mockResolvedValue(board());
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make&makeView=canvas&node=node-image');
    expect(await screen.findByRole('region', { name: 'Image node' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Storyboard style node' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Storyboard style (system)' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('node=node-system'));
    expect(await screen.findByRole('region', { name: 'Storyboard style node' })).toBeInTheDocument();
  });

  it('refuses a canvas wire that would close a cycle, keeping the input wired', async () => {
    const recipe = {
      nodes: [
        { id: 'node-a', type: 'text', title: 'Words', settings: { source: 'custom' }, text: 'Rain', x: 0, y: 0 },
        { id: 'node-b', type: 'llm', title: 'First', settings: {}, x: 260, y: 0 },
        { id: 'node-c', type: 'llm', title: 'Second', settings: {}, x: 520, y: 0 },
      ],
      edges: [{ from: 'node-a', to: 'node-b', toPort: 'prompt' }, { from: 'node-b', to: 'node-c', toPort: 'prompt' }],
    };
    api.getStoryboard.mockResolvedValue(board({ recipe }));
    api.updateStoryboardRecipe.mockImplementation(async (_id, next) => board({ recipe: next, updatedAt: '2026-10-22T00:00:03.000Z' }));
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make&makeView=canvas');
    await screen.findByRole('button', { name: 'Second (llm)' });

    const dropWire = (fromId, toId, port) => {
      const out = document.querySelector(`[data-node-id="${fromId}"] [data-port-out]`);
      const input = document.querySelector(`[data-node-id="${toId}"] [data-port-in="${port}"] circle`);
      fireEvent.pointerDown(out, { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 40, clientY: 40 });
      const original = document.elementFromPoint;
      document.elementFromPoint = () => input;
      try {
        fireEvent.pointerUp(window, { clientX: 50, clientY: 50 });
      } finally {
        document.elementFromPoint = original;
      }
    };

    dropWire('node-c', 'node-b', 'prompt');
    expect(api.updateStoryboardRecipe).not.toHaveBeenCalled();

    dropWire('node-a', 'node-c', 'prompt');
    await waitFor(() => expect(api.updateStoryboardRecipe).toHaveBeenCalledTimes(1));
    expect(api.updateStoryboardRecipe.mock.calls[0][1].edges).toEqual([
      { from: 'node-a', to: 'node-b', toPort: 'prompt' },
      { from: 'node-a', to: 'node-c', toPort: 'prompt' },
    ]);
  });

  it('names the models and panel count before making empty panels, then shows progress', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.getStoryboardMakeEmpty.mockResolvedValue({
      batch: null,
      panelCount: 2,
      steps: [
        { nodeId: 'node-writer', title: 'Prompt writer', type: 'llm', model: 'Example · example-model', frames: 0 },
        { nodeId: 'node-image', title: 'Image', type: 'image', model: 'Default image model', frames: 4 },
      ],
    });
    api.startStoryboardMakeEmpty.mockResolvedValue({ batch: { storyboardId: 'sb-1', status: 'running', total: 2, done: 0, failed: 0 } });
    renderAt('/storyboards/sb-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Make empty panels' }));
    const confirm = await screen.findByLabelText('Make empty panels');
    expect(confirm.textContent).toContain('Make 2 empty panels? Prompt writer runs on Example · example-model; Image makes 4 frames each with Default image model.');
    expect(api.startStoryboardMakeEmpty).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Make' }));
    await waitFor(() => expect(api.startStoryboardMakeEmpty).toHaveBeenCalledWith('sb-1', {}));
    expect(await screen.findByText('0 of 2')).toBeInTheDocument();

    const onBatch = socketMock.on.mock.calls.findLast(([event]) => event === 'storyboard:make-batch')[1];
    act(() => onBatch({ storyboardId: 'sb-1', status: 'running', total: 2, done: 1, failed: 0 }));
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    act(() => onBatch({ storyboardId: 'sb-1', status: 'done', total: 2, done: 2, failed: 0 }));
    expect(await screen.findByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
  });

  it('cancels the displayed batch from its progress controls and handles terminal cancellation', async () => {
    const batch = { runId: 'batch-1', storyboardId: 'sb-1', status: 'running', total: 3, done: 1, failed: 0 };
    const answer = Promise.withResolvers();
    api.getStoryboard.mockResolvedValue(board());
    api.getStoryboardMakeEmpty.mockResolvedValue({ batch });
    api.cancelMakeEmptyPanels.mockReturnValue(answer.promise);
    renderAt('/storyboards/sb-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(api.cancelMakeEmptyPanels).toHaveBeenCalledWith('sb-1', 'batch-1');
    expect(screen.getByRole('button', { name: 'Canceling…' })).toBeDisabled();
    await act(async () => { answer.resolve({ ok: true, batch: { ...batch, status: 'canceling' } }); });
    expect(screen.getByText('Current work can finish.')).toBeInTheDocument();

    const onBatch = socketMock.on.mock.calls.findLast(([event]) => event === 'storyboard:make-batch')[1];
    act(() => onBatch({ ...batch, status: 'canceled' }));
    expect(await screen.findByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: 'Making empty panels' })).toBeNull();
    expect(toast.info).toHaveBeenCalledWith('Make empty panels canceled.');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps a replacement batch visible when an earlier cancel response arrives late', async () => {
    const batch = { runId: 'batch-1', storyboardId: 'sb-1', status: 'running', redraw: true, total: 3, done: 1, failed: 0 };
    const answer = Promise.withResolvers();
    api.getStoryboard.mockResolvedValue(board());
    api.getStoryboardMakeEmpty.mockResolvedValue({ batch });
    api.cancelMakeEmptyPanels.mockReturnValue(answer.promise);
    renderAt('/storyboards/sb-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    const onBatch = socketMock.on.mock.calls.findLast(([event]) => event === 'storyboard:make-batch')[1];
    act(() => {
      onBatch({ ...batch, status: 'canceled' });
      onBatch({ ...batch, runId: 'batch-2', done: 0 });
    });
    await act(async () => { answer.resolve({ ok: true, batch: { ...batch, status: 'canceling' } }); });
    expect(screen.getByText('0 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(toast.info).toHaveBeenCalledWith('Redraw canceled.');
  });

  // Uniquely catches the progress bar outliving its batch: a `done` missed while the
  // socket was down, or a server restart that dropped the batch, until a reload.
  it('re-reads the empty-panel batch on reconnect and drops a finished one', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.getStoryboardMakeEmpty.mockResolvedValue({ batch: { storyboardId: 'sb-1', status: 'running', total: 3, done: 1, failed: 0 }, panelCount: 0, steps: [] });
    renderAt('/storyboards/sb-1');
    expect(await screen.findByText('1 of 3')).toBeInTheDocument();

    api.getStoryboardMakeEmpty.mockResolvedValue({ batch: null, panelCount: 0, steps: [] });
    const onConnect = socketMock.on.mock.calls.filter(([event]) => event === 'connect').map(([, fn]) => fn);
    await act(async () => { for (const fn of onConnect) fn(); });
    expect(await screen.findByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
    expect(screen.queryByText('1 of 3')).toBeNull();
  });

  // Uniquely catches the opening read restoring a batch a newer socket event already finished.
  it('keeps a finished batch finished when the opening read answers after the done event', async () => {
    api.getStoryboard.mockResolvedValue(board());
    let answer;
    api.getStoryboardMakeEmpty.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderAt('/storyboards/sb-1');
    expect(await screen.findByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
    await waitFor(() => expect(socketMock.on).toHaveBeenCalledWith('storyboard:make-batch', expect.any(Function)));
    const onBatch = socketMock.on.mock.calls.findLast(([event]) => event === 'storyboard:make-batch')[1];
    act(() => onBatch({ storyboardId: 'sb-1', status: 'done', total: 2, done: 2, failed: 0 }));
    await act(async () => { answer({ batch: { storyboardId: 'sb-1', status: 'running', total: 2, done: 1, failed: 0 }, panelCount: 0, steps: [] }); });
    expect(screen.queryByText('1 of 2')).toBeNull();
    expect(screen.getByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
  });

  // Uniquely catches the opening read, answering after a reconnect read, restoring a batch the newer read cleared.
  it('lets the newest batch read win when an older one answers last', async () => {
    api.getStoryboard.mockResolvedValue(board());
    const answers = [];
    api.getStoryboardMakeEmpty.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    renderAt('/storyboards/sb-1');
    expect(await screen.findByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
    await waitFor(() => expect(socketMock.on).toHaveBeenCalledWith('storyboard:make-batch', expect.any(Function)));
    const onConnect = socketMock.on.mock.calls.filter(([event]) => event === 'connect').map(([, fn]) => fn);
    act(() => { for (const fn of onConnect) fn(); });
    const [opening, reconnect] = answers;
    await act(async () => { reconnect({ batch: null, panelCount: 0, steps: [] }); });
    await act(async () => { opening({ batch: { storyboardId: 'sb-1', status: 'running', total: 2, done: 1, failed: 0 }, panelCount: 0, steps: [] }); });
    expect(screen.queryByText('1 of 2')).toBeNull();
    expect(screen.getByRole('button', { name: 'Make empty panels' })).toBeInTheDocument();
  });

  // Uniquely catches a failed read being reported as a deleted board with no way to retry.
  it('offers a retry when the board read fails, and says a 404 board is gone', async () => {
    api.getStoryboard.mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { status: 503 }));
    api.getStoryboard.mockResolvedValue(board());
    const { unmount } = renderAt('/storyboards/sb-1');
    expect(await screen.findByText('Could not load this storyboard')).toBeInTheDocument();
    expect(screen.queryByText(/doesn't exist or was deleted/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Storyboard name')).toBeInTheDocument();
    unmount();

    api.getStoryboard.mockRejectedValueOnce(Object.assign(new Error('Storyboard not found'), { status: 404 }));
    renderAt('/storyboards/sb-1');
    expect(await screen.findByText(/doesn't exist or was deleted/)).toBeInTheDocument();
  });

  // Uniquely catches a failed mood board list read relabeling the linked mood board as missing.
  it('shows a retryable error, not "Missing mood board", when the mood board list fails', async () => {
    api.getStoryboard.mockResolvedValue(board({ moodBoardId: 'mb-1' }));
    api.listMoodBoardNames.mockRejectedValueOnce(new Error('HTTP 500'));
    api.listMoodBoardNames.mockResolvedValue([{ id: 'mb-1', name: 'Neon Rain' }]);
    renderAt('/storyboards/sb-1');
    const picker = await screen.findByLabelText('Mood board');
    expect(await screen.findByText(/Could not load mood boards/)).toBeInTheDocument();
    expect(within(picker).queryByRole('option', { name: 'Missing mood board' })).toBeNull();
    expect(picker).toHaveValue('mb-1');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await within(picker).findByRole('option', { name: 'Neon Rain' })).toBeInTheDocument();
    expect(screen.queryByText(/Could not load mood boards/)).toBeNull();
  });

  // Uniquely catches a panel losing its one-tap Draw, or the button not showing the panel is drawing.
  it('draws one panel from its side panel and shows it drawing until the frame lands', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.drawStoryboardPanel.mockResolvedValue(board({ updatedAt: '2026-10-22T00:00:02.000Z', beats: [{ ...board().beats[0],
      panels: [panel('panel-1', { make: { nodes: { 'node-image': { status: 'queued' } } } })] }] }));
    renderAt('/storyboards/sb-1/panel/panel-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Draw panel' }));
    await waitFor(() => expect(api.drawStoryboardPanel).toHaveBeenCalledWith('sb-1', 'panel-1'));
    expect(await screen.findByRole('button', { name: /Drawing/ })).toBeDisabled();
  });

  // Uniquely catches Redraw all losing its own count, its one-frame redraw, or the "Select the new drawings" choice.
  it('redraws every panel with one frame each, selecting the new drawings unless unticked', async () => {
    api.getStoryboard.mockResolvedValue(board());
    api.getStoryboardMakeEmpty.mockResolvedValue({
      batch: null,
      panelCount: 0,
      allCount: 3,
      steps: [
        { nodeId: 'node-writer', title: 'Prompt writer', type: 'llm', model: 'Example · example-model', frames: 0 },
        { nodeId: 'node-image', title: 'Image', type: 'image', model: 'Default image model', frames: 4 },
      ],
    });
    api.startStoryboardMakeEmpty.mockResolvedValue({ batch: { storyboardId: 'sb-1', status: 'running', redraw: true, total: 3, done: 0, failed: 0 } });
    renderAt('/storyboards/sb-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Redraw all' }));
    const confirm = await screen.findByLabelText('Redraw all panels');
    expect(confirm.textContent).toContain('Redraw all 3 panels? Prompt writer rewrites each prompt on Example · example-model; Image makes 1 frame each with Default image model.');
    const select = screen.getByLabelText('Select the new drawings');
    expect(select).toBeChecked();
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('button', { name: 'Redraw' }));
    await waitFor(() => expect(api.startStoryboardMakeEmpty).toHaveBeenCalledWith('sb-1', { redraw: true, selectNew: false }));
    expect(await screen.findByLabelText('Redrawing panels')).toBeInTheDocument();
  });

  it('saves the recipe to the library and loads a saved one onto the board as a copy', async () => {
    api.getStoryboard.mockResolvedValue(board());
    const savedRecipe = { nodes: [{ id: 'node-a', type: 'text', title: 'Words', settings: { source: 'panel' }, x: 0, y: 0 }], edges: [] };
    api.saveStoryboardRecipe.mockImplementation(async (name, recipe) => ({ id: 'sbr-1', name, recipe, createdAt: '', updatedAt: '' }));
    api.listStoryboardRecipes.mockResolvedValue([{ id: 'sbr-2', name: 'Words only', recipe: savedRecipe, createdAt: '', updatedAt: '' }]);
    api.updateStoryboardRecipe.mockImplementation(async (_id, recipe) => board({ recipe, updatedAt: '2026-10-22T00:00:03.000Z' }));
    renderAt('/storyboards/sb-1/panel/panel-1?panelTab=make');

    fireEvent.click(await screen.findByRole('button', { name: 'Save as…' }));
    fireEvent.change(screen.getByLabelText('Recipe name'), { target: { value: 'Pencil frames' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveStoryboardRecipe).toHaveBeenCalled());
    const [name, sent] = api.saveStoryboardRecipe.mock.calls[0];
    expect(name).toBe('Pencil frames');
    expect(sent.nodes.map((n) => n.id)).toEqual(['node-text', 'node-system', 'node-refs', 'node-image', 'node-panel']);

    fireEvent.click(screen.getByRole('button', { name: 'Load…' }));
    expect(await screen.findByLabelText('Saved recipe')).toHaveValue('sbr-2');
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    expect(api.updateStoryboardRecipe).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Load' }).at(-1));
    await waitFor(() => expect(api.updateStoryboardRecipe).toHaveBeenCalledWith('sb-1', savedRecipe));
    expect(await screen.findByRole('region', { name: 'Words node' })).toBeInTheDocument();
  });

  it('draws beats from a plot summary as a preview and adds only the ticked ones', async () => {
    api.getStoryboard.mockResolvedValue(board({ beats: [] }));
    const beats = [
      { title: 'Arrival', what: 'She reaches the gym', why: '', emotion: '', musicalRole: 'intro', panels: [{ action: 'Doors open', dialogue: '', framing: 'wide', camera: '', seconds: 3 }] },
      { title: 'Exit', what: 'She leaves', why: '', emotion: '', musicalRole: null, panels: [] },
    ];
    api.extractStoryboardBeats.mockImplementation(async (_id, input) => ({
      board: board({ beats: [], plot: input.plot, updatedAt: '2026-10-22T00:00:02.000Z' }),
      beats, sentPrompt: `Instructions\n\n---\n\nPlot summary:\n${input.plot}`,
      promptAdditions: [{ id: 'beat-instructions', label: 'Beat instructions', text: 'Instructions' }], providerId: 'example', model: 'example-model',
    }));
    api.addStoryboardBeats.mockImplementation(async (_id, added) => board({
      beats: added.map((beat, beatIndex) => ({
        ...beat,
        id: `beat-${beatIndex}`,
        sectionHint: '',
        panels: beat.panels.map((panel, panelIndex) => ({ ...panel, id: `panel-${beatIndex}-${panelIndex}` })),
      })),
      updatedAt: '2026-10-22T00:00:03.000Z',
    }));
    renderAt('/storyboards/sb-1?plot=open');

    fireEvent.change(await screen.findByLabelText('Plot summary'), { target: { value: 'A shy teen finds her courage.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Draw beats' }));
    await waitFor(() => expect(api.extractStoryboardBeats).toHaveBeenCalledWith('sb-1', { plot: 'A shy teen finds her courage.', providerId: '', model: '', effort: '' }));
    expect(await screen.findByRole('button', { name: '+ Beat instructions' })).toBeInTheDocument();
    expect(api.addStoryboardBeats).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: /Exit/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 beat' }));
    await waitFor(() => expect(api.addStoryboardBeats).toHaveBeenCalledWith('sb-1', [beats[0]]));
    await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('plot=open'));
    expect(screen.getByRole('textbox', { name: 'Beat title' })).toHaveValue('Arrival');
    expect(screen.getByRole('button', { name: 'Open panel 1: Doors open' })).toBeInTheDocument();
  });

  it('plays the animatic with a temp track attached from an upload', async () => {
    api.getStoryboard.mockResolvedValue(board({ tempTrack: null }));
    api.uploadFile.mockResolvedValue({ filename: '0a1b2c3d-demo.mp3' });
    api.updateStoryboard.mockImplementation((_id, patch) => Promise.resolve(board({ ...patch, updatedAt: '2026-10-22T00:00:05.000Z' })));
    renderAt('/storyboards/sb-1?view=play');

    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    expect(screen.getByText('Opening')).toBeTruthy();
    expect(screen.getByText('0:00.00 / 0:03.00')).toBeTruthy();

    const file = new File(['x'], 'demo.mp3', { type: 'audio/mpeg' });
    fireEvent.change(document.getElementById('storyboard-temp-track'), { target: { files: [file] } });
    await waitFor(() => expect(api.updateStoryboard).toHaveBeenCalledWith('sb-1', { tempTrack: { filename: '0a1b2c3d-demo.mp3', name: 'demo.mp3' } }));
    expect(await screen.findByText('demo.mp3')).toBeTruthy();
    expect(document.querySelector('audio').getAttribute('src')).toBe('/api/uploads/0a1b2c3d-demo.mp3');
  });

  it('copies the song brief built from the beats', async () => {
    api.getStoryboard.mockResolvedValue(board());
    renderAt('/storyboards/sb-1?brief=open');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(clipboard.copyToClipboard).toHaveBeenCalledWith(expect.stringContaining('Structure: [Intro]'), 'Song brief copied');
  });

  it('stamps lyric lines on the temp track and pins a beat to a song mark', async () => {
    const track = { filename: '0a1b2c3d-demo.mp3', name: 'demo.mp3', sections: [], lines: [] };
    api.getStoryboard.mockResolvedValue(board({ tempTrack: track }));
    let latest = board({ tempTrack: track });
    api.updateStoryboard.mockImplementation((_id, patch) => {
      latest = { ...latest, ...patch, updatedAt: new Date(Date.parse(latest.updatedAt) + 1000).toISOString() };
      return Promise.resolve(latest);
    });
    renderAt('/storyboards/sb-1?view=play');

    fireEvent.change(await screen.findByLabelText('Lyrics, one line per row'), { target: { value: 'Here I am\n\nStill here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save lines' }));
    fireEvent.click(await screen.findByRole('button', { name: /Stamp next line/ }));
    fireEvent.click(screen.getByRole('button', { name: /Mark section at/ }));
    await waitFor(() => expect(api.updateStoryboard).toHaveBeenCalledTimes(3));
    // Each save carries every change before it, in order.
    const last = api.updateStoryboard.mock.calls[2][1].tempTrack;
    expect(last.lines.map((line) => [line.text, line.at])).toEqual([['Here I am', 0], ['Still here', null]]);
    expect(last.sections).toEqual([expect.objectContaining({ label: 'Section 1', at: 0 })]);
    // The stamped line plays as the lyric over the panel.
    expect(await screen.findByText('Here I am', { selector: 'p' })).toBeTruthy();
  });

  it('pins a beat to a song section from its details', async () => {
    const track = { filename: '0a1b2c3d-demo.mp3', name: 'demo.mp3', sections: [{ id: 'sec-1', label: 'Chorus 1', at: 45.5 }], lines: [] };
    api.getStoryboard.mockResolvedValue(board({ tempTrack: track }));
    renderAt('/storyboards/sb-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Beat details' }));
    fireEvent.change(screen.getByLabelText('Starts at (temp track)'), { target: { value: 'sec-1' } });
    expect(updateStoryboardBeat).toHaveBeenCalledWith('sb-1', 'beat-1', { pin: 'sec-1' });
  });
});
