import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { generateImage, generateVideo } from '../services/apiImageVideo.js';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from '../lib/router/index.js';
import userEvent from '@testing-library/user-event';
import { findEnabledByRole } from '../test/enabledBarrier.js';
import { resolvePlaybackPhaseAsset } from '../../../server/lib/fableLoom/fableLoomPlayback.js';

const toastMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock('../components/threads/AddToThreadButton.jsx', () => ({ default: ({ kind, id }) => <button type="button" data-testid="thread-add" data-kind={kind} data-id={id}>Add to thread</button> }));
vi.mock('../components/ui/Toast', () => ({ default: toastMocks }));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { socketHandlers.set(event, [...(socketHandlers.get(event) || []), fn]); },
    off: (event, fn) => { socketHandlers.set(event, (socketHandlers.get(event) || []).filter((h) => h !== fn)); },
    emit: vi.fn(),
    connected: true,
  },
}));

vi.mock('../services/apiStoryboards.js', () => ({
  listStoryboards: vi.fn(async () => []),
  makeStoryboardFromFableLoom: vi.fn(),
}));
vi.mock('../services/apiFableLoom.js', () => ({
  addLoomEpisode: vi.fn(),
  addLoomNode: vi.fn(),
  deleteLoomEpisode: vi.fn(),
  getLoom: vi.fn(),
  startLoomFalVideo: vi.fn(),
  listLoomFalVideos: vi.fn(),
  listLoomMediaJobs: vi.fn(),
  cancelLoomFalVideo: vi.fn(),
  updateLoomEpisode: vi.fn(),
  updateLoom: vi.fn(),
  updateLoomNode: vi.fn(),
  weaveLoomEpisode: vi.fn(),
}));
vi.mock('../services/apiImageVideo.js', () => ({
  generateImage: vi.fn(),
  previewImagePrompt: vi.fn(async body => ({
    sentPrompt: `Universe style: painted ink. Motivated window light.\n\n${body.prompt}`,
    sentNegativePrompt: 'glossy skin',
    promptAdditions: [{ id: 'universe-style', label: 'Universe style', text: 'painted ink. Motivated window light.' }],
    referenceImages: [{ filename: 'example-canon.png', status: 'included', source: 'character-neutral' }],
  })),
  generateVideo: vi.fn(),
  getVideoGenModelContext: vi.fn(async () => ({ models: [], defaultBackend: 'vivix' })),
}));
vi.mock('../services/apiSystem.js', () => ({
  getSettings: vi.fn(async () => ({ imageGen: { mode: 'external', external: { sdapiUrl: 'http://127.0.0.1:7860' }, codex: { enabled: true } } })),
}));
vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: vi.fn(),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  getUniverse: vi.fn(),
}));

// Keep the graph lightweight while exposing its page-owned scene-media action
// and state. The canvas component itself covers preview/button rendering.
vi.mock('../components/fableloom/LoomCanvas', () => ({
  default: ({ episode, mediaJobs, onGenerateImage, onGenerateVideo, onAutomateFalVideo, generationDisabled, onMoveNode }) => (
    <div>
      <button type="button" onClick={() => onMoveNode(episode.nodes[0].id, { x: 500, y: 600 })}>Canvas move node</button>
      <span data-testid="canvas-node-pos">{JSON.stringify(episode.nodes[0].pos ?? null)}</span>
      <button
        type="button"
        disabled={generationDisabled}
        onClick={() => onGenerateImage(episode.nodes[0])}
      >
        Canvas generate image
      </button>
      {episode.nodes[1] && (
        <button
          type="button"
          disabled={generationDisabled}
          onClick={() => onGenerateImage(episode.nodes[1])}
        >
          Canvas generate second image
        </button>
      )}
      <span data-testid="canvas-image-status">{mediaJobs[episode.nodes[0].id]?.image?.status || 'idle'}</span>
      <span data-testid="canvas-image-filename">{episode.nodes[0].image || 'none'}</span>
      <button
        type="button"
        disabled={generationDisabled || !episode.nodes[0].image}
        onClick={() => onAutomateFalVideo(episode.nodes[0])}
      >
        Canvas automate fal.ai
      </button>
      <button type="button" disabled={generationDisabled} onClick={() => onGenerateVideo(episode.nodes[0])}>
        Canvas generate video
      </button>
      <span data-testid="canvas-video-status">{mediaJobs[episode.nodes[0].id]?.video?.status || 'idle'}</span>
      <span data-testid="canvas-video-id">{resolvePlaybackPhaseAsset({ node: episode.nodes[0] }).videoHistoryId || 'none'}</span>
    </div>
  ),
}));
vi.mock('../components/fableloom/LoomMediaJobWatchers', () => ({
  default: ({ jobs, onUpdate, onTerminal }) => {
    const image = jobs['node-1']?.image;
    const falVideo = jobs['node-1']?.video?.source === 'fal-browser' ? jobs['node-1'].video : null;
    return (
      <>
        {image?.jobId && (
          <button
            type="button"
            onClick={() => {
              const failed = { ...image, status: 'failed', error: 'Synthetic provider failure' };
              onUpdate('node-1', 'image', image.jobId, failed);
              onTerminal('node-1', 'image', image.jobId, failed);
            }}
          >
            Simulate image failure
          </button>
        )}
        {image?.jobId && (
          <button type="button" onClick={() => onTerminal('node-1', 'image', image.jobId, { status: 'completed', filename: 'finished.png' })}>
            Simulate image completion
          </button>
        )}
        {falVideo?.jobId && (
          <button
            type="button"
            onClick={() => {
              const completed = {
                ...falVideo,
                status: 'completed',
                videoHistoryId: 'upload-ab12cd34',
              };
              onUpdate('node-1', 'video', falVideo.jobId, completed);
              onTerminal('node-1', 'video', falVideo.jobId, completed);
            }}
          >
            Simulate fal.ai completion
          </button>
        )}
      </>
    );
  },
}));
vi.mock('../components/fableloom/LoomEpisodeOutline', () => ({ default: ({ episode }) => <div data-testid="episode-outline">{episode.title}</div> }));
vi.mock('../components/fableloom/LoomEpisodeOutlinePlanner', () => ({
  default: ({ onExpand }) => (
    <button type="button" onClick={() => onExpand({ providerId: 'writer', model: 'example-model', effort: 'low' })}>Expand validated outline to teleplay</button>
  ),
}));
const feedbackPanel = vi.hoisted(() => ({ onLoomUpdate: null }));
vi.mock('../components/fableloom/LoomEpisodeFeedback', () => ({
  default: ({ onLoomUpdate }) => {
    feedbackPanel.onLoomUpdate = onLoomUpdate;
    return null;
  },
}));
vi.mock('../components/fableloom/LoomNodeEditor', () => ({
  default: ({ node }) => <div>Editing scene: {node.title}</div>,
}));
vi.mock('../components/fableloom/LoomPlayPanel', () => ({ default: () => <div /> }));
vi.mock('../components/fableloom/LoomSettingsDrawer', () => ({ default: () => <div /> }));
vi.mock('../components/fableloom/LoomSeriesPlan', () => ({ default: () => <div>Series planning workspace</div> }));
const exportModal = vi.hoisted(() => ({ mounts: 0, open: null }));
vi.mock('../components/fableloom/LoomExportModal', async () => {
  const { useEffect } = await import('react');
  return {
    default: ({ open, onClose }) => {
      exportModal.open = open;
      useEffect(() => { exportModal.mounts += 1; }, []);
      return open ? <div role="dialog" aria-label="Export story"><button type="button" onClick={onClose}>Close export</button></div> : null;
    },
  };
});
const validationPanel = vi.hoisted(() => ({ onLoomUpdate: null }));
vi.mock('../components/fableloom/LoomValidationPanel', () => ({
  default: ({ onLoomUpdate }) => {
    validationPanel.onLoomUpdate = onLoomUpdate;
    return <div>Episode validation</div>;
  },
}));

