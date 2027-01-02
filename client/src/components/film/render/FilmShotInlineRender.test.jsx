import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { photoStackLayouts } from '../../../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { MemoryRouter } from '../../../lib/router/index.js';
import FilmShotInlineRender from './FilmShotInlineRender.jsx';
import { FAL_IMAGE_MODEL_OPTIONS } from '../../../lib/imageGenBackends';
import { FFMPEG_MISSING_MESSAGE } from '../../../../../server/lib/ffmpeg/missing.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../../meatspace/post/RenderPracticeOffer.jsx';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
  getPostStats: vi.fn(() => Promise.resolve({ completedToday: true })),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

const mocks = vi.hoisted(() => ({
  previewFilmStills: vi.fn(),
  queueFilmStills: vi.fn(),
  getFilmClipProvenance: vi.fn(),
  previewFilmClips: vi.fn(),
  queueFilmClips: vi.fn(),
  createFilmFrameLoop: vi.fn(),
  setFilmEndFrameFromNextShot: vi.fn(),
  tradeFilmShotFrames: vi.fn(),
  getVideoGenModelContext: vi.fn(async () => ({
    usableBackends: ['grok', 'gemini', 'local', 'fal', 'reactor', 'google'],
    models: [{ id: 'text', name: 'Text only', supportedModes: ['text'] }, { id: 'local-video', name: 'Local clip', supportedModes: ['image'] }],
  })),
  toastSuccess: vi.fn(),
}));

vi.mock('../../../services/apiFilm', () => ({
  previewFilmStills: mocks.previewFilmStills,
  queueFilmStills: mocks.queueFilmStills,
  getFilmClipProvenance: mocks.getFilmClipProvenance,
  previewFilmClips: mocks.previewFilmClips,
  queueFilmClips: mocks.queueFilmClips,
  createFilmFrameLoop: mocks.createFilmFrameLoop,
  setFilmEndFrameFromNextShot: mocks.setFilmEndFrameFromNextShot,
  tradeFilmShotFrames: mocks.tradeFilmShotFrames,
}));
const collectPaidMediaJob = vi.hoisted(() => vi.fn(async (jobId) => ({ jobId })));
vi.mock('../../../services/apiMediaJobs.js', () => ({ collectPaidMediaJob }));
vi.mock('../../../services/apiImageVideo', () => ({
  getVideoGenModelContext: mocks.getVideoGenModelContext,
}));
vi.mock('../../../services/apiProductionRules', () => ({
  getProductionRules: vi.fn(async () => ({ rules: [] })),
}));
vi.mock('../../../hooks/useFalImageCatalog.js', () => ({
  useFalImageCatalog: () => ({ models: [], bundled: true, stale: true, truncated: false, refresh: () => Promise.resolve() }),
}));
vi.mock('../../imageGen/GalleryImagePicker.jsx', () => ({
  default: ({ open, onSelect }) => (open ? <button type="button" onClick={() => onSelect({ filename: 'gallery.png' })}>Gallery picture</button> : null),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: mocks.toastSuccess, error: vi.fn() } }));

const SHOT = {
  sceneId: 'shot-18',
  startSec: 0,
  endSec: 4,
  takes: [
    { filename: 'shot18.png', name: 'Frame 1', video: false, review: null },
    { filename: 'shot18.mp4', name: 'Clip 1', video: true, review: null },
  ],
};
const REVISION = { id: 'wr-draft-1', contentHash: 'a'.repeat(64) };

async function chooseRenderer(lane) {
  await screen.findByRole('option', { name: 'Grok' });
  await act(async () => { fireEvent.change(screen.getByLabelText('Render on'), { target: { value: lane } }); });
}

