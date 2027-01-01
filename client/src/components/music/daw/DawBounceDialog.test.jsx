import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import DawBounceDialog from './DawBounceDialog.jsx';
import { bounceDawSession, cancelDawBounce } from '../../../services/apiDaw.js';
import { createMusicVideoFromTrack } from '../../../services/apiMusicVideoProjects.js';
import { listTrackSummaries } from '../../../services/apiTracks.js';
import { useSseProgress } from '../../../hooks/useSseProgress';

vi.mock('../../../hooks/useSseProgress', async (importOriginal) => ({
  ...(await importOriginal()),
  useSseProgress: vi.fn(() => ({ latest: null, closed: false })),
}));
vi.mock('../../../services/apiDaw.js', () => ({
  bounceDawSession: vi.fn(),
  cancelDawBounce: vi.fn(),
  dawBounceEventsUrl: (jobId) => `/api/daw/bounces/${jobId}/events`,
}));
vi.mock('../../../services/apiMusicVideoProjects.js', () => ({ createMusicVideoFromTrack: vi.fn() }));
vi.mock('../../../services/apiTracks.js',() => ({
  listTrackSummaries: vi.fn(async () => []),
  trackAudioUrl: (filename) => `/api/${filename}`,
}));

const session = { id: 'session-1', title: 'Night Drive', trackId: null, lanes: [], groups: [], loopRange: null };
const ALERT = /Cancelling the bounce failed/;
const syncSession = vi.fn(async () => {});

// The SSE stream is a hook, so each test pushes frames by re-rendering with a new stream state.
let view;
let stream;
const pushFrame = (latest) => {
  stream = { latest, closed: false };
  view.rerender(dialogElement());
};
function dialogElement() {
  return <DawBounceDialog open onClose={() => {}} session={session} live={{}} flush={vi.fn(async () => {})} onBounceComplete={syncSession} />;
}
async function startBounce() {
  bounceDawSession.mockResolvedValue({ jobId: 'job-1' });
  fireEvent.click(screen.getByRole('button', { name: 'Bounce' }));
  await screen.findByRole('button', { name: 'Cancel bounce' });
}

beforeEach(() => {
  vi.clearAllMocks();
  stream = { latest: null, closed: false };
  useSseProgress.mockImplementation((url) => (url ? { ...stream, latestUrl: stream.latest ? url : null } : { latest: null, closed: false }));
  view = render(dialogElement());
});
afterEach(() => cleanup());

describe('DawBounceDialog destination', () => {
  const song = { ...session, trackId: 'track-song', loopRange: { startSec: 0, endSec: 2 } };
  const dialog = (current) => (
    <MemoryRouter><DawBounceDialog open onClose={() => {}} session={current} live={{}} flush={async () => {}} onBounceComplete={syncSession} /></MemoryRouter>
  );
  const destination = () => screen.getByLabelText('Save as a take on');
  beforeEach(() => {
    cleanup();
    listTrackSummaries.mockResolvedValue([{ id: 'track-song', title: 'Harbor Lights' }, { id: 'track-other', title: 'Other' }]);
    bounceDawSession.mockResolvedValue({ jobId: 'job-1' });
  });

  it('starts on the project song, adds a take to it again and offers a Music Video', async () => {
    view = render(dialog(song));
    expect(await screen.findByText(/This song \(Harbor Lights\)\. Becomes the take this song plays/)).toBeInTheDocument();
    expect(destination()).toHaveValue('existing');
    expect(screen.getByLabelText('Track')).toHaveValue('track-song');

    fireEvent.click(screen.getByRole('button', { name: 'Bounce' }));
    await screen.findByRole('button', { name: 'Cancel bounce' });
    stream = { latest: { type: 'complete', result: { durationSec: 3, audioFilename: 'mix.wav', trackId: 'track-song' } }, closed: false };
    view.rerender(dialog(song));
    expect(await screen.findByRole('button', { name: 'Create Music Video' })).toBeInTheDocument();
    createMusicVideoFromTrack.mockResolvedValue({ project: { id: 'video-1' }, seeded: {} });
    fireEvent.click(screen.getByRole('button', { name: 'Create Music Video' }));
    expect(createMusicVideoFromTrack).toHaveBeenCalledWith({ trackId: 'track-song' }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Bounce again' }));
    await waitFor(() => expect(bounceDawSession).toHaveBeenCalledTimes(2));
    const [, request] = bounceDawSession.mock.lastCall;
    expect(request).toMatchObject({ saveToTrackId: 'track-song' });
    expect(request).not.toHaveProperty('createTrackTitle');
  });

  it('switches an untouched destination to a new track for the loop range, and keeps a chosen one', async () => {
    view = render(dialog(song));
    await screen.findByText(/This song \(Harbor Lights\)/);
    fireEvent.click(screen.getByRole('radio', { name: /Loop range/ }));
    expect(destination()).toHaveValue('new');
    fireEvent.click(screen.getByRole('radio', { name: 'Whole arrangement' }));
    expect(destination()).toHaveValue('existing');

    fireEvent.change(destination(), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('radio', { name: /Loop range/ }));
    expect(destination()).toHaveValue('none');

    fireEvent.click(screen.getByRole('radio', { name: 'Whole arrangement' }));
    fireEvent.change(destination(), { target: { value: 'existing' } });
    fireEvent.click(screen.getByRole('radio', { name: /Loop range/ }));
    expect(destination()).toHaveValue('existing');
  });

  it('starts on a new track when the project song is not in the library', async () => {
    view = render(dialog({ ...session, trackId: 'track-deleted' }));
    await waitFor(() => expect(destination()).toHaveValue('new'));
  });
});

describe('DawBounceDialog cancel', () => {
  it('keeps the running bounce and its stream when cancelling fails, and lets Cancel be pressed again', async () => {
    await startBounce();
    cancelDawBounce.mockRejectedValueOnce(new Error('Bounce job is not running'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel bounce' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Cancelling the bounce failed: Bounce job is not running');
    expect(screen.getByRole('button', { name: 'Cancel bounce' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(useSseProgress).toHaveBeenLastCalledWith('/api/daw/bounces/job-1/events', { maxFrames: 0 });

    cancelDawBounce.mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole('button', { name: 'Cancel bounce' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(cancelDawBounce).toHaveBeenCalledTimes(2);
    expect(cancelDawBounce).toHaveBeenLastCalledWith('job-1', { silent: true });

    pushFrame({ type: 'complete', result: { durationSec: 3, audioFilename: 'mix.wav' } });
    expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Bounced');
    expect(syncSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['complete', { type: 'complete', result: { durationSec: 3, audioFilename: 'mix.wav' } }],
    ['canceled', { type: 'canceled' }],
    ['error', { type: 'error', error: 'Disk full' }],
  ])('drops the cancel failure once the bounce ends with a %s frame', async (_type, frame) => {
    await startBounce();
    cancelDawBounce.mockRejectedValueOnce(new Error('Could not reach the server'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel bounce' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancelling the bounce failed');

    pushFrame(frame);
    await waitFor(() => expect(screen.queryByText(ALERT)).toBeNull());
  });
});
