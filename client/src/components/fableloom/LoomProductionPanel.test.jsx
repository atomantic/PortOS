import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import LoomProductionPanel from './LoomProductionPanel';
import {
  getLoom,
  getLoomEpisodeProductionBatchStatus,
  planLoomEpisodeProduction,
  startLoomEpisodeProductionBatch,
  updateLoom,
} from '../../services/apiFableLoom.js';
import { getVideoGenModelContext, listImageModels } from '../../services/apiImageVideo.js';
import { buildEpisodeProductionPlan } from '../../../../server/lib/fableLoom/fableLoomProduction.js';
import { getSettings } from '../../services/apiSystem.js';
import socket from '../../services/socket';

vi.mock('../../services/apiFableLoom.js');
vi.mock('../../services/apiImageVideo.js');
vi.mock('../../services/apiSystem.js');
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

const noChoice = { imageMode: null, imageModel: null, videoMode: null, videoModel: null, effort: null };

describe('LoomProductionPanel', () => {
  const sampleLoom = { id: 'loom-1', name: 'Test Loom' };
  const sampleEpisode = { id: 'ep-1', title: 'Episode 1' };

  const samplePlan = {
    totalNodes: 3,
    reachableNodeCount: 3,
    totalAssets: 6,
    readyAssetsCount: 4,
    alreadyRenderedCount: 2,
    blockedAssetsCount: 0,
    assetsByType: { image: 3, video: 3, dialogue: 0 },
    executionStages: [{ stageIndex: 0, assetCount: 2 }],
    plannedAssets: [
      { id: 'asset-1', nodeId: 'node-1', type: 'image', status: 'ready' },
      { id: 'asset-2', nodeId: 'node-1', type: 'video_entry', status: 'ready' },
      { id: 'asset-3', nodeId: 'node-2', type: 'image', status: 'already_rendered' },
      { id: 'asset-4', nodeId: 'node-2', type: 'video_entry', status: 'ready' },
      { id: 'asset-5', nodeId: 'node-3', type: 'image', status: 'ready' },
      { id: 'asset-6', nodeId: 'node-3', type: 'video_entry', status: 'ready' },
    ],
    convergenceIssues: [],
    formatMismatches: [],
    renderOptions: { imageMode: 'local' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getLoomEpisodeProductionBatchStatus.mockResolvedValue({ run: null });
    getLoom.mockResolvedValue(sampleLoom);
    getVideoGenModelContext.mockResolvedValue({ models: [], usableBackends: ['local', 'gemini', 'vivix'], defaultBackend: 'vivix' });
    getSettings.mockResolvedValue({ imageGen: { fal: { enabled: true }, external: { sdapiUrl: 'http://127.0.0.1:7860' } } });
    planLoomEpisodeProduction.mockResolvedValue(samplePlan);
    startLoomEpisodeProductionBatch.mockResolvedValue({
      id: 'batch-1', loomId: 'loom-1', episodeId: 'ep-1',
      status: 'in_progress',
      summary: { total: 6, completed: 2 },
    });
    updateLoom.mockResolvedValue({
      ...sampleLoom,
      renderSettings: { formatId: 'portrait-9-16' },
    });
  });

  it('defaults media to 16:9 and persists one shared image/video output format', async () => {
    const onLoomUpdate = vi.fn();
    render(
      <LoomProductionPanel
        loom={sampleLoom}
        episode={sampleEpisode}
        onSelectNode={vi.fn()}
        onLoomUpdate={onLoomUpdate}
      />,
    );

    expect(await screen.findByLabelText('Output')).toHaveValue('landscape-16-9');
    expect(screen.getByRole('option', { name: '16:9 landscape · 1024×576' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Output'), { target: { value: 'portrait-9-16' } });

    await waitFor(() => {
      expect(updateLoom).toHaveBeenCalledWith(
        'loom-1',
        { renderSettings: { formatId: 'portrait-9-16' } },
        { silent: true },
      );
      expect(onLoomUpdate).toHaveBeenCalledWith(expect.objectContaining({
        renderSettings: { formatId: 'portrait-9-16' },
      }));
    });
  });

  it('shows a model-catalog error with Retry when the image model read fails, instead of an empty model picker', async () => {
    listImageModels.mockRejectedValueOnce(new Error('Models unavailable'));
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load image models — Models unavailable');

    listImageModels.mockResolvedValueOnce([{ id: 'image-model-a', name: 'Image Model A' }]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('option', { name: 'Image Model A' })).toBeInTheDocument();
  });

  it('renders the plan summary', async () => {
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    expect(await screen.findByText('Episodic Production Plan')).toBeInTheDocument();

    // The summary cards render only once the plan response lands, which can trail the heading.
    const plannedCard = (await screen.findByText('Planned Assets')).parentElement;
    expect(within(plannedCard).getByText('3')).toBeInTheDocument(); // storyboard images only by default
    expect(await screen.findByText('Generate Storyboard Images')).toBeInTheDocument();
  });

  it('starts batch production when button is clicked', async () => {
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    const generate = await screen.findByRole('button', { name: 'Generate Storyboard Images' });
    await waitFor(() => expect(generate).toBeEnabled());

    fireEvent.click(generate);

    await waitFor(() => {
      expect(startLoomEpisodeProductionBatch).toHaveBeenCalledWith(
        'loom-1', 'ep-1', { ...noChoice, imageMode: 'local', assetTypes: ['image'] }, { silent: true },
      );
      expect(screen.getByText('Cancel Production Batch')).toBeInTheDocument();
    });
  });

  it('blocks Start while checking status and recovers an active batch through Retry', async () => {
    const initial = Promise.withResolvers();
    const retry = Promise.withResolvers();
    getLoomEpisodeProductionBatchStatus
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(retry.promise);
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} />);

    const generate = await screen.findByRole('button', { name: 'Generate Storyboard Images' });
    expect(generate).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Checking production batch status');

    await act(async () => initial.reject(new Error('Status unavailable')));
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Could not load production batch status — Status unavailable');
    expect(generate).toBeDisabled();

    await act(async () => fireEvent.click(within(error).getByRole('button', { name: 'Retry' })));
    expect(within(error).getByRole('button', { name: 'Retrying…' })).toBeDisabled();
    expect(generate).toBeDisabled();

    await act(async () => retry.resolve({
      run: { id: 'batch-live', loomId: 'loom-1', episodeId: 'ep-1', status: 'in_progress', revision: 1 },
    }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel Production Batch' })).toBeEnabled();
    expect(generate).not.toBeInTheDocument();
    expect(startLoomEpisodeProductionBatch).not.toHaveBeenCalled();
  });

  it('keeps the last good run on a reconnect failure and clears the error for an unchanged snapshot', async () => {
    const run = { id: 'batch-live', loomId: 'loom-1', episodeId: 'ep-1', status: 'in_progress', revision: 1 };
    getLoomEpisodeProductionBatchStatus
      .mockResolvedValueOnce({ run })
      .mockRejectedValueOnce(new Error('Reconnect read failed'))
      .mockResolvedValueOnce({ run });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} />);

    expect(await screen.findByRole('button', { name: 'Cancel Production Batch' })).toBeEnabled();
    await act(async () => { socket.on.mock.calls.filter(([name]) => name === 'connect').at(-1)[1](); });
    expect(screen.getByRole('alert')).toHaveTextContent('Reconnect read failed');
    expect(screen.getByRole('button', { name: 'Cancel Production Batch' })).toBeEnabled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel Production Batch' })).toBeEnabled();
    expect(startLoomEpisodeProductionBatch).not.toHaveBeenCalled();
  });

  it('drops a status error from a previous episode', async () => {
    const initial = Promise.withResolvers();
    getLoomEpisodeProductionBatchStatus.mockReturnValueOnce(initial.promise);
    const panel = render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} />);
    await waitFor(() => expect(getLoomEpisodeProductionBatchStatus).toHaveBeenCalledWith('loom-1', 'ep-1', { silent: true }));

    panel.rerender(<LoomProductionPanel loom={sampleLoom} episode={{ id: 'ep-2' }} />);
    const generate = await screen.findByRole('button', { name: 'Generate Storyboard Images' });
    await waitFor(() => expect(generate).toBeEnabled());

    await act(async () => initial.reject(new Error('Previous episode status failed')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(generate).toBeEnabled();
  });

  it('blocks batch media until the ordered beat arc is ready', async () => {
    render(
      <LoomProductionPanel
        loom={{ ...sampleLoom, episodes: [{ id: 'ep-1', number: 1 }] }}
        episode={{ ...sampleEpisode, nodes: [{ id: 'node-1' }] }}
        onSelectNode={vi.fn()}
      />,
    );

    const generate = await screen.findByText('Generate Storyboard Images');
    expect(generate).toBeDisabled();
    expect(screen.getByText(/ordered beat arc/i)).toBeInTheDocument();
    expect(startLoomEpisodeProductionBatch).not.toHaveBeenCalled();
  });

  it('shows a clip that finishes after its batch was canceled', async () => {
    const run = (revision, status, clip) => ({
      id: 'batch-late', loomId: 'loom-1', episodeId: 'ep-1', status, revision, attempt: 1,
      assets: [{ id: 'asset-2', nodeId: 'node-1', type: 'video_entry', status: clip }],
    });
    getLoomEpisodeProductionBatchStatus.mockResolvedValue({ run: run(1, 'in_progress', 'queued') });
    const onLoomUpdate = vi.fn();
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onLoomUpdate={onLoomUpdate} />);
    await screen.findByRole('button', { name: 'Cancel Production Batch' });
    const emit = payload => socket.on.mock.calls.filter(([name]) => name === 'fableloom:production:run').at(-1)[1](payload);
    await act(async () => emit(run(2, 'canceled', 'queued')));
    expect(onLoomUpdate).toHaveBeenCalledTimes(1);

    const withClip = { ...sampleLoom, name: 'With the late clip' };
    getLoom.mockResolvedValue(withClip);
    await act(async () => emit(run(3, 'canceled', 'completed')));
    expect(onLoomUpdate).toHaveBeenLastCalledWith(withClip);
    await act(async () => emit(run(4, 'canceled', 'completed')));
    expect(onLoomUpdate).toHaveBeenCalledTimes(2);
  });

  it('starts a batch without the clips that wait for the approval of an image it makes', async () => {
    const waiting = {
      id: 'asset-2', nodeId: 'node-1', nodeTitle: 'The gate', type: 'video_entry', status: 'blocked', awaitsApproval: true,
      readiness: { ready: false, reasons: ['Locked canon video requires an author-approved storyboard image.'] },
    };
    planLoomEpisodeProduction.mockResolvedValue({
      ...samplePlan, plannedAssets: samplePlan.plannedAssets.map((asset) => (asset.id === waiting.id ? waiting : asset)),
    });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} />);
    fireEvent.change(await screen.findByLabelText('Production target:'), { target: { value: 'all' } });

    expect(await screen.findByText('Left for your next batch')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'The gate · video entry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Batch Production' })).toBeEnabled();
  });

  it('shows and enforces the ordered storyboard sequence gate', async () => {
    planLoomEpisodeProduction.mockResolvedValueOnce({
      ...samplePlan,
      episodeOrderReadiness: {
        ready: false,
        reason: 'Finish storyboard images for Episode 1 before generating Episode 2.',
        missingScenes: [{ episodeId: 'ep-1', nodeId: 'node-1' }],
      },
      planningIssues: ['Episode order: Finish storyboard images for Episode 1 before generating Episode 2.'],
    });

    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    const generate = await screen.findByText('Generate Storyboard Images');
    expect(generate).toBeDisabled();
    expect(screen.getByText('Ordered storyboard sequence')).toBeInTheDocument();
    expect(screen.getByText(/1 prior scene image\(s\) still need to be rendered/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Finish storyboard images for Episode 1 before generating Episode 2/i)).toHaveLength(2);
    expect(startLoomEpisodeProductionBatch).not.toHaveBeenCalled();
  });

  // Uses the real plan: the server reuses an attached clip or image of a scene that has no text for it.
  it('lets a batch start as the server does when an existing asset has no text to render it again', async () => {
    const nodes = [
      { id: 'start', title: 'Start', imagePrompt: 'A gate', playbackMode: 'cut', videoHistoryId: 'own-clip', transitions: [{ id: 'go', targetNodeId: 'end' }] },
      { id: 'end', title: 'End', prose: 'Home.', isEnding: true, transitions: [] },
    ];
    const plan = buildEpisodeProductionPlan({ loom: sampleLoom, episode: { id: 'ep-1', startNodeId: 'start', nodes } });
    expect(plan.blockedAssetsCount).toBe(0);
    planLoomEpisodeProduction.mockResolvedValue({ ...plan, renderOptions: {} });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('Production target:'), { target: { value: 'all' } });
    await waitFor(() => expect(screen.getByText('Start Batch Production')).toBeEnabled());
    expect(screen.queryByText('Resolve readiness blockers before starting')).not.toBeInTheDocument();
    expect(screen.getByText('0 blocked')).toBeInTheDocument();
  });

  it('names an image model that cannot render here and keeps the batch from starting', async () => {
    planLoomEpisodeProduction.mockResolvedValue({ ...samplePlan, imageIssues: ['Example Edit requires a source image.'] });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    expect(await screen.findByText('Example Edit requires a source image.')).toBeInTheDocument();
    expect(screen.getByText('Generate Storyboard Images')).toBeDisabled();
  });

  it('names the video provider and clip lengths, and lets an unusable provider block clips, not storyboard images', async () => {
    const issue = 'The selected Vivix video backend is unavailable.';
    const clip = { id: 'a-2', nodeId: 'n-1', nodeTitle: 'Example', type: 'video_entry', status: 'ready', stageIndex: 1, clip: { shotSeconds: 10, seconds: 8 } };
    planLoomEpisodeProduction.mockResolvedValue({
      ...samplePlan, plannedAssets: [clip], videoIssues: [issue], renderOptions: { videoMode: 'vivix' },
    });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    expect(await screen.findByText('Generate Storyboard Images')).toBeEnabled();
    expect(screen.queryByText(issue)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Production target:'), { target: { value: 'all' } });
    expect(screen.getByText(issue)).toBeInTheDocument();
    expect(screen.getByText('Clips render on Vivix')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Vivix' })).toBeInTheDocument();
    expect(screen.getByText('10 s shot, 8 s clip (longest available)')).toBeInTheDocument();
    expect(screen.getByText('Start Batch Production')).toBeDisabled();
  });

  it('offers every usable video provider, and keeps a saved one that is not usable now', async () => {
    render(<LoomProductionPanel loom={{ ...sampleLoom, renderSettings: { videoMode: 'runway' } }} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    fireEvent.change(await screen.findByLabelText('Production target:'), { target: { value: 'all' } });
    const picker = screen.getByRole('group', { name: 'Video provider' });
    await waitFor(() => expect(within(picker).getAllByRole('button').map((chip) => chip.textContent))
      .toEqual(['Auto', 'Local', 'Runway', 'Gemini', 'Vivix']));
    fireEvent.click(within(picker).getByRole('button', { name: 'Vivix' }));
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenLastCalledWith(
      'loom-1', 'ep-1', { ...noChoice, videoMode: 'vivix' }, { silent: true },
    ));
  });

  it('offers the image providers that take references, and keeps a saved one that is switched off', async () => {
    render(<LoomProductionPanel loom={{ ...sampleLoom, renderSettings: { imageMode: 'gemini' } }} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    const picker = await screen.findByRole('group', { name: 'Image provider' });
    await waitFor(() => expect(within(picker).getAllByRole('button').map((chip) => chip.textContent))
      .toEqual(['Auto', 'Local', 'fal.ai', 'Gemini']));
    expect(within(picker).getByRole('button', { name: 'Gemini' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(picker).getByRole('button', { name: 'fal.ai' }));
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenLastCalledWith(
      'loom-1', 'ep-1', { ...noChoice, imageMode: 'fal' }, { silent: true },
    ));
  });

  it('plans and starts with no choice after Auto replaces the providers saved with the story (#26701)', async () => {
    const saved = { imageMode: 'gemini', videoMode: 'runway', effort: 'xhigh' };
    render(<LoomProductionPanel loom={{ ...sampleLoom, renderSettings: saved }} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('Production target:'), { target: { value: 'all' } });
    for (const name of ['Image provider', 'Video provider']) {
      fireEvent.click(within(await screen.findByRole('group', { name })).getByRole('button', { name: 'Auto' }));
    }
    expect(await screen.findByLabelText('Effort')).toHaveValue('xhigh');
    fireEvent.change(await screen.findByLabelText('Effort'), { target: { value: '' } });
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenLastCalledWith('loom-1', 'ep-1', noChoice, { silent: true }));

    fireEvent.change(screen.getByLabelText('Production target:'), { target: { value: 'images' } });
    const generate = await screen.findByRole('button', { name: 'Generate Storyboard Images' });
    await waitFor(() => expect(generate).toBeEnabled());
    fireEvent.click(generate);
    await waitFor(() => expect(startLoomEpisodeProductionBatch).toHaveBeenCalledWith(
      'loom-1', 'ep-1', { ...noChoice, imageMode: 'local', assetTypes: ['image'] }, { silent: true },
    ));
  });

  it('names the image provider of the plan, and starts images on it, whatever the default is by then', async () => {
    planLoomEpisodeProduction.mockResolvedValue({ ...samplePlan, renderOptions: { imageMode: 'codex' } });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    expect(await screen.findByText('Images render on Codex')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Generate Storyboard Images'));
    await waitFor(() => expect(startLoomEpisodeProductionBatch).toHaveBeenCalledWith(
      'loom-1', 'ep-1', { ...noChoice, imageMode: 'codex', assetTypes: ['image'] }, { silent: true },
    ));
  });

  it('starts clips on the provider the plan named, whatever the default is by then', async () => {
    planLoomEpisodeProduction.mockResolvedValue({ ...samplePlan, renderOptions: { imageMode: 'local', videoMode: 'vivix' } });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    fireEvent.change(await screen.findByLabelText('Production target:'), { target: { value: 'all' } });
    fireEvent.click(screen.getByText('Start Batch Production'));
    await waitFor(() => expect(startLoomEpisodeProductionBatch).toHaveBeenCalledWith(
      'loom-1', 'ep-1', { ...noChoice, imageMode: 'local', videoMode: 'vivix' }, { silent: true },
    ));
  });

  it('explains which portrait assets will be regenerated in the selected format', async () => {
    planLoomEpisodeProduction.mockResolvedValueOnce({
      ...samplePlan,
      formatMismatches: [{
        assetId: 'node-1:image',
        assetType: 'image',
        nodeId: 'node-1',
        nodeTitle: 'Door challenge',
        actualWidth: 576,
        actualHeight: 1024,
        expectedWidth: 1024,
        expectedHeight: 576,
        expectedAspectRatio: '16:9',
      }],
    });

    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);

    expect(await screen.findByText('Existing media uses another aspect ratio')).toBeInTheDocument();
    expect(screen.getByText(/1 media asset\(s\).*16:9 \(1024×576\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Door challenge · image: 576×1024 → 16:9/i })).toBeInTheDocument();
  });

  it('plans again when the story changes, and does not start from the older plan meanwhile', async () => {
    const story = { ...sampleLoom, participationMode: 'protagonist', updatedAt: '2026-01-01T00:00:00.000Z' };
    const { rerender } = render(<LoomProductionPanel loom={story} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    const start = await screen.findByRole('button', { name: 'Generate Storyboard Images' });
    await waitFor(() => expect(start).toBeEnabled());

    let resolvePlan;
    planLoomEpisodeProduction.mockReturnValueOnce(new Promise((resolve) => { resolvePlan = resolve; }));
    rerender(
      <LoomProductionPanel
        loom={{ ...story, participationMode: 'helper', updatedAt: '2026-01-01T00:01:00.000Z' }}
        episode={sampleEpisode}
        onSelectNode={vi.fn()}
      />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(2));
    // The older plan stays on screen, so a batch in progress does not make the panel flash with each finished render.
    expect(screen.getByRole('button', { name: 'Generate Storyboard Images' })).toBeDisabled();
    expect(screen.getByText('3 / 3')).toBeInTheDocument();

    await act(async () => resolvePlan({ ...samplePlan, reachableNodeCount: 2 }));
    expect(await screen.findByText('2 / 3')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate Storyboard Images' })).toBeEnabled());
  });

  it('plans again when the protagonist or their outfit changes', async () => {
    const { rerender } = render(
      <LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(1));

    rerender(
      <LoomProductionPanel loom={{ ...sampleLoom, protagonistCharacterId: 'character-2', updatedAt: '2026-01-01T00:01:00.000Z' }} episode={sampleEpisode} onSelectNode={vi.fn()} />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(2));

    rerender(
      <LoomProductionPanel
        loom={{ ...sampleLoom, protagonistCharacterId: 'character-2', protagonistWardrobeId: 'wardrobe-2', protagonistWardrobeLocked: true, updatedAt: '2026-01-01T00:02:00.000Z' }}
        episode={sampleEpisode}
        onSelectNode={vi.fn()}
      />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(3));
  });

  it('ignores a stale plan response after the producer changes episodes', async () => {
    let resolveFirst;
    let resolveSecond;
    planLoomEpisodeProduction
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const { rerender } = render(
      <LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledWith(
      'loom-1', 'ep-1', noChoice, { silent: true },
    ));

    rerender(
      <LoomProductionPanel
        loom={sampleLoom}
        episode={{ id: 'ep-2', title: 'Episode 2' }}
        onSelectNode={vi.fn()}
      />,
    );
    await waitFor(() => expect(planLoomEpisodeProduction).toHaveBeenCalledWith(
      'loom-1', 'ep-2', noChoice, { silent: true },
    ));
    await act(async () => resolveSecond({
      ...samplePlan,
      plannedAssets: [{
        id: 'asset-ep-2', nodeId: 'node-ep-2', nodeTitle: 'Episode 2 asset',
        type: 'image', status: 'ready', stageIndex: 0,
      }],
    }));
    expect(await screen.findByText('Episode 2 asset')).toBeInTheDocument();

    await act(async () => resolveFirst({
      ...samplePlan,
      plannedAssets: [{
        id: 'asset-ep-1', nodeId: 'node-ep-1', nodeTitle: 'Stale Episode 1 asset',
        type: 'image', status: 'ready', stageIndex: 0,
      }],
    }));
    expect(screen.queryByText('Stale Episode 1 asset')).not.toBeInTheDocument();
    expect(screen.getByText('Episode 2 asset')).toBeInTheDocument();
  });

  it.each(['failed', 'canceled'])('offers a fresh Start alongside Resume after a %s run', async status => {
    getLoomEpisodeProductionBatchStatus.mockResolvedValue({
      run: { id: 'batch-old', loomId: 'loom-1', episodeId: 'ep-1', status, revision: 1, summary: { total: 6, completed: 1 } },
    });
    render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onSelectNode={vi.fn()} />);
    const resume = await screen.findByText('Resume Batch Production');
    expect(resume.closest('button')).not.toBeDisabled();
    expect(screen.queryByText('Cancel Production Batch')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Generate Storyboard Images'));
    await waitFor(() => {
      expect(startLoomEpisodeProductionBatch).toHaveBeenCalledWith(
        'loom-1', 'ep-1', { ...noChoice, imageMode: 'local', assetTypes: ['image'] }, { silent: true },
      );
      expect(screen.getByText('Cancel Production Batch')).toBeInTheDocument();
    });
    expect(screen.queryByText('Resume Batch Production')).not.toBeInTheDocument();
  });

  it('disables both Start and Resume after a failed run while readiness blockers exist', async () => {
    getLoomEpisodeProductionBatchStatus.mockResolvedValue({
      run: { id: 'batch-old', loomId: 'loom-1', episodeId: 'ep-1', status: 'failed', revision: 1, summary: { total: 6, completed: 1 } },
    });
    render(
      <LoomProductionPanel
        loom={{ ...sampleLoom, episodes: [{ id: 'ep-1', number: 1 }] }}
        episode={{ ...sampleEpisode, nodes: [{ id: 'node-1' }] }}
        onSelectNode={vi.fn()}
      />,
    );
    expect((await screen.findByText('Resume Batch Production')).closest('button')).toBeDisabled();
    expect(screen.getByText('Generate Storyboard Images').closest('button')).toBeDisabled();
  });

  it('reattaches and applies scoped batch events, refreshing once per terminal attempt without polling', async () => {
    const run = { id: 'batch-live', loomId: 'loom-1', episodeId: 'ep-1', status: 'in_progress', revision: 1, attempt: 1, summary: { total: 6, completed: 1 } };
    getLoomEpisodeProductionBatchStatus.mockResolvedValue({ run });
    const onLoomUpdate = vi.fn();
    const panel = render(<LoomProductionPanel loom={sampleLoom} episode={sampleEpisode} onLoomUpdate={onLoomUpdate} />);
    await waitFor(() => expect(getLoomEpisodeProductionBatchStatus).toHaveBeenCalledTimes(1));
    const emit = payload => socket.on.mock.calls.filter(([name]) => name === 'fableloom:production:run').at(-1)[1](payload);
    await act(async () => {});
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    vi.useRealTimers();
    expect(getLoomEpisodeProductionBatchStatus).toHaveBeenCalledTimes(1);
    expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(1);
    await act(async () => emit({ ...run, episodeId: 'other', status: 'completed', revision: 2 }));
    expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(1);
    await act(async () => emit({ ...run, status: 'failed', error: 'Example render failed', revision: 2 }));
    expect(screen.getByText(/Example render failed/)).toBeInTheDocument();
    expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(2);
    await act(async () => emit({ ...run, status: 'failed', revision: 3 }));
    expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(2);
    await act(async () => emit({ ...run, attempt: 2, revision: 4 }));
    // The scenes on the page get the finished images and clips without a reload.
    const finished = { ...sampleLoom, name: 'With new clips' };
    getLoom.mockResolvedValue(finished);
    await act(async () => emit({ ...run, attempt: 2, revision: 5, status: 'completed' }));
    expect(planLoomEpisodeProduction).toHaveBeenCalledTimes(3);
    expect(onLoomUpdate).toHaveBeenLastCalledWith(finished);
    let resolveRead;
    getLoomEpisodeProductionBatchStatus
      .mockReturnValueOnce(new Promise(resolve => { resolveRead = resolve; }))
      .mockResolvedValue({ run: null });
    await act(async () => { socket.on.mock.calls.filter(([name]) => name === 'connect').at(-1)[1](); });
    panel.rerender(<LoomProductionPanel loom={sampleLoom} episode={{ id: 'ep-2' }} />);
    await act(async () => resolveRead({ run }));
    expect(screen.queryByRole('button', { name: 'Cancel Production Batch' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate Storyboard Images' })).toBeEnabled();
    expect(getLoomEpisodeProductionBatchStatus).toHaveBeenLastCalledWith('loom-1', 'ep-2', { silent: true });
  });

});