describe('FilmShotInlineRender', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.previewFilmStills.mockResolvedValue({
      mode: 'fal',
      model: 'flux-pro',
      estimateUsd: 0.04,
      shots: [{ shotId: 'shot-18', hasTake: true, prompt: 'Wide frame', sentPrompt: 'Wide frame', promptAdditions: [] }],
      skipped: [],
    });
    mocks.queueFilmStills.mockResolvedValue({ jobs: [{ jobId: 'still-1', shotId: 'shot-18' }] });
    mocks.previewFilmClips.mockResolvedValue({
      lane: 'fal',
      model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
      estimateUsd: 0.28,
      shots: [{ shotId: 'shot-18', hasClip: true, clipSec: 6, prompt: 'Slow push in', sentPrompt: 'Slow push in', promptAdditions: [] }],
      skipped: [],
    });
    mocks.queueFilmClips.mockResolvedValue({ jobs: [{ jobId: 'clip-1', shotId: 'shot-18' }] });
  });

  it('fetches a paid clip that never arrived without opening the form that pays (#26730)', async () => {
    const add = vi.fn();
    const failed = new Map([['shot-18', { jobId: 'paid', status: 'failed', error: 'timed out', collectable: true }]]);
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable clipJobs={{ rendering: new Set(), failed, add }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check again (no new charge)' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith([{ jobId: 'paid', shotId: 'shot-18' }]));
    expect(collectPaidMediaJob).toHaveBeenCalledExactlyOnceWith('paid', { silent: true });
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
  });

  it('refills the form of a failed clip with its own motion text, on a shot with a clip, and queues nothing (#28320)', async () => {
    const recipe = { lane: 'grok', model: null, startStill: 'shot18.png', motion: '  Move slowly.\n', houseRules: false };
    const clipJobs = { rendering: new Set(), failed: new Map([['shot-18', { jobId: 'own', status: 'failed', error: 'timed out', recipe }]]), add: vi.fn() };
    const view = shot => <FilmShotInlineRender workId="wr-1" shot={shot} revision={REVISION} stable take={SHOT.takes[1]} clipJobs={clipJobs} />;
    const { rerender } = render(view(SHOT));
    await screen.findByRole('option', { name: 'Grok' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit and retry' }));
    expect(screen.getByLabelText('Render on')).toHaveValue('grok');
    expect(screen.getByLabelText('Start frame')).toHaveValue('shot18.png');
    expect(screen.getByRole('textbox', { name: 'Motion for this render only' })).toHaveValue(recipe.motion);
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenLastCalledWith('wr-1',
      expect.objectContaining({ motionOverride: recipe.motion, houseRules: false, startStill: 'shot18.png' }), { silent: true }));
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();

    // The start still has left the shot: the text stays and a frame is asked for.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    rerender(view({ ...SHOT, takes: [{ filename: 'new.png', name: 'New frame', video: false }, SHOT.takes[1]] }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit and retry' }));
    expect(screen.getByRole('textbox', { name: 'Motion for this render only' })).toHaveValue(recipe.motion);
    expect(screen.getByLabelText('Start frame')).toHaveValue('');
    expect(screen.getByText('Choose an available frame to start this clip.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queue clip' })).toBeDisabled();
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
  });

  it('says a canceled clip and still were canceled, not that they failed', async () => {
    const canceled = { rendering: new Set(), failed: new Map([['shot-18', { jobId: 'stopped', status: 'canceled', error: null }]]), add: vi.fn() };
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable stillJobs={canceled} clipJobs={canceled} />);
    await screen.findByRole('option', { name: 'Grok' });
    expect(screen.getByText('Still canceled.')).toBeInTheDocument();
    expect(screen.getByText('Clip canceled.')).toBeInTheDocument();
    expect(screen.queryByText(/failed/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('previews and queues a single-shot still inline without leaving the Shot Studio', async () => {
    const addStill = vi.fn();
    render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={SHOT}
        revision={REVISION}
        stable
        stillJobs={{ rendering: new Set(), failed: new Map(), add: addStill }}
        clipJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    await waitFor(() => expect(mocks.previewFilmStills).toHaveBeenCalledWith(
      'wr-1',
      { draftVersionId: 'wr-draft-1', expectedContentHash: REVISION.contentHash, shotIds: ['shot-18'], expectedFinishingRevision: null },
      { silent: true },
    ));
    expect(await screen.findByText(/About \$0\.04/)).toBeInTheDocument();
    expect(screen.getByText('Another take')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Queue still' }));
    await waitFor(() => expect(mocks.queueFilmStills).toHaveBeenCalledTimes(1));
    expect(addStill).toHaveBeenCalledWith([{ jobId: 'still-1', shotId: 'shot-18' }]);
  });

  it('retries a failed still preview in place and re-enables Queue still on success', async () => {
    let resolveRetry;
    mocks.previewFilmStills
      .mockRejectedValueOnce(new Error('Still preview service unavailable'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={SHOT}
        revision={REVISION}
        stable
        stillJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
        clipJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    expect(await screen.findByText('Still preview service unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queue still' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
    await waitFor(() => expect(mocks.previewFilmStills).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Retry preview' })).toBeNull();
    expect(screen.getByText(/Preparing still prompt…/)).toBeInTheDocument();

    await act(async () => {
      resolveRetry({
        mode: 'fal',
        model: 'flux-pro',
        estimateUsd: 0.04,
        shots: [{ shotId: 'shot-18', hasTake: true, prompt: 'Wide frame', sentPrompt: 'Wide frame', promptAdditions: [] }],
        skipped: [],
      });
    });
    expect(await screen.findByText(/About \$0\.04/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queue still' })).toBeEnabled();
  });

  it('previews and queues another clip take inline once renderer and model are chosen', async () => {
    const addClip = vi.fn();
    render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={SHOT}
        revision={REVISION}
        stable
        stillJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
        clipJobs={{ rendering: new Set(), failed: new Map(), add: addClip }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    expect(screen.getByLabelText('Start frame')).toHaveValue('shot18.png');
    expect(mocks.previewFilmClips).not.toHaveBeenCalled();

    await chooseRenderer('fal');
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'fal-ai/minimax/hailuo-02/standard/image-to-video' } });

    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenCalledWith(
      'wr-1',
      expect.objectContaining({ shotIds: ['shot-18'], lane: 'fal', onlyApproved: false }),
      { silent: true },
    ));
    expect(await screen.findByText(/Queue 6 s clip/)).toBeInTheDocument();
    expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Queue clip' }));
    await waitFor(() => expect(mocks.queueFilmClips).toHaveBeenCalledTimes(1));
    expect(addClip).toHaveBeenCalledWith([{ jobId: 'clip-1', shotId: 'shot-18' }]);
  });

  it('lists only usable providers and local start-frame models, recovering from an unavailable catalog', async () => {
    mocks.getVideoGenModelContext.mockRejectedValueOnce(new Error('Catalog offline'));
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalog offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await chooseRenderer('local');
    expect(screen.getByRole('option', { name: /Gemini Omni/ })).toHaveValue('gemini');
    expect(screen.getByRole('option', { name: 'Google Veo' })).toHaveValue('google');
    expect(screen.queryByRole('option', { name: /Runway|Reactor|Text only/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'local-video' } });
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenCalledWith('wr-1',
      expect.objectContaining({ lane: 'local', model: 'local-video', startStill: 'shot18.png' }), { silent: true }));
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
  });

  it('starts with the selected frame and invalidates the quote on frame or renderer changes and accepts unknown price on Queue', async () => {
    const alternate = { filename: 'second.png', name: 'Alternate', src: '/data/images/second.png' };
    const shot = { ...SHOT, takes: [...SHOT.takes, alternate, { filename: 'bad.png', name: 'Bad', review: 'rejected' }] };
    mocks.previewFilmClips.mockImplementation(async (_work, { lane, startStill }) => ({
      lane, estimateUsd: null, shots: [{ shotId: 'shot-18', still: startStill, clipSec: lane === 'gemini' ? 10 : 6, prompt: 'Light', promptAdditions: [] }],
    }));
    render(<FilmShotInlineRender workId="wr-1" shot={shot} revision={REVISION} stable take={alternate} />);
    await chooseRenderer('grok');
    expect(screen.getByLabelText('Start frame')).toHaveValue('second.png');
    expect(screen.queryByRole('option', { name: 'Bad' })).toBeNull();
    const queue = screen.getByRole('button', { name: 'Queue clip' });
    expect(await screen.findByText(/Queueing accepts this render without a price estimate/)).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: /without a price estimate/ })).toBeNull();
    expect(queue).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: 'shot18.png' } });
    expect(queue).toBeDisabled();
    await waitFor(() => expect(queue).toBeEnabled());
    await chooseRenderer('gemini');
    expect(await screen.findByText(/Queue 10 s clip on Gemini/)).toBeInTheDocument();
    expect(queue).toBeEnabled();
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
    fireEvent.click(queue);
    await waitFor(() => expect(mocks.queueFilmClips).toHaveBeenCalledExactlyOnceWith('wr-1', {
      ...mocks.previewFilmClips.mock.calls.at(-1)[1], lane: 'gemini', startStill: 'shot18.png', acceptUnpriced: true,
    }, { silent: true }));
  });

  it('previews a clip-only motion override and queues it without saving the shot', async () => {
    const save = vi.fn();
    mocks.previewFilmClips.mockImplementation(async (_work, input) => ({
      lane: input.lane, estimateUsd: null, shots: [{ shotId: 'shot-18', clipSec: 6, prompt: input.motionOverride ?? 'Existing', sentPrompt: `${input.motionOverride ?? 'Existing'} Hold framing.`, promptAdditions: [{ id: 'camera', label: 'Camera', text: 'Hold framing.' }] }],
    }));
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable
      savedMotion={{ motionPrompt: 'Open the door' }} onSaveMotion={save} />);
    await chooseRenderer('grok');
    fireEvent.click(screen.getByRole('button', { name: 'Customize render prompt' }));
    const field = screen.getByRole('textbox', { name: 'Motion for this render only' });
    expect(field).toHaveValue('Open the door');
    const queue = screen.getByRole('button', { name: 'Queue clip' });
    fireEvent.change(field, { target: { value: ' ' } });
    expect(queue).toBeDisabled();
    fireEvent.change(field, { target: { value: 'The door closes.' } });
    expect(queue).toBeDisabled();
    await waitFor(() => expect(queue).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
    expect(mocks.previewFilmClips).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ motionOverride: 'The door closes.' }), { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('The door closes. Hold framing.')).toBeVisible();
    fireEvent.click(queue);
    await waitFor(() => expect(mocks.queueFilmClips).toHaveBeenCalledExactlyOnceWith('wr-1', {
      ...mocks.previewFilmClips.mock.calls.at(-1)[1], acceptUnpriced: true,
    }, { silent: true }));
    expect(save).not.toHaveBeenCalled();
  });

  it('opens the exact saved prompt and prepares an edited retry without queueing or changing the shot', async () => {
    const save = vi.fn();
    mocks.getFilmClipProvenance.mockResolvedValueOnce({ model: 'grok', custom: true, motion: 'Move slowly.', prompt: 'Move slowly.', sentPrompt: 'Move slowly. Camera locked.',
      retry: { lane: 'grok', model: null, startStill: 'shot18.png', motion: 'Move slowly.', houseRules: false, expectedContentHash: REVISION.contentHash, expectedFinishingRevision: null } });
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable take={SHOT.takes[1]} onSaveMotion={save} />);
    const disclosure = screen.getByText('Prompt used').closest('details');
    await act(async () => { disclosure.open = true; fireEvent(disclosure, new Event('toggle')); await new Promise(resolve => setTimeout(resolve)); });
    expect(await screen.findByText('Move slowly. Camera locked.')).toBeVisible();
    expect(screen.getByText('Custom motion for this render')).toBeVisible();
    expect(mocks.getFilmClipProvenance).toHaveBeenCalledExactlyOnceWith('wr-1', 'shot-18', 'shot18.mp4', { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Retry with edits' }));
    expect(screen.getByLabelText('Render on')).toHaveValue('grok');
    expect(screen.getByLabelText('Start frame')).toHaveValue('shot18.png');
    const motion = screen.getByRole('textbox', { name: 'Motion for this render only' });
    expect(motion).toHaveValue('Move slowly.');
    fireEvent.change(motion, { target: { value: 'Move quickly.' } });
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ motionOverride: 'Move quickly.', lane: 'grok', houseRules: false, startStill: 'shot18.png' }), { silent: true }));
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Queue clip' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Queue clip' }));
    await waitFor(() => expect(mocks.queueFilmClips).toHaveBeenCalledExactlyOnceWith('wr-1', expect.objectContaining({ motionOverride: 'Move quickly.', lane: 'grok', houseRules: false, startStill: 'shot18.png' }), { silent: true }));
    expect(save).not.toHaveBeenCalled();
  });

  it('does not offer a retry when the original motion is not known', async () => {
    mocks.getFilmClipProvenance.mockResolvedValueOnce({ model: 'grok', sentPrompt: 'Only assembled prompt', retry: null, retryBlocked: 'Original motion is missing.' });
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable take={SHOT.takes[1]} />);
    const disclosure = screen.getByText('Prompt used').closest('details');
    await act(async () => { disclosure.open = true; fireEvent(disclosure, new Event('toggle')); await new Promise(resolve => setTimeout(resolve)); });
    expect(await screen.findByText('Only assembled prompt')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry with edits' })).toBeNull();
    expect(screen.getByText('Original motion is missing.')).toBeVisible();
  });

  it('clears transient provenance errors and stale retry seeds on reopening or revision change', async () => {
    const seed = hash => ({ model: 'grok', motion: 'Move.', retry: { lane: 'grok', model: null, startStill: 'shot18.png', motion: 'Move.', houseRules: false, expectedContentHash: hash, expectedFinishingRevision: null } });
    let resolveOld;
    let resolveAnother;
    mocks.getFilmClipProvenance
      .mockRejectedValueOnce(new Error('Temporary failure'))
      .mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ ...seed('b'.repeat(64)), sentPrompt: 'Current prompt.' })
      .mockReturnValueOnce(new Promise(resolve => { resolveAnother = resolve; }));
    const view = hash => <FilmShotInlineRender workId="wr-1" shot={SHOT} revision={{ ...REVISION, contentHash: hash }} stable take={SHOT.takes[1]} />;
    const { rerender } = render(view(REVISION.contentHash));
    const disclosure = screen.getByText('Prompt used').closest('details');
    const toggle = async open => act(async () => { disclosure.open = open; fireEvent(disclosure, new Event('toggle')); await new Promise(resolve => setTimeout(resolve)); });
    await toggle(true);
    expect(await screen.findByText('Temporary failure')).toBeVisible();
    await toggle(false);
    await toggle(true);
    expect(screen.getByText('Reading saved render…')).toBeVisible();
    expect(screen.queryByText('Temporary failure')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry with edits' })).toBeNull();

    rerender(view('b'.repeat(64)));
    expect(await screen.findByText('Current prompt.')).toBeVisible();
    await act(async () => resolveOld({ ...seed(REVISION.contentHash), sentPrompt: 'Stale prompt.' }));
    expect(screen.queryByText('Stale prompt.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry with edits' })).toBeEnabled();

    await toggle(false);
    await toggle(true);
    expect(screen.getByText('Reading saved render…')).toBeVisible();
    expect(screen.queryByText('Current prompt.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry with edits' })).toBeNull();
    await act(async () => resolveAnother({ sentPrompt: 'Current history.', retry: null, retryBlocked: 'Original frame gone.' }));
    expect(screen.getByText('Original frame gone.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry with edits' })).toBeNull();
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
  });

  it('edits motion for a second frame in place and waits for the saved finishing before re-quoting', async () => {
    const frame = { filename: 'other.png', name: 'Second frame', src: '/data/images/other.png' };
    const shot = { ...SHOT, takes: [...SHOT.takes, frame] };
    const save = vi.fn();
    const view = (revision, blocked) => <FilmShotInlineRender workId="wr-1" shot={shot} stable take={frame}
      revision={{ ...REVISION, finishing: { revision } }} blocked={blocked}
      savedMotion={{ motionPrompt: 'Open the door' }} onSaveMotion={save} />;
    const { rerender } = render(view('one'));
    await chooseRenderer('grok');
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit motion' }));
    const motion = screen.getByRole('textbox', { name: 'Motion from this frame' });
    expect(motion).toHaveValue('Open the door');
    fireEvent.change(motion, { target: { value: 'x'.repeat(4001) } });
    expect(screen.getByRole('button', { name: 'Save motion' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queue clip' })).toBeDisabled();
    fireEvent.change(motion, { target: { value: 'The door closes.' } });
    save.mockImplementationOnce(() => rerender(view('one', 'Saving shot settings…')));
    fireEvent.click(screen.getByRole('button', { name: 'Save motion' }));
    expect(save).toHaveBeenCalledExactlyOnceWith({ motionMode: true, motionPrompt: 'The door closes.' });
    expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
    rerender(view('two'));
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenLastCalledWith('wr-1',
      expect.objectContaining({ startStill: 'other.png', lane: 'grok', expectedFinishingRevision: 'two' }), { silent: true }));
    expect(mocks.queueFilmClips).not.toHaveBeenCalled();
  });

  it('never silently starts from a different take when looking at a local image or after a failed capture', async () => {
    const view = take => <FilmShotInlineRender workId="wr-1" shot={SHOT} stable revision={REVISION}
      take={take} videoRef={{ current: null }} onKeep={vi.fn()} />;
    const { rerender } = render(view({ file: new File([], 'local.png'), video: false }));
    await chooseRenderer('grok');
    expect(screen.getByLabelText('Start frame')).toHaveValue('');
    expect(mocks.previewFilmClips).not.toHaveBeenCalled();
    rerender(view(SHOT.takes[1]));
    const queue = screen.getByRole('button', { name: 'Queue clip' });
    await waitFor(() => expect(queue).toBeEnabled());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use current frame' })); });
    expect(screen.getByLabelText('Start frame')).toHaveValue('');
    expect(queue).toBeDisabled();
  });

  it('links a clip that failed for lack of ffmpeg to Settings → Software', async () => {
    const failed = new Map([['shot-18', { status: 'failed', error: FFMPEG_MISSING_MESSAGE }]]);
    render(
      <FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable clipJobs={{ rendering: new Set(), failed, add: vi.fn() }} />,
      { wrapper: MemoryRouter },
    );
    await screen.findByRole('option', { name: 'Grok' });
    expect(screen.getByRole('link', { name: 'Open Settings → Software' })).toHaveAttribute('href', '/settings/software');
  });

  it('blocks rendering when the draft has unsaved changes or the shot lacks a still for clips', async () => {
    const { rerender } = render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={SHOT}
        revision={REVISION}
        stable
        blocked="Save the script before rendering takes."
      />,
    );
    await screen.findByRole('option', { name: 'Grok' });
    expect(screen.getByRole('button', { name: 'Render new still' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    expect(screen.getByRole('button', { name: 'Queue clip' })).toBeDisabled();
    expect(mocks.previewFilmClips).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    rerender(
      <FilmShotInlineRender
        workId="wr-1"
        shot={{ ...SHOT, takes: [] }}
        revision={REVISION}
        stable
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    expect(screen.getByText(/Render or attach a still take for this shot first/)).toBeInTheDocument();
  });

  it('shows plain-language copy and a Name this shot button when unstable, unlocking render actions after promotion', async () => {
    const provisionalShot = { ...SHOT, sceneId: 'auto-1', estimated: true };
    const onPromoteShot = vi.fn();
    const onOpenScript = vi.fn();
    const { rerender } = render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={provisionalShot}
        revision={REVISION}
        stable={false}
        onPromoteShot={onPromoteShot}
        onOpenScript={onOpenScript}
      />,
    );
    await screen.findByRole('option', { name: 'Grok' });
    expect(screen.getByText('Name this shot before rendering takes.')).toBeInTheDocument();
    expect(screen.queryByText(/\[\[SHOT/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Render new still' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Make GIF loop' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).toHaveBeenCalledExactlyOnceWith('auto-1');

    rerender(
      <FilmShotInlineRender
        workId="wr-1"
        shot={{ ...provisionalShot, sceneId: 'shot-1', estimated: false }}
        revision={REVISION}
        stable
        onPromoteShot={null}
        onOpenScript={onOpenScript}
      />,
    );
    expect(screen.getByRole('button', { name: 'Render new still' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Make GIF loop' })).toBeEnabled();

    rerender(
      <FilmShotInlineRender
        workId="wr-1"
        shot={provisionalShot}
        revision={REVISION}
        stable={false}
        onPromoteShot={null}
        onOpenScript={onOpenScript}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open in Script' }));
    expect(onOpenScript).toHaveBeenCalledExactlyOnceWith('auto-1');
  });

  it('debounces rapid custom motion typing, retains preview and price while refreshing, and disables Queue clip until fresh quote arrives', async () => {
    vi.useFakeTimers();
    try {
      let resolveRefresh;
      mocks.previewFilmClips
        .mockResolvedValueOnce({
          lane: 'fal',
          model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
          estimateUsd: 0.28,
          shots: [{ shotId: 'shot-18', clipSec: 6, prompt: 'Open the door', sentPrompt: 'Open the door. Hold.', promptAdditions: [{ id: 'cam', label: 'Camera', text: 'Hold.' }] }],
          skipped: [],
        })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));

      render(
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          savedMotion={{ motionPrompt: 'Open the door' }}
        />,
      );

      await act(async () => { await Promise.resolve(); });
      fireEvent.change(screen.getByLabelText('Render on'), { target: { value: 'fal' } });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'fal-ai/minimax/hailuo-02/standard/image-to-video' } });
      await act(async () => { vi.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });

      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      const queue = screen.getByRole('button', { name: 'Queue clip' });
      expect(queue).toBeEnabled();

      fireEvent.click(screen.getByRole('button', { name: 'Customize render prompt' }));
      const field = screen.getByRole('textbox', { name: 'Motion for this render only' });

      // Rapidly type 10 characters: no preview request fires during typing, no busy announcement flashes,
      // and the prior preview and price stay mounted while Queue clip is disabled.
      for (const suffix of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']) {
        fireEvent.change(field, { target: { value: `Push in ${suffix}` } });
        await act(async () => { vi.advanceTimersByTime(50); });
      }
      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Preparing clip…/)).toBeNull();
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show full prompt' })).toBeInTheDocument();
      expect(queue).toBeDisabled();

      // After the 500 ms pause, exactly one preview request fires while retained preview and price stay visible.
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(2);
      expect(mocks.previewFilmClips).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ motionOverride: 'Push in 0' }), { silent: true });
      expect(screen.getByText(/Preparing clip…/)).toBeInTheDocument();
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      expect(queue).toBeDisabled();

      // Once the refreshed quote arrives, Queue clip re-enables with the updated price.
      await act(async () => {
        resolveRefresh({
          lane: 'fal',
          model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
          estimateUsd: 0.42,
          shots: [{ shotId: 'shot-18', clipSec: 8, prompt: 'Push in 0', sentPrompt: 'Push in 0. Hold.', promptAdditions: [{ id: 'cam', label: 'Camera', text: 'Hold.' }] }],
          skipped: [],
        });
        await Promise.resolve();
      });
      expect(screen.queryByText(/Preparing clip…/)).toBeNull();
      expect(screen.getByText(/About \$0\.42/)).toBeInTheDocument();
      expect(queue).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Queue clip disabled through debounce and refresh when returning to the prior prompt (A→B→A) while retaining display preview', async () => {
    vi.useFakeTimers();
    try {
      let resolveRefresh;
      mocks.previewFilmClips
        .mockResolvedValueOnce({
          lane: 'fal',
          model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
          estimateUsd: 0.28,
          shots: [{ shotId: 'shot-18', clipSec: 6, prompt: 'Open the door', sentPrompt: 'Open the door. Hold.', promptAdditions: [{ id: 'cam', label: 'Camera', text: 'Hold.' }] }],
          skipped: [],
        })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));

      render(
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          savedMotion={{ motionPrompt: 'Open the door' }}
        />,
      );

      await act(async () => { await Promise.resolve(); });
      fireEvent.change(screen.getByLabelText('Render on'), { target: { value: 'fal' } });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'fal-ai/minimax/hailuo-02/standard/image-to-video' } });
      await act(async () => { vi.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });

      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      const queue = screen.getByRole('button', { name: 'Queue clip' });
      expect(queue).toBeEnabled();

      // A → B → A: click Customize render prompt, then immediately Use shot prompt.
      fireEvent.click(screen.getByRole('button', { name: 'Customize render prompt' }));
      expect(queue).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Use shot prompt' }));

      // Before any new preview arrives, Queue clip must remain disabled while old preview stays visible for display only.
      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
      expect(queue).toBeDisabled();
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show full prompt' })).toBeInTheDocument();

      // Still disabled during the debounce window and while the fresh preview request is in flight.
      await act(async () => { vi.advanceTimersByTime(499); });
      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1);
      expect(queue).toBeDisabled();
      expect(screen.queryByText(/Preparing clip…/)).toBeNull();

      await act(async () => { vi.advanceTimersByTime(1); });
      expect(mocks.previewFilmClips).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Preparing clip…/)).toBeInTheDocument();
      expect(screen.getByText(/About \$0\.28/)).toBeInTheDocument();
      expect(queue).toBeDisabled();

      // Re-enables only after the fresh confirmation arrives.
      await act(async () => {
        resolveRefresh({
          lane: 'fal',
          model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
          estimateUsd: 0.31,
          shots: [{ shotId: 'shot-18', clipSec: 6, prompt: 'Open the door', sentPrompt: 'Open the door. Hold.', promptAdditions: [{ id: 'cam', label: 'Camera', text: 'Hold.' }] }],
          skipped: [],
        });
        await Promise.resolve();
      });
      expect(screen.queryByText(/Preparing clip…/)).toBeNull();
      expect(screen.getByText(/About \$0\.31/)).toBeInTheDocument();
      expect(queue).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows an inline notice when custom motion is cleared to blank or whitespace and clears it on text or Use shot prompt', async () => {
    render(
      <FilmShotInlineRender
        workId="wr-1"
        shot={SHOT}
        revision={REVISION}
        stable
        savedMotion={{ motionPrompt: 'Open the door' }}
      />,
    );
    await chooseRenderer('grok');
    fireEvent.click(screen.getByRole('button', { name: 'Customize render prompt' }));
    const field = screen.getByRole('textbox', { name: 'Motion for this render only' });

    fireEvent.change(field, { target: { value: '   ' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/Custom motion cannot be empty/);
    expect(screen.getByRole('button', { name: 'Queue clip' })).toBeDisabled();

    fireEvent.change(field, { target: { value: 'Slow pan left' } });
    expect(screen.queryByText(/Custom motion cannot be empty/)).toBeNull();

    fireEvent.change(field, { target: { value: '' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/Custom motion cannot be empty/);

    fireEvent.click(screen.getByRole('button', { name: 'Use shot prompt' }));
    expect(screen.queryByText(/Custom motion cannot be empty/)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Motion for this render only' })).toBeNull();
  });

  it('retries failed provenance reads inline without closing details and formats non-Grok renderer names', async () => {
    mocks.getFilmClipProvenance
      .mockRejectedValueOnce(new Error('Provenance temporarily unavailable'))
      .mockResolvedValueOnce({
        model: 'google:veo-3.1-generate-001',
        motion: 'Slow dolly.',
        sentPrompt: 'Slow dolly.',
        retry: null,
        retryBlocked: 'Frame changed.',
      });

    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable take={SHOT.takes[1]} />);
    const disclosure = screen.getByText('Prompt used').closest('details');
    await act(async () => { disclosure.open = true; fireEvent(disclosure, new Event('toggle')); await new Promise(resolve => setTimeout(resolve)); });

    expect(await screen.findByRole('alert')).toHaveTextContent('Provenance temporarily unavailable');
    expect(disclosure.open).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(disclosure.open).toBe(true);
    const renderer = await screen.findByText('Renderer: Google Veo · Veo 3.1');
    expect(renderer).toHaveAttribute('title', 'google:veo-3.1-generate-001');
    expect(mocks.getFilmClipProvenance).toHaveBeenCalledTimes(2);
  });
});

