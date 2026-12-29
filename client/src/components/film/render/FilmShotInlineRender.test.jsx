import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import FilmShotInlineRender from './FilmShotInlineRender.jsx';
import { FFMPEG_MISSING_MESSAGE } from '../../../../../server/lib/ffmpeg/missing.js';

const mocks = vi.hoisted(() => ({
  previewFilmStills: vi.fn(),
  queueFilmStills: vi.fn(),
  previewFilmClips: vi.fn(),
  queueFilmClips: vi.fn(),
  getVideoGenModelContext: vi.fn(async () => ({
    usableBackends: ['grok', 'gemini', 'local', 'fal', 'reactor', 'google'],
    models: [{ id: 'text', name: 'Text only', supportedModes: ['text'] }, { id: 'local-video', name: 'Local clip', supportedModes: ['image'] }],
  })),
  toastSuccess: vi.fn(),
}));

vi.mock('../../../services/apiFilm', () => ({
  previewFilmStills: mocks.previewFilmStills,
  queueFilmStills: mocks.queueFilmStills,
  previewFilmClips: mocks.previewFilmClips,
  queueFilmClips: mocks.queueFilmClips,
}));
const collectPaidMediaJob = vi.hoisted(() => vi.fn(async (jobId) => ({ jobId })));
vi.mock('../../../services/apiMediaJobs.js', () => ({ collectPaidMediaJob }));
vi.mock('../../../services/apiImageVideo', () => ({
  getVideoGenModelContext: mocks.getVideoGenModelContext,
}));
vi.mock('../../imageGen/RecordRenderPinRow', () => ({
  default: ({ onChange }) => (
    <button type="button" onClick={() => onChange({ imageMode: 'fal', imageModelId: 'flux-pro' })}>
      Pick fal still
    </button>
  ),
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
      { draftVersionId: 'wr-draft-1', expectedContentHash: REVISION.contentHash, shotIds: ['shot-18'] },
      { silent: true },
    ));
    expect(await screen.findByText(/About \$0\.04/)).toBeInTheDocument();
    expect(screen.getByText('Another take')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Queue still' }));
    await waitFor(() => expect(mocks.queueFilmStills).toHaveBeenCalledTimes(1));
    expect(addStill).toHaveBeenCalledWith([{ jobId: 'still-1', shotId: 'shot-18' }]);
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

  it('starts with the selected frame and invalidates the price acceptance on frame or renderer changes', async () => {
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
    const accept = () => screen.findByRole('checkbox', { name: /without a price estimate/ });
    fireEvent.click(await accept());
    expect(queue).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: 'shot18.png' } });
    expect(queue).toBeDisabled();
    expect(await accept()).not.toBeChecked();
    fireEvent.click(await accept());
    await chooseRenderer('gemini');
    expect(await screen.findByText(/Queue 10 s clip on Gemini/)).toBeInTheDocument();
    expect(queue).toBeDisabled();
    fireEvent.click(await accept());
    fireEvent.click(queue);
    await waitFor(() => expect(mocks.queueFilmClips).toHaveBeenCalledExactlyOnceWith('wr-1', {
      ...mocks.previewFilmClips.mock.calls.at(-1)[1], lane: 'gemini', startStill: 'shot18.png', acceptUnpriced: true,
    }, { silent: true }));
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