import { addLoomNode, getLoom, weaveLoomEpisode, updateLoomEpisode, updateLoomNode, startLoomFalVideo, listLoomFalVideos, listLoomMediaJobs } from '../services/apiFableLoom.js';
import { getUniverse } from '../services/apiUniverseBuilder.js';
import { getPipelineSeries } from '../services/apiPipeline.js';
import { listStoryboards, makeStoryboardFromFableLoom } from '../services/apiStoryboards.js';

import FableLoomStory from './FableLoomStory';
import { getRecordTitles } from '../lib/recordTitles.js';

const loom = (fields = {}) => ({
  id: 'loom-1',
  name: 'Example Loom',
  format: 'prose',
  universeId: null,
  seriesId: null,
  episodes: [],
  ...fields,
});

const episode = (fields = {}) => ({
  id: 'ep-1',
  number: 1,
  title: 'The First Door',
  synopsis: 'A choice waits in the dark.',
  startNodeId: 'node-1',
  storyOutline: { validation: { status: 'valid' } },
  nodes: [
    { id: 'node-1', title: 'Threshold', prose: 'You stand before the first door.', transitions: [] },
  ],
  ...fields,
});

const renderEditor = (initialEntry = '/fableloom/loom-1') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <Routes>
      <Route path="/fableloom/:loomId" element={<FableLoomStory />} />
      <Route path="/fableloom/:loomId/:episodeId" element={<FableLoomStory />} />
      <Route path="/fableloom/:loomId/:episodeId/:nodeId" element={<FableLoomStory />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  listLoomFalVideos.mockReset().mockResolvedValue([]);
  listLoomMediaJobs.mockReset().mockResolvedValue([]);
  vi.clearAllMocks();
  getLoom.mockResolvedValue(loom());
  getUniverse.mockResolvedValue(null);
});