describe('FilmShotInlineRender retimed shot', () => {
  it('says beside the length why a retimed shot needs more than its own length', async () => {
    mocks.previewFilmClips.mockResolvedValue({
      lane: 'grok', model: null, estimateUsd: null, skipped: [],
      shots: [{ shotId: 'shot-18', clipSec: 10, lengthReason: 'this shot plays at 2x', prompt: 'Push', sentPrompt: 'Push', promptAdditions: [] }],
    });
    render(<FilmShotInlineRender workId="wr-1" shot={SHOT} revision={REVISION} stable />);
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    expect(await screen.findByText(/Queue 10 s clip, because this shot plays at 2x, on/)).toBeInTheDocument();
  });
});

describe('FilmShotInlineRender after a finishing save', () => {
  it('asks for a fresh preview, so the shown length and price are the ones queued', async () => {
    mocks.previewFilmClips.mockClear().mockResolvedValue({ lane: 'grok', model: null, estimateUsd: null, shots: [], skipped: [] });
    const view = (finishing) => <FilmShotInlineRender workId="wr-1" shot={SHOT} revision={{ ...REVISION, finishing }} stable />;
    const { rerender } = render(view({ revision: 1 }));
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenCalledTimes(1));
    rerender(view({ revision: 2 }));
    await waitFor(() => expect(mocks.previewFilmClips).toHaveBeenCalledTimes(2));
  });
});

describe('A shot\'s own references, end frame and loop', () => {
  const ENTRY_SHOT = {
    ...SHOT,
    takes: [
      { filename: 'open.png', src: '/data/images/open.png', name: 'Opening', video: false, review: null },
      { filename: 'close.png', src: '/data/images/close.png', name: 'Closing', video: false, review: null },
      { filename: 'old.png', src: '/data/images/old.png', name: 'Old', video: false, review: 'rejected' },
    ],
  };
  const SHEET = { filename: 'keeper-sheet.png', name: 'Keeper', role: 'character' };
  const LAMP = { filename: 'lamp-prop.png', name: 'Lamp', role: 'prop' };
  const CAST = { status: 'ready', references: [SHEET, LAMP] };
  const still = (over) => ({ shotId: 'shot-18', prompt: 'Wide', sentPrompt: 'Wide', promptAdditions: [], references: [{ name: 'Keeper', filename: SHEET.filename }], skippedReferences: [], ...over });
  const show = async (props) => {
    const onPatch = vi.fn();
    const onOpen = vi.fn();
    render(<MemoryRouter><FilmShotInlineRender workId="wr-1" shot={ENTRY_SHOT} revision={REVISION} stable cast={CAST} onPatch={onPatch} onOpen={onOpen} {...props} /></MemoryRouter>);
    await act(async () => {});
    return { onPatch, onOpen };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.previewFilmStills.mockResolvedValue({ mode: 'codex', model: null, estimateUsd: null, shots: [still()], skipped: [] });
    mocks.queueFilmStills.mockResolvedValue({ jobs: [{ jobId: 'end-1', shotId: 'shot-18' }] });
    mocks.previewFilmClips.mockResolvedValue({ lane: 'grok', estimateUsd: null, skipped: [], shots: [{
      shotId: 'shot-18', clipSec: 6, prompt: 'Push in', sentPrompt: 'Push in', promptAdditions: [],
      skippedReferences: [{ ...LAMP, reason: 'unsupported' }], endFrameSkipped: 'This renderer takes no end frame', startFrameGuides: true,
    }] });
  });

  it('adds a cast picture to the automatic frame references, drops one, and goes back to auto', async () => {
    const { onPatch, onOpen } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    expect(onOpen).toHaveBeenCalled();
    const remove = await screen.findByRole('button', { name: 'Remove reference Keeper' });
    expect(screen.getByText('Auto: cast named in this shot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lamp' }));
    expect(onPatch).toHaveBeenLastCalledWith({ frameReferences: [SHEET, LAMP] });
    fireEvent.click(remove);
    expect(onPatch).toHaveBeenLastCalledWith({ frameReferences: [] });
    fireEvent.click(screen.getByRole('button', { name: 'From gallery' }));
    fireEvent.click(screen.getByRole('button', { name: 'Gallery picture' }));
    expect(onPatch).toHaveBeenLastCalledWith({ frameReferences: [SHEET, { filename: 'gallery.png', name: 'gallery.png' }] });
  });

  it('shows saved picks instead of the automatic ones and can clear them', async () => {
    const { onPatch } = await show({ entry: { frameReferences: [LAMP] } });
    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    expect(await screen.findByRole('button', { name: 'Remove reference Lamp' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove reference Keeper' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to auto' }));
    expect(onPatch).toHaveBeenCalledWith({ frameReferences: null });
  });

  it('saves an end frame prompt, then renders the end frame from the saved one', async () => {
    const { onPatch } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    fireEvent.click(screen.getByRole('button', { name: 'End frame' }));
    await act(async () => {});
    const prompt = screen.getByLabelText('What the end frame shows');
    expect(screen.getByRole('button', { name: 'Queue end frame' })).toBeDisabled();
    fireEvent.change(prompt, { target: { value: 'The lamp is dark.' } });
    fireEvent.blur(prompt);
    expect(onPatch).toHaveBeenCalledWith({ endFramePrompt: 'The lamp is dark.' });
  });

  it('queues the end frame alone', async () => {
    await show({ entry: { endFramePrompt: 'The lamp is dark.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    fireEvent.click(screen.getByRole('button', { name: 'End frame' }));
    const queue = screen.getByRole('button', { name: 'Queue end frame' });
    await waitFor(() => expect(queue).toBeEnabled());
    fireEvent.click(queue);
    await waitFor(() => expect(mocks.queueFilmStills).toHaveBeenCalledWith('wr-1', expect.objectContaining({ frame: 'end', shotIds: ['shot-18'] }), { silent: true }));
  });

  it('previews again when the shot settings are saved, and keeps the picked renderer while they save', async () => {
    const props = { workId: 'wr-1', shot: ENTRY_SHOT, stable: true, cast: CAST, onPatch: vi.fn() };
    const saved = (revision) => ({ ...REVISION, finishing: { revision } });
    const { rerender } = render(<FilmShotInlineRender {...props} revision={saved(1)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Render new still' }));
    const model = FAL_IMAGE_MODEL_OPTIONS[0].id;
    fireEvent.change(screen.getByLabelText('Renderer'), { target: { value: 'fal' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: model } });
    await waitFor(() => expect(mocks.previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ mode: 'fal' }), { silent: true }));
    const before = mocks.previewFilmStills.mock.calls.length;
    rerender(<FilmShotInlineRender {...props} revision={saved(1)} blocked="Saving shot settings…" />);
    expect(screen.getByRole('button', { name: 'Queue still' })).toBeDisabled();
    rerender(<FilmShotInlineRender {...props} revision={saved(2)} />);
    await waitFor(() => expect(mocks.previewFilmStills.mock.calls.length).toBeGreaterThan(before));
    expect(mocks.previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ mode: 'fal', model }), { silent: true });
  });

  it('edits the take on screen beside the render buttons, once the draft is saved', async () => {
    const onEdit = vi.fn();
    await show({ take: { filename: 'door.mp4', video: true }, onEdit });
    fireEvent.click(screen.getByRole('button', { name: 'Edit this clip' }));
    expect(onEdit).toHaveBeenCalledOnce();
    cleanup();
    await show({ take: { filename: 'open.png' }, onEdit, editBlocked: 'Save the script before editing a take.' });
    expect(screen.getByRole('button', { name: 'Edit this still' })).toBeDisabled();
    cleanup();
    await show({ take: { filename: 'open.png' } });
    expect(screen.queryByRole('button', { name: /^Edit this/ })).toBeNull();
  });

  it('sets the clip\'s end frame and references, and says what the renderer leaves out', async () => {
    const { onPatch } = await show({ entry: { endFrame: 'close.png', clipReferences: [LAMP] } });
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    const end = screen.getByLabelText('End frame');
    expect(end).toHaveValue('close.png');
    expect([...end.options].map((option) => option.textContent)).toEqual(['None', 'Opening', 'Closing']);
    await chooseRenderer('grok');
    expect(await screen.findByText('Renders without the end frame. This renderer takes no end frame.')).toBeInTheDocument();
    expect(screen.getByText('Lamp · not sent')).toBeInTheDocument();
    expect(screen.getByText(/uses the start frame as a guide/)).toBeInTheDocument();
    fireEvent.change(end, { target: { value: '' } });
    expect(onPatch).toHaveBeenLastCalledWith({ endFrame: null });
    fireEvent.click(screen.getByRole('button', { name: 'Remove reference Lamp' }));
    expect(onPatch).toHaveBeenLastCalledWith({ clipReferences: [] });
  });

  const rehearsal = { filename: 'layout.png', src: '/data/images/layout.png', name: '3D rehearsal 1', video: false, review: 'rejected', rehearsal: true };

  it('starts from nothing while a 3D rehearsal is the only picture, until it is picked (#28668)', async () => {
    mocks.previewFilmClips.mockClear();
    await show({ shot: { ...ENTRY_SHOT, takes: [rehearsal] }, take: rehearsal });
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    const start = screen.getByLabelText('Start frame');
    expect(start).toHaveValue('');
    expect(screen.getByText('Choose an available frame to start this clip.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queue clip' })).toBeDisabled();
    expect(mocks.previewFilmClips).not.toHaveBeenCalled();
    fireEvent.change(start, { target: { value: 'layout.png' } });
    await waitFor(() => expect(mocks.previewFilmClips.mock.calls.at(-1)?.[1]).toMatchObject({ startStill: 'layout.png' }));
  });

  it('starts from the still of the shot, not from the 3D rehearsal on screen, and joins only that still (#28668)', async () => {
    await show({ shot: { ...ENTRY_SHOT, takes: [...ENTRY_SHOT.takes, rehearsal] }, take: rehearsal, entry: { endFrame: 'close.png' }, onSaved: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    const joins = () => ['End frame from next shot', 'Trade start and end'].map((name) => screen.getByRole('button', { name }));
    expect(screen.getByLabelText('Start frame')).toHaveValue('open.png');
    for (const join of joins()) expect(join).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: 'layout.png' } });
    for (const join of joins()) {
      expect(join).toBeDisabled();
      expect(join).toHaveAttribute('title', 'A 3D layout cannot be traded or joined. Choose a still first.');
    }
  });

  it('lists a 3D rehearsal first as a start frame, but only starts from it when it is picked, and never ends on it (#28668)', async () => {
    await show({ shot: { ...ENTRY_SHOT, takes: [...ENTRY_SHOT.takes, rehearsal] } });
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    const names = (label) => [...screen.getByLabelText(label).options].map((option) => option.textContent);
    expect(names('Start frame')).toEqual(['3D rehearsal 1', 'Opening', 'Closing']);
    expect(names('End frame')).toEqual(['None', 'Opening', 'Closing']);
    expect(screen.getByLabelText('Start frame')).toHaveValue('open.png');
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: 'layout.png' } });
    await waitFor(() => expect(mocks.previewFilmClips.mock.calls.at(-1)[1]).toMatchObject({ startStill: 'layout.png', onlyApproved: false }));
  });

  it('makes a loop from the usable stills and saved pictures in order and hands back the saved script', async () => {
    const work = { id: 'wr-1' };
    mocks.createFilmFrameLoop.mockResolvedValue({ filename: 'loop.mp4', seconds: 4, work });
    const onSaved = vi.fn();
    await show({ onSaved });
    fireEvent.click(screen.getByRole('button', { name: 'Make GIF loop' }));
    expect(screen.queryByText(/Old/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo 1' }));
    expect(screen.getByRole('button', { name: 'Make loop' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add Opening' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add existing photo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Gallery picture' }));
    fireEvent.change(screen.getByLabelText('Photo interval'), { target: { value: '6' } });
    fireEvent.click(screen.getByLabelText('Back and forth'));
    fireEvent.click(screen.getByRole('button', { name: 'Make loop' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(work, { id: REVISION.id, contentHash: REVISION.contentHash }));
    expect(mocks.createFilmFrameLoop).toHaveBeenCalledWith('wr-1', 'shot-18', {
      draftVersionId: REVISION.id, expectedContentHash: REVISION.contentHash, frames: ['close.png', 'open.png', 'gallery.png'], holdSec: 0.25, pingPong: true,
    }, { silent: true });
  });

  it('sends the overlap and layouts of a photo stack with the loop', async () => {
    mocks.createFilmFrameLoop.mockResolvedValue({ filename: 'loop.mp4', seconds: 4, work: {} });
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Make GIF loop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Photo stack layout' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout of photo 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Full frame' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make loop' }));
    await waitFor(() => expect(mocks.createFilmFrameLoop).toHaveBeenCalledWith('wr-1', 'shot-18', expect.objectContaining({
      overlapFrames: 8, layouts: [null, photoStackLayouts(2)[1]],
    }), { silent: true }));
  });

  it('says when a loop would run too long or stack too many pictures, before it is made', async () => {
    await show({ shot: { ...ENTRY_SHOT, endSec: 60 } });
    fireEvent.click(screen.getByRole('button', { name: 'Make GIF loop' }));
    expect(screen.getByRole('button', { name: 'Make loop' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Photo stack layout' }));
    expect(screen.getByText(/changes pictures too often/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make loop' })).toBeDisabled();
    cleanup();
    await show({ shot: { ...ENTRY_SHOT, endSec: 70 }, entry: { speedFps: 24 } });
    fireEvent.click(screen.getByRole('button', { name: 'Make GIF loop' }));
    expect(screen.getByText('This loop would run 140 s. It can be up to 120 s.')).toBeInTheDocument();
  });

  it('asks for a second picture before a loop', async () => {
    await show({ shot: SHOT });
    fireEvent.click(screen.getByRole('button', { name: 'Make GIF loop' }));
    expect(screen.getByText('A loop needs two pictures.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make loop' })).toBeDisabled();
  });
});

describe('FilmShotInlineRender frame joins (#27770)', () => {
  it('sends the frames on screen, adopts the saved shot settings, and saves layout only with the shot', async () => {
    const end = { filename: 'end.png', name: 'Ending', src: '/data/images/end.png' };
    const shot = { ...SHOT, takes: [...SHOT.takes, end] };
    const work = { id: 'wr-1' };
    mocks.setFilmEndFrameFromNextShot.mockResolvedValue({ filename: 'next.png', work });
    mocks.tradeFilmShotFrames.mockResolvedValue({ filename: 'end.png', work });
    mocks.previewFilmClips.mockResolvedValue({
      lane: 'grok', model: null, estimateUsd: null, skipped: [],
      shots: [{ shotId: 'shot-18', clipSec: 6, prompt: 'Push', sentPrompt: 'Push', promptAdditions: [], layoutSkipped: 'Grok needs a clip reference to use the start frame for layout only' }],
    });
    const onSaved = vi.fn();
    const onPatch = vi.fn();
    const view = (entry) => (
      <MemoryRouter>
        <FilmShotInlineRender workId="wr-1" shot={shot} revision={{ ...REVISION, finishing: { revision: 'f1' } }} stable
          entry={entry} onPatch={onPatch} onSaved={onSaved} />
      </MemoryRouter>
    );
    const { rerender } = render(view({ endFrame: 'end.png' }));
    fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
    await chooseRenderer('grok');
    const base = { id: REVISION.id, contentHash: REVISION.contentHash };
    const seen = { draftVersionId: REVISION.id, expectedContentHash: REVISION.contentHash, expectedFinishingRevision: 'f1' };

    fireEvent.click(screen.getByRole('button', { name: 'End frame from next shot' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(work, base, { finishing: true }));
    expect(mocks.setFilmEndFrameFromNextShot).toHaveBeenCalledExactlyOnceWith('wr-1', 'shot-18', seen, { silent: true });

    fireEvent.click(await screen.findByRole('button', { name: 'Trade start and end' }));
    await waitFor(() => expect(mocks.tradeFilmShotFrames).toHaveBeenCalledExactlyOnceWith('wr-1', 'shot-18', { ...seen, startStill: 'shot18.png' }, { silent: true }));
    // The old end frame is now the one the clip starts from.
    await waitFor(() => expect(screen.getByLabelText('Start frame')).toHaveValue('end.png'));

    fireEvent.click(screen.getByLabelText(/Start frame for layout only/));
    expect(onPatch).toHaveBeenCalledWith({ startFrameLayout: true });
    rerender(view({ endFrame: 'end.png', startFrameLayout: true }));
    expect(screen.getByLabelText(/Start frame for layout only/)).toBeChecked();
    expect(await screen.findByText(/The clip starts on the start frame\. Grok needs a clip reference/)).toBeInTheDocument();
  });
});

describe('FilmShotInlineRender — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows RenderPracticeOffer while a still or clip is rendering inline and hides it when finished', async () => {
    const view = render(
      <MemoryRouter>
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          stillJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
          clipJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    view.rerender(
      <MemoryRouter>
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          stillJobs={{ rendering: new Set([SHOT.sceneId]), failed: new Map(), add: vi.fn() }}
          clipJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    view.rerender(
      <MemoryRouter>
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          stillJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
          clipJobs={{ rendering: new Set([SHOT.sceneId]), failed: new Map(), add: vi.fn() }}
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();

    view.rerender(
      <MemoryRouter>
        <FilmShotInlineRender
          workId="wr-1"
          shot={SHOT}
          revision={REVISION}
          stable
          stillJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
          clipJobs={{ rendering: new Set(), failed: new Map(), add: vi.fn() }}
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