describe('FableLoomStory navigation and series backlink', () => {
  it('keeps a target episode route while the newly selected loom is loading', async () => {
    let resolveTargetLoom;
    getLoom
      .mockResolvedValueOnce(loom({ id: 'loom-a', episodes: [episode({ id: 'ep-a' })] }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveTargetLoom = resolve; }));

    function RouteControls() {
      const navigate = useNavigate();
      const location = useLocation();
      return (
        <>
          <button type="button" onClick={() => navigate('/fableloom/loom-b/ep-b')}>Open target episode</button>
          <output data-testid="current-route">{location.pathname}</output>
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={['/fableloom/loom-a/ep-a']}>
        <RouteControls />
        <Routes>
          <Route path="/fableloom/:loomId/:episodeId" element={<FableLoomStory />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('tab', { name: '1. The First Door' })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open target episode' }));

    expect(screen.getByTestId('current-route')).toHaveTextContent('/fableloom/loom-b/ep-b');
    expect(await screen.findByRole('status', { name: 'Loading loom' })).toBeInTheDocument();
    expect(screen.getByTestId('current-route')).toHaveTextContent('/fableloom/loom-b/ep-b');

    resolveTargetLoom(loom({ id: 'loom-b', episodes: [episode({ id: 'ep-b', title: 'The Target Door' })] }));
    expect(await screen.findByRole('tab', { name: '1. The Target Door' })).toBeInTheDocument();
    expect(screen.getByTestId('current-route')).toHaveTextContent('/fableloom/loom-b/ep-b');
  });

  it('opens Play as a viewport-filling movie player', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Play' }));

    const player = screen.getByRole('dialog', { name: 'Example Loom player' });
    expect(player).toHaveClass('h-[100dvh]', 'w-full', 'overflow-hidden', 'bg-black');
    expect(document.body.style.overflow).toBe('hidden');

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Example Loom player' })).not.toBeInTheDocument());
    expect(document.body.style.overflow).toBe('');
  });

  it('keeps the export modal mounted while closed so an in-flight job survives close and reopen', async () => {
    const user = userEvent.setup();
    exportModal.mounts = 0;
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    expect(exportModal.open).toBeNull();
    const [exportButton] = await screen.findAllByRole('button', { name: /^Export/ });
    await user.click(exportButton);
    await user.click(await screen.findByRole('button', { name: 'Close export' }));
    expect(screen.queryByRole('dialog', { name: 'Export story' })).not.toBeInTheDocument();
    expect(exportModal.open).toBe(false);
    await user.click(screen.getAllByRole('button', { name: /^Export/ })[0]);
    expect(await screen.findByRole('dialog', { name: 'Export story' })).toBeInTheDocument();
    expect(exportModal.mounts).toBe(1);
  });

  it('opens an empty loom in the series plan before asking for episodes', async () => {
    renderEditor();

    expect(await screen.findByText('Series planning workspace')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Series plan' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Add the first episode' })).toBeNull();
  });

  it('still opens the first episode for an established loom', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor();

    expect(await screen.findByRole('tab', { name: '1. The First Door' }))
      .toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText('Series planning workspace')).toBeNull();
  });

  it('puts the loom name in Recent once it loads', async () => {
    localStorage.clear();
    renderEditor();
    await waitFor(() => expect(getRecordTitles()['/fableloom/loom-1']).toBe('Example Loom'));
  });

  it('links back to the series a loom is soft-linked to', async () => {
    getLoom.mockResolvedValue(loom({ seriesId: 'ser-1' }));
    getPipelineSeries.mockResolvedValue({ id: 'ser-1', name: 'Example Series' });
    renderEditor();

    const link = await screen.findByRole('link', { name: /Example Series/ });
    expect(link).toHaveAttribute('href', '/pipeline/series/ser-1');
    expect(getPipelineSeries).toHaveBeenCalledWith('ser-1', { silent: true });
  });

  it('renders no chip (not a dead link) when the linked series has been deleted', async () => {
    getLoom.mockResolvedValue(loom({ seriesId: 'ser-gone' }));
    getPipelineSeries.mockRejectedValue(new Error('Series not found'));
    renderEditor();

    await screen.findByText('Example Loom');
    await waitFor(() => expect(getPipelineSeries).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: /series/i })).toBeNull();
  });

  it('falls back to a placeholder for a series with no name', async () => {
    getLoom.mockResolvedValue(loom({ seriesId: 'ser-1' }));
    getPipelineSeries.mockResolvedValue({ id: 'ser-1', name: '' });
    renderEditor();

    expect(await screen.findByRole('link', { name: /Untitled series/ }))
      .toHaveAttribute('href', '/pipeline/series/ser-1');
  });

  it('never asks for a series when the loom is standalone', async () => {
    renderEditor();
    await screen.findByText('Example Loom');
    expect(getPipelineSeries).not.toHaveBeenCalled();
  });

  it('keeps series planning outside the episode tabs at a dedicated URL', async () => {
    render(
      <MemoryRouter initialEntries={['/fableloom/loom-1/plan']}>
        <Routes>
          <Route path="/fableloom/:loomId/:episodeId" element={<FableLoomStory />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Series planning workspace')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Series plan' })).toBeInTheDocument();
  });
});

describe('FableLoomStory episode outline route', () => {
  it('renders the outline view at its dedicated URL without mounting the graph editor', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    render(
      <MemoryRouter initialEntries={['/fableloom/loom-1/ep-1/outline']}>
        <Routes>
          <Route path="/fableloom/:loomId/:episodeId/outline" element={<FableLoomStory view="outline" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('episode-outline')).toHaveTextContent('The First Door');
    expect(screen.getByRole('tab', { name: 'Outline' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('FableLoomStory episode board route', () => {
  it('lays one path out as panels, moves it by a fork pick in the URL, and opens a scene in the graph', async () => {
    const user = userEvent.setup();
    listStoryboards.mockResolvedValueOnce([
      { id: 'sb-made', name: 'Earlier board', source: { kind: 'fableloom', loomId: 'loom-1', episodeId: 'ep-1' } },
      { id: 'sb-other', name: 'Unrelated board', source: null },
    ]);
    getLoom.mockResolvedValue(loom({ episodes: [episode({ nodes: [
      { id: 'node-1', title: 'Threshold', prose: 'You stand before the first door.', transitions: [
        { id: 'tr-left', targetNodeId: 'node-2', intent: 'Go left' },
        { id: 'tr-right', targetNodeId: 'node-3', intent: 'Go right' },
      ] },
      { id: 'node-2', title: 'Left Hall', prose: 'Dust.', isEnding: true, transitions: [] },
      { id: 'node-3', title: 'Right Hall', prose: 'Light.', isEnding: true, transitions: [] },
    ] })] }));
    render(
      <MemoryRouter initialEntries={['/fableloom/loom-1/ep-1/board']}>
        <Routes>
          <Route path="/fableloom/:loomId/:episodeId/board" element={<FableLoomStory view="board" />} />
          <Route path="/fableloom/:loomId/:episodeId/:nodeId" element={<FableLoomStory />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: 'Open scene 2: Left Hall' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('button', { name: 'Go right' }));
    expect(await screen.findByRole('button', { name: 'Open scene 2: Right Hall' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open scene 2: Left Hall' })).not.toBeInTheDocument();

    expect(screen.getByRole('link', { name: 'Earlier board' })).toHaveAttribute('href', '/storyboards/sb-made');
    expect(screen.queryByRole('link', { name: 'Unrelated board' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open scene 2: Right Hall' }));
    expect(await screen.findByText('Editing scene: Right Hall')).toBeInTheDocument();
  });

  it('makes a storyboard from the picked path and opens it', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode({ nodes: [
      { id: 'node-1', title: 'Threshold', prose: 'You stand before the first door.', isEnding: true, transitions: [] },
    ] })] }));
    makeStoryboardFromFableLoom.mockResolvedValueOnce({ id: 'sb-new' });
    render(
      <MemoryRouter initialEntries={['/fableloom/loom-1/ep-1/board?via=tr-right']}>
        <Routes>
          <Route path="/fableloom/:loomId/:episodeId/board" element={<FableLoomStory view="board" />} />
          <Route path="/storyboards/:id" element={<p>Storyboard page</p>} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole('button', { name: 'Make storyboard from this path' }));
    expect(makeStoryboardFromFableLoom).toHaveBeenCalledWith('loom-1', 'ep-1', ['tr-right']);
    expect(await screen.findByText('Storyboard page')).toBeInTheDocument();
  });
});

describe('FableLoomStory episode expansion safety', () => {
  it('exposes an explicit episode editor for changing the title and synopsis', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Edit episode' }));

    expect(screen.getByRole('heading', { name: 'Episode setup' })).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('The First Door');
    expect(screen.getByLabelText('Synopsis (feeds the weave)')).toHaveValue('A choice waits in the dark.');
  });

  it('follows an AI edit to title and synopsis without saving the old text back', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');
    await user.click(await screen.findByRole('button', { name: 'Edit episode' }));
    await user.type(screen.getByLabelText('Guidance (optional)'), 'lean into dread');

    act(() => feedbackPanel.onLoomUpdate(loom({
      episodes: [episode({ title: 'The Second Door', synopsis: 'The dark answers.' })],
    })));

    expect(screen.getByLabelText('Title')).toHaveValue('The Second Door');
    expect(screen.getByLabelText('Synopsis (feeds the weave)')).toHaveValue('The dark answers.');
    expect(screen.getByLabelText('Guidance (optional)')).toHaveValue('lean into dread');
    await user.click(screen.getByLabelText('Title'));
    await user.tab();
    await user.tab();
    expect(updateLoomEpisode).not.toHaveBeenCalled();
  });

  it('clears outline guidance when the editor switches episodes', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      episodes: [
        episode(),
        episode({ id: 'ep-2', number: 2, title: 'The Second Door', synopsis: 'A different blockade.' }),
      ],
    }));
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Edit episode' }));
    const guidance = screen.getByLabelText('Guidance (optional)');
    await user.type(guidance, 'Use the first episode lock code.');

    await user.click(screen.getByRole('button', { name: 'Close settings' }));
    await user.click(screen.getByRole('tab', { name: '2. The Second Door' }));
    await user.click(screen.getByRole('button', { name: 'Edit episode' }));

    expect(screen.getByLabelText('Title')).toHaveValue('The Second Door');
    expect(screen.getByLabelText('Guidance (optional)')).toHaveValue('');
  });

  it('confirms before replacing an existing episode scene graph', async () => {
    const user = userEvent.setup();
    const existingEpisode = episode({ nodes: [
      { id: 'node-1', title: 'Existing scene', prose: 'Existing text.', transitions: [] },
      { id: 'node-2', title: 'Existing ending', prose: 'Existing ending text.', transitions: [] },
    ] });
    getLoom.mockResolvedValue(loom({ episodes: [existingEpisode] }));
    weaveLoomEpisode.mockResolvedValue({ loom: loom({ episodes: [existingEpisode] }) });
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Weave' }));
    await user.click(screen.getByRole('button', { name: 'Expand validated outline to teleplay' }));

    expect(weaveLoomEpisode).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Replace scenes' })).toBeInTheDocument();
    expect(screen.getByText(/Replace 2 existing scenes and remove their rendered stills and video clips/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Replace scenes' }));
    await waitFor(() => expect(weaveLoomEpisode).toHaveBeenCalledWith(
      'loom-1',
      'ep-1',
      expect.objectContaining({ replace: true, expandFromOutline: true, providerId: 'writer', model: 'example-model', effort: 'low' }),
      { silent: true },
    ));
  });
});

describe('FableLoomStory node moves', () => {
  it('returns the node to its saved position and shows the error when the save fails', async () => {
    const real = await vi.importActual('../services/apiFableLoom');
    updateLoomNode.mockImplementation(real.updateLoomNode);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'Loom save failed' }) }));
    const savedEpisode = episode({ nodes: [{ id: 'node-1', title: 'Threshold', prose: 'x', transitions: [], pos: { x: 10, y: 20 } }] });
    getLoom.mockResolvedValue(loom({ episodes: [savedEpisode] }));
    const user = userEvent.setup();
    renderEditor('/fableloom/loom-1/ep-1');

    expect(await screen.findByTestId('canvas-node-pos')).toHaveTextContent('{"x":10,"y":20}');
    await user.click(screen.getByRole('button', { name: 'Canvas move node' }));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith('Loom save failed'));
    await waitFor(() => expect(screen.getByTestId('canvas-node-pos')).toHaveTextContent('{"x":10,"y":20}'));
    vi.unstubAllGlobals();
  });

  it('keeps the dragged position when the save succeeds', async () => {
    updateLoomNode.mockResolvedValue({});
    getLoom.mockResolvedValue(loom({ episodes: [episode({ nodes: [{ id: 'node-1', title: 'Threshold', prose: 'x', transitions: [], pos: { x: 10, y: 20 } }] })] }));
    const user = userEvent.setup();
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Canvas move node' }));
    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', { pos: { x: 500, y: 600 } }));
    expect(screen.getByTestId('canvas-node-pos')).toHaveTextContent('{"x":500,"y":600}');
  });
});

describe('FableLoomStory changes made elsewhere', () => {
  const at = (second, nodeFields = {}, episodeFields = {}) => loom({
    updatedAt: `2026-01-01T00:00:0${second}.000Z`,
    episodes: [episode({ nodes: [{ id: 'node-1', title: 'Threshold', prose: 'x', transitions: [], pos: { x: 1, y: 2 }, ...nodeFields }], ...episodeFields })],
  });
  const announce = (id = 'loom-1') => act(async () => { socketHandlers.get('fableloom:changed').forEach((fn) => fn({ id })); });

  it('shows a newer story, keeps unsaved text, and ignores older stories and other looms', async () => {
    getLoom.mockResolvedValue(at(2));
    const user = userEvent.setup();
    renderEditor('/fableloom/loom-1/ep-1');
    await user.click(await screen.findByRole('button', { name: 'Edit episode' }));
    await user.type(await screen.findByLabelText('Title'), ' draft');

    getLoom.mockResolvedValue(at(3, { image: 'elsewhere.png' }, { synopsis: 'Changed elsewhere.' }));
    await announce('loom-2');
    expect(getLoom).toHaveBeenCalledTimes(1);
    await announce();
    await waitFor(() => expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('elsewhere.png'));
    expect(screen.getByLabelText('Title')).toHaveValue('The First Door draft');
    expect(screen.getByLabelText('Synopsis (feeds the weave)')).toHaveValue('Changed elsewhere.');

    getLoom.mockResolvedValue(at(1, { image: 'stale.png' }));
    await announce();
    await waitFor(() => expect(getLoom).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('elsewhere.png');
  });

  it('keeps a card where it was dropped while its save is under way', async () => {
    updateLoomNode.mockReturnValue(new Promise(() => {}));
    getLoom.mockResolvedValue(at(1));
    renderEditor('/fableloom/loom-1/ep-1');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Canvas move node' }));
    getLoom.mockResolvedValue(at(2, { image: 'elsewhere.png' }));
    await announce();
    await waitFor(() => expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('elsewhere.png'));
    expect(screen.getByTestId('canvas-node-pos')).toHaveTextContent('{"x":500,"y":600}');
  });

  it('reads the story again when the answer to an own save is older than what is on screen', async () => {
    getLoom.mockResolvedValue(at(3, { image: 'elsewhere.png' }));
    renderEditor('/fableloom/loom-1/ep-1');
    await screen.findByText('Episode validation');
    await act(async () => { validationPanel.onLoomUpdate(at(2)); });
    await waitFor(() => expect(getLoom).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('elsewhere.png');
  });
});

describe('FableLoomStory async lifecycle safety', () => {
  it('shows a retryable error, not "no longer exists", when the load fails with a non-404 error', async () => {
    getLoom
      .mockRejectedValueOnce(Object.assign(new Error('Server exploded'), { status: 500 }))
      .mockResolvedValueOnce(loom({ episodes: [episode()] }));
    const user = userEvent.setup();
    renderEditor('/fableloom/loom-1/ep-1');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Server exploded');
    expect(screen.queryByText('This loom no longer exists.')).not.toBeInTheDocument();
    expect(getLoom).toHaveBeenCalledWith('loom-1', { silent: true });

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('tab', { name: '1. The First Door' })).toBeInTheDocument();
    expect(getLoom).toHaveBeenCalledTimes(2);
  });

  it('still reports a 404 as a missing loom', async () => {
    getLoom.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    renderEditor('/fableloom/loom-1/ep-1');

    expect(await screen.findByText('This loom no longer exists.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  function RouteControls() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate('/fableloom/loom-b/ep-b')}>Open loom B</button>;
  }
  const renderTwoLooms = () => render(
    <MemoryRouter initialEntries={['/fableloom/loom-a/ep-a']}>
      <RouteControls />
      <Routes>
        <Route path="/fableloom/:loomId/:episodeId" element={<FableLoomStory />} />
      </Routes>
    </MemoryRouter>,
  );
  const loomA = () => loom({ id: 'loom-a', episodes: [episode({ id: 'ep-a', title: 'Alpha Door', nodes: [{ id: 'node-1', title: 'Threshold', prose: 'x', transitions: [], pos: { x: 1, y: 2 } }] })] });
  const loomB = () => loom({ id: 'loom-b', episodes: [episode({ id: 'ep-b', title: 'Beta Door' })] });

  it('survives a failed move rolling back after navigating to another loom', async () => {
    let rejectMove;
    updateLoomNode.mockImplementation(() => new Promise((_, reject) => { rejectMove = reject; }));
    getLoom.mockResolvedValueOnce(loomA()).mockResolvedValueOnce(loomB());
    const user = userEvent.setup();
    renderTwoLooms();

    await user.click(await screen.findByRole('button', { name: 'Canvas move node' }));
    await user.click(screen.getByRole('button', { name: 'Open loom B' }));
    expect(await screen.findByRole('tab', { name: '1. Beta Door' })).toBeInTheDocument();

    rejectMove(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole('tab', { name: '1. Beta Door' })).toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-pos')).toHaveTextContent('null');
  });

  it('ignores a late loom update from the previously open loom', async () => {
    getLoom.mockResolvedValueOnce(loomA()).mockResolvedValueOnce(loomB());
    const user = userEvent.setup();
    renderTwoLooms();

    await screen.findByText('Episode validation');
    const staleUpdate = validationPanel.onLoomUpdate;
    await user.click(screen.getByRole('button', { name: 'Open loom B' }));
    expect(await screen.findByRole('tab', { name: '1. Beta Door' })).toBeInTheDocument();

    const { act } = await import('@testing-library/react');
    act(() => { staleUpdate(loomA()); });
    expect(screen.getByRole('tab', { name: '1. Beta Door' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading loom' })).not.toBeInTheDocument();
  });
});

describe('FableLoomStory episode rail layout', () => {
  it('keeps the episode rail content independently scrollable when no scene is selected', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    const rail = await screen.findByTestId('loom-validation-rail');
    expect(rail).toHaveClass('flex', 'flex-col', 'overflow-hidden');
    expect(rail.firstElementChild).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
  });

  it('sizes the stacked graph/rail split against the pane, never the viewport', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    const rail = await screen.findByTestId('loom-validation-rail');
    expect(rail).toHaveClass('max-h-[45%]', 'lg:max-h-none');
    // A `vh` cap ignores the page header the pane sits under, so the rail's
    // content was clipped below the fold of an `overflow-hidden` page.
    expect(rail.getAttribute('style') || '').not.toMatch(/vh/);
    // The graph takes what's left rather than claiming a `vh` floor of its own.
    expect(rail.previousElementSibling).toHaveClass('flex-1', 'min-h-0');
  });
});

describe('FableLoomStory mobile header', () => {
  it('offers every header action from the phone overflow menu', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1');

    // The labelled row is desktop-only; on a phone the same actions live behind
    // the overflow trigger, because five buttons ran off the right edge.
    await user.click(await screen.findByRole('button', { name: 'Story actions' }));
    const menu = screen.getByRole('menu', { name: 'Story actions' });
    for (const name of ['Story settings', 'Add scene', 'Edit episode', 'Weave']) {
      expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument();
    }

    await user.click(within(menu).getByRole('menuitem', { name: 'Edit episode' }));
    expect(screen.getByRole('heading', { name: 'Episode setup' })).toBeInTheDocument();
  });
});

describe('FableLoomStory mobile scene details', () => {
  it('opens the selected scene in a slide-up sheet and closes back to the graph', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1/node-1');

    const sheet = await screen.findByTestId('scene-details-sheet');
    expect(sheet).toHaveClass('absolute', 'bottom-0', 'rounded-t-2xl', 'lg:static');
    expect(screen.getByText('Editing scene: Threshold')).toBeInTheDocument();

    const close = screen.getByRole('button', { name: 'Close scene details' });
    expect(close).toHaveClass('min-h-[56px]', 'min-w-[56px]');
    await user.click(close);

    await waitFor(() => expect(screen.queryByTestId('scene-details-sheet')).not.toBeInTheDocument());
    expect(screen.getByTestId('loom-validation-rail')).toBeInTheDocument();
    expect(screen.getByText('Episode validation')).toBeInTheDocument();
  });

  it('exposes the sheet as a modal dialog that traps Tab, inerts the graph and closes on Escape', async () => {
    // The global matchMedia stub matches every query (desktop rail); force the phone layout.
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    onTestFinished(() => matchMedia.mockRestore());
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    renderEditor('/fableloom/loom-1/ep-1/node-1');

    const sheet = await screen.findByRole('dialog', { name: /details/ });
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    const close = screen.getByRole('button', { name: 'Close scene details' });
    // The dialog can be present before the passive focus-trap effect runs.
    await waitFor(() => expect(close).toHaveFocus());
    expect(sheet.parentElement.querySelector('section[inert]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Return to graph' })).toHaveAttribute('tabindex', '-1');

    const tabbables = Array.from(sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'));
    const last = tabbables[tabbables.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(sheet.contains(document.activeElement)).toBe(true);
    close.focus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(sheet.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('scene-details-sheet')).not.toBeInTheDocument());
  });
});

describe('FableLoomStory scene media lifecycle', () => {
  it('keeps scene media disabled until the ordered beat arc is validated', async () => {
    getLoom.mockResolvedValue(loom({
      episodes: [episode({ storyOutline: null })],
    }));
    renderEditor();

    expect(await screen.findByRole('button', { name: 'Canvas generate image' })).toBeDisabled();
  });

  it('explains why Render is disabled when the open composer receives a blocked episode', async () => {
    const user = userEvent.setup();
    const initialEpisode = episode({
      nodes: [{ id: 'node-1', title: 'Threshold', imagePrompt: 'An ancient gate', transitions: [] }],
    });
    const initial = loom({ universeId: 'universe-1', episodes: [initialEpisode] });
    getLoom.mockResolvedValue(initial);
    getUniverse.mockResolvedValue({ id: 'universe-1' });
    let finishAddingScene;
    addLoomNode.mockImplementationOnce(() => new Promise(resolve => { finishAddingScene = resolve; }));
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Add scene' }));
    await user.click(await findEnabledByRole('button', { name: 'Canvas generate image' }));
    const composer = within(await screen.findByRole('dialog', { name: 'Render scene image' }));
    const renderButton = await findEnabledByRole('button', { name: 'Render', exact: true });

    finishAddingScene({
      ...initial,
      episodes: [{
        ...initialEpisode,
        storyOutline: null,
        nodes: [...initialEpisode.nodes, { id: 'node-2', title: 'New scene', transitions: [] }],
      }],
    });

    expect(await composer.findByText(
      'Validate the complete ordered beat arc before generating media (Episode 1 still needs outline review).',
    )).toBeVisible();
    expect(renderButton).toBeDisabled();
  });

  it('queues a linked scene for the compiler to style and notifies when the render later fails', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      universeId: 'universe-1',
      styleNotes: 'blue dusk lighting',
      episodes: [episode({
        nodes: [{
          id: 'node-1',
          title: 'Threshold',
          prose: 'You stand before the first door.',
          imagePrompt: 'an ancient gate in alien grass',
          transitions: [],
        }],
      })],
    }));
    getUniverse.mockResolvedValue({
      id: 'universe-1',
      influences: { embrace: ['painted ink'], avoid: ['photorealism'] },
    });
    generateImage.mockResolvedValue({ jobId: 'image-job-1', status: 'queued' });
    renderEditor();

    const generate = await findEnabledByRole('button', { name: 'Canvas generate image' });
    await user.click(generate);
    expect(generateImage).not.toHaveBeenCalled();
    const fullPrompt = await screen.findByRole('button', { name: 'Show full prompt' });
    await user.click(fullPrompt);
    expect(screen.getByText(/Universe style: painted ink.*Motivated window light./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy full prompt' })).toBeInTheDocument();
    expect(screen.getByLabelText('Scene image prompt')).toHaveValue('an ancient gate in alien grass');
    expect(screen.getByText('Renders on Codex')).toBeInTheDocument();
    expect(screen.getByText('example-canon.png')).toBeInTheDocument();
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));

    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1));
    expect(generateImage).toHaveBeenCalledWith({
      // The server's compiler adds the universe style ("painted ink") and its avoid list.
      prompt: 'an ancient gate in alien grass\n\nStyle: blue dusk lighting',
      promptAdditions: [{ id: 'loom-style', label: 'Loom style', text: 'Style: blue dusk lighting' }],
      mode: 'codex',
      width: 1024,
      height: 576,
      fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' },
    }, { silent: true });
    expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('queued');

    await user.click(screen.getByRole('button', { name: 'Simulate image failure' }));
    await waitFor(() => expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('failed'));
    expect(toastMocks.error).toHaveBeenCalledWith(
      'Scene image generation failed: Synthetic provider failure',
    );
  });

  it('saves edited authored text before Render and refuses generation when the save fails', async () => {
    const user = userEvent.setup();
    const initial = loom({ episodes: [episode({ nodes: [{ id: 'node-1', title: 'Gate', imagePrompt: 'The gate', transitions: [] }] })] });
    getLoom.mockResolvedValue(initial);
    updateLoomNode.mockRejectedValueOnce(new Error('Synthetic save failure'));
    updateLoomNode.mockResolvedValueOnce({ ...initial, episodes: [episode({ nodes: [{ ...initial.episodes[0].nodes[0], imagePrompt: 'The revised gate' }] })] });
    generateImage.mockResolvedValue({ jobId: 'example-job', status: 'queued' });
    renderEditor();
    await user.click(await screen.findByRole('button', { name: 'Canvas generate image' }));
    const prompt = screen.getByLabelText('Scene image prompt');
    await user.clear(prompt);
    await user.type(prompt, 'The revised gate');
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith('Synthetic save failure'));
    expect(generateImage).not.toHaveBeenCalled();
    expect(prompt).toHaveValue('The revised gate');
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));
    await waitFor(() => expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'The revised gate' }), { silent: true }));
    expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', { imagePrompt: 'The revised gate' }, { silent: true });
  });

  it('shows a synchronously generated scene image without watching a nonexistent job', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      episodes: [episode({
        nodes: [{
          id: 'node-1',
          title: 'Threshold',
          prose: 'You stand before the first door.',
          imagePrompt: 'an example threshold',
          transitions: [],
        }],
      })],
    }));
    generateImage.mockResolvedValue({
      generationId: 'sync-generation-1',
      filename: 'finished-scene.png',
      path: '/data/images/finished-scene.png',
    });
    renderEditor();

    await user.click(await screen.findByRole('button', { name: 'Canvas generate image' }));
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));

    await waitFor(() => expect(screen.getByTestId('canvas-image-filename'))
      .toHaveTextContent('finished-scene.png'));
    expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('idle');
    expect(toastMocks.success).toHaveBeenCalledWith('Scene image ready');
  });

  it('sends only the scene tag so the server resolves typed graph continuity', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      episodes: [episode({
        nodes: [
          {
            id: 'node-1',
            title: 'Threshold',
            imagePrompt: 'an ancient gate',
            image: 'threshold.png',
            transitions: [{ id: 'tr-1', targetNodeId: 'node-2', intent: 'Continue' }],
          },
          {
            id: 'node-2',
            title: 'Beyond',
            imagePrompt: 'the same scout crosses into the observatory',
            transitions: [],
          },
        ],
      })],
    }));
    generateImage.mockResolvedValue({ jobId: 'image-job-2', status: 'queued' });
    renderEditor();

    await user.click(await screen.findByRole('button', { name: 'Canvas generate second image' }));
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));

    await waitFor(() => expect(generateImage).toHaveBeenCalledWith({
      prompt: 'the same scout crosses into the observatory',
      mode: 'codex',
      width: 1024,
      height: 576,
      fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-2' },
    }, { silent: true }));
  });

  it('does not silently retry a rejected canon request without its conditioning', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      episodes: [episode({
        nodes: [
          {
            id: 'node-1',
            image: 'threshold.png',
            transitions: [{ id: 'tr-1', targetNodeId: 'node-2', intent: 'Continue' }],
          },
          {
            id: 'node-2',
            imagePrompt: 'the scout enters the observatory',
            transitions: [],
          },
        ],
      })],
    }));
    generateImage.mockRejectedValueOnce(Object.assign(new Error('Canon conditioning unavailable'), {
      code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE',
    }));
    renderEditor();

    await user.click(await screen.findByRole('button', { name: 'Canvas generate second image' }));
    await user.click(await findEnabledByRole('button', { name: 'Render', exact: true }));

    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1));
    expect(generateImage.mock.calls[0]).toEqual([{
      prompt: 'the scout enters the observatory',
      mode: 'codex',
      width: 1024,
      height: 576,
      fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-2' },
    }, { silent: true }]);
    expect(toastMocks.error).toHaveBeenCalledWith(
      'Could not start scene image: Canon conditioning unavailable',
    );
  });

  it('renders a scene on the install default, and reports one toast and a failed scene when the POST fails', async () => {
    const actual = await vi.importActual('../services/apiImageVideo.js');
    generateVideo.mockImplementationOnce(actual.generateVideo);
    getLoom.mockResolvedValue(loom({
      episodes: [episode({
        nodes: [{ id: 'node-1', title: 'Threshold', videoPrompt: 'The door opens.', transitions: [] }],
      })],
    }));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'Video service unavailable' }, { status: 503 }),
    );
    try {
      const user = userEvent.setup();
      renderEditor();
      await user.click(await findEnabledByRole('button', { name: 'Canvas generate video' }));

      await waitFor(() => expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('failed'));
      expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith('Could not start scene video: Video service unavailable');
      expect(fetchMock).toHaveBeenCalledWith('/api/video-gen', expect.objectContaining({ method: 'POST' }));
      expect(generateVideo).toHaveBeenCalledWith(expect.objectContaining({ backend: 'vivix' }), { silent: true });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('automates fal.ai with the starting image context and attaches the finished browser render', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      styleNotes: 'blue dusk lighting',
      episodes: [episode({
        nodes: [{
          id: 'node-1',
          title: 'Threshold',
          prose: 'You stand before the first door.',
          videoPrompt: 'The door opens in one uninterrupted practical-effects reveal.',
          image: 'threshold.png',
          videoHistoryId: 'batch-clip',
          playbackAssets: { entryVideoHistoryId: 'batch-clip', holdLoopVideoHistoryIds: ['batch-loop'] },
          transitions: [],
        }],
      })],
    }));
    startLoomFalVideo.mockResolvedValue({
      id: 'fal-job-1',
      source: 'fal-browser',
      loomId: 'loom-1',
      episodeId: 'ep-1',
      nodeId: 'node-1',
      status: 'queued',
      statusMsg: 'Waiting for the fal.ai browser…',
    });
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await screen.findByRole('button', { name: 'Canvas automate fal.ai' }));

    await waitFor(() => expect(startLoomFalVideo).toHaveBeenCalledWith(
      'loom-1',
      'ep-1',
      'node-1',
      {
        prompt: 'The door opens in one uninterrupted practical-effects reveal.\n\nStyle: blue dusk lighting',
        aspectRatio: '16:9',
      },
      { silent: true },
    ));
    expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('queued');
    expect(screen.getByTestId('canvas-video-id')).toHaveTextContent('batch-clip');

    await user.click(screen.getByRole('button', { name: 'Simulate fal.ai completion' }));
    await waitFor(() => expect(screen.getByTestId('canvas-video-id')).toHaveTextContent('upload-ab12cd34'));
    expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('idle');
    expect(toastMocks.success).toHaveBeenCalledWith('Scene video ready from fal.ai');
  });

  it('reattaches an active fal.ai job the server still runs after a page reload', async () => {
    getLoom.mockResolvedValue(loom({
      episodes: [episode({ nodes: [{ id: 'node-1', title: 'Threshold', prose: 'A door.', image: 'threshold.png', transitions: [] }] })],
    }));
    listLoomFalVideos.mockResolvedValue([{
      id: 'fal-job-9', source: 'fal-browser', loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1', status: 'running',
    }]);
    renderEditor('/fableloom/loom-1/ep-1');

    await waitFor(() => expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('running'));
    expect(listLoomFalVideos).toHaveBeenCalledWith('loom-1', 'ep-1', { silent: true });
    expect(screen.getByRole('button', { name: 'Simulate fal.ai completion' })).toBeInTheDocument();
  });

  it('picks up a scene image and main clip the media queue still renders, but no hold or exit clip', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode()] }));
    const job = (jobId, kind, role, status) => ({ jobId, nodeId: 'node-1', kind, role, status });
    listLoomMediaJobs.mockResolvedValue([job('job-hold', 'video', 'hold', 'running'), job('job-exit', 'video', 'exit', 'queued')]);
    const first = renderEditor('/fableloom/loom-1/ep-1');
    await waitFor(() => expect(listLoomMediaJobs).toHaveBeenCalledWith('loom-1', 'ep-1', { silent: true }));
    expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('idle');
    first.unmount();

    listLoomMediaJobs.mockResolvedValue([job('job-image', 'image', null, 'queued'), job('job-clip', 'video', 'entry', 'running')]);
    renderEditor('/fableloom/loom-1/ep-1');
    await waitFor(() => expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('queued'));
    expect(screen.getByTestId('canvas-video-status')).toHaveTextContent('running');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Simulate image completion' }));
    expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('finished.png');
    expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('idle');
  });

  it('leaves the result of a batch render to the story the server saved', async () => {
    getLoom.mockResolvedValue(loom({ episodes: [episode({ nodes: [{ id: 'node-1', title: 'Threshold', image: 'own.png', transitions: [] }] })] }));
    listLoomMediaJobs.mockResolvedValue([{ jobId: 'job-image', nodeId: 'node-1', kind: 'image', role: 'image', status: 'running' }]);
    renderEditor('/fableloom/loom-1/ep-1');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Simulate image completion' }));
    expect(screen.getByTestId('canvas-image-status')).toHaveTextContent('idle');
    expect(screen.getByTestId('canvas-image-filename')).toHaveTextContent('own.png');
  });

  // Uniquely catches the fal.ai browser handoff, which has no server compile, losing a
  // linked loom's universe style and avoid list (#11317).
  it('hands fal.ai a linked loom\'s universe style and avoid list', async () => {
    const user = userEvent.setup();
    getLoom.mockResolvedValue(loom({
      universeId: 'universe-1',
      episodes: [episode({
        nodes: [{
          id: 'node-1', title: 'Threshold', prose: 'You stand before the first door.',
          videoPrompt: 'The door opens.', image: 'threshold.png', transitions: [],
        }],
      })],
    }));
    getUniverse.mockResolvedValue({ id: 'universe-1', influences: { embrace: ['painted ink'], avoid: ['photorealism'] } });
    startLoomFalVideo.mockResolvedValue({ id: 'fal-job-1', source: 'fal-browser', loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1', status: 'queued' });
    renderEditor('/fableloom/loom-1/ep-1');

    await user.click(await findEnabledByRole('button', { name: 'Canvas automate fal.ai' }));

    await waitFor(() => expect(startLoomFalVideo).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'node-1',
      { prompt: 'painted ink. The door opens.\n\nAvoid: photorealism', aspectRatio: '16:9' },
      { silent: true },
    ));
  });
});

describe('FableLoomStory threads', () => {
  it('offers Add to thread for this story under the fableloom kind', async () => {
    renderEditor();
    const button = await screen.findByTestId('thread-add');
    expect(button.dataset.kind).toBe('fableloom');
    expect(button.dataset.id).toBe('loom-1');
  });
});
