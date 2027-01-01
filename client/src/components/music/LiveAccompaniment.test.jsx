import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import LiveAccompaniment from './LiveAccompaniment.jsx';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';
import { liveMusic } from '../../services/apiMusic.js';
import { createMrtSession } from './mrtSession.js';
import { createAudioSave } from './daw/dawAudioSave.js';

vi.mock('../../services/apiMusic.js', () => ({ liveMusic: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({ listTrackSummaries: async () => [{ id: '1', title: 'Guide', audioFilename: 'guide.wav' }] }));
vi.mock('./mrtSession.js', () => ({ createMrtSession: vi.fn(), MAX_DURATION_SEC: 300 }));
vi.mock('./daw/dawAudioSave.js', () => ({ createAudioSave: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

// A second link stands in for the DAW tab, outside the panel.
const renderPanel = () => render(
  <MemoryRouter initialEntries={['/music/generate']}>
    <Link to="/music/daw">Leave for DAW</Link>
    <Link to="/music/generate/lyrics">Next step</Link>
    <Routes>
      <Route path="/music/:tab" element={<LiveAccompaniment />} />
      <Route path="/music/:tab/:id" element={<LiveAccompaniment />} />
      <Route path="/music/daw" element={<p>DAW page</p>} />
    </Routes>
  </MemoryRouter>,
);

describe('LiveAccompaniment', () => {
  it('asks before leaving during a recording or with a take waiting, and not otherwise', async () => {
    liveMusic.mockResolvedValueOnce({ supported: true, ready: true, installed: true });
    createAudioSave.mockReturnValue({ run: vi.fn(), drop: vi.fn() });
    const stop = vi.fn();
    let finishSession;
    createMrtSession.mockImplementation(({ onState, finish }) => {
      finishSession = finish;
      return { mix: vi.fn(), start: async () => onState('recording'), stop };
    });
    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment · Magenta/));
    fireEvent.click(await screen.findByRole('button', { name: 'Start and record' }));
    await screen.findByRole('button', { name: 'Stop' });

    fireEvent.click(screen.getByRole('link', { name: 'Leave for DAW' }));
    expect(await screen.findByText('Leave and lose this unsaved take?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect(stop).not.toHaveBeenCalled();

    act(() => finishSession(new Blob(['RIFF'])));
    fireEvent.change(screen.getByLabelText('Track title'), { target: { value: 'Midnight brush kit' } });
    fireEvent.click(screen.getByRole('link', { name: 'Next step' }));
    expect(screen.queryByText('Leave and lose this unsaved take?')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Leave for DAW' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));
    expect(screen.getByLabelText('Track title').value).toBe('Midnight brush kit');

    fireEvent.click(screen.getByRole('link', { name: 'Leave for DAW' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByText('DAW page')).toBeTruthy();
  });

  it('leaves without a question when nothing is unsaved', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('link', { name: 'Leave for DAW' }));
    expect(await screen.findByText('DAW page')).toBeTruthy();
  });

  it('shows platform support on demand without checking on mount or installing', async () => {
    liveMusic.mockResolvedValueOnce({ supported: false });
    renderPanel();
    expect(liveMusic).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(/Live accompaniment/));
    expect(await screen.findByText(/Requires an Apple Silicon/)).toBeTruthy();
    expect(screen.queryByText('Install and verify')).toBeNull();
  });

  it('shows Cancel startup during warmup, disables fields, and returns to idle when cancelled', async () => {
    liveMusic.mockResolvedValueOnce({ supported: true, ready: true, installed: true });
    let resolveStart;
    const stop = vi.fn();
    createMrtSession.mockImplementation(({ onState, finish }) => ({
      mix: vi.fn(),
      start: () => new Promise(resolve => {
        onState?.('starting_audio');
        onState?.('warming_up');
        resolveStart = resolve;
      }),
      stop: async () => {
        stop();
        finish(null);
        resolveStart?.();
      },
    }));

    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment/));
    const startBtn = await screen.findByRole('button', { name: 'Start and record' });
    fireEvent.click(startBtn);

    const cancelButtons = await screen.findAllByRole('button', { name: /Cancel startup/i });
    expect(cancelButtons.length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Role')).toBeDisabled();
    expect(screen.getByLabelText('Style')).toBeDisabled();
    expect(screen.getByText(/Warming up Magenta RealTime 3/i)).toBeTruthy();

    fireEvent.click(cancelButtons[0]);
    expect(stop).toHaveBeenCalledOnce();
    expect(await screen.findByRole('button', { name: 'Start and record' })).toBeTruthy();
    expect(screen.getByLabelText('Role')).not.toBeDisabled();
  });

  it('guards Remove runtime and weights with InlineConfirmRow and shows exact removal status copy', async () => {
    let resolveRemove;
    liveMusic
      .mockResolvedValueOnce({ supported: true, ready: true, installed: true })
      .mockImplementationOnce(() => new Promise(resolve => { resolveRemove = resolve; }));

    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment/));
    const removeBtn = await screen.findByRole('button', { name: 'Remove runtime and weights' });
    fireEvent.click(removeBtn);

    expect(screen.getByText(/4\.2 GB/)).toBeTruthy();
    expect(liveMusic).toHaveBeenCalledTimes(1);

    // Escape dismisses the confirmation row without deleting.
    fireEvent.keyDown(screen.getByRole('group', { name: /Remove the local MRT3 runtime/i }), { key: 'Escape' });
    expect(screen.queryByText(/4\.2 GB/)).toBeNull();
    expect(liveMusic).toHaveBeenCalledTimes(1);

    // Confirm triggers deletion with exact status copy.
    fireEvent.click(screen.getByRole('button', { name: 'Remove runtime and weights' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove runtime' }));
    expect(screen.getByText('Removing runtime and weights…')).toBeTruthy();
    expect(liveMusic).toHaveBeenCalledWith({ action: 'remove' });

    await act(async () => {
      resolveRemove({ supported: true, ready: false, installed: false });
    });
    expect(await screen.findByRole('button', { name: 'Install and verify' })).toBeTruthy();
  });

  it('shows timer and dual audio meters while recording, previews and edits title, and saves or confirms discard', async () => {
    liveMusic.mockResolvedValueOnce({ supported: true, ready: true, installed: true });
    const wavBlob = new File(['RIFF'], 'accompaniment.wav', { type: 'audio/wav' });
    const makeFile = vi.fn(() => wavBlob);
    const run = vi.fn(async (_title, _file, done) => done('track-9'));
    const drop = vi.fn();
    createAudioSave.mockReturnValue({ run, drop });

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:take-1');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let emitMetrics;
    createMrtSession.mockImplementation(({ onState, onMetrics, finish }) => {
      emitMetrics = onMetrics;
      return {
        mix: vi.fn(),
        start: async () => {
          onState?.('starting_audio');
          onState?.('warming_up');
          onState?.('recording');
          onMetrics?.({ elapsedSec: 78, remainingSec: 222, maxDurationSec: 300, frames: 1950, inputLevel: 0.68, accompanimentLevel: 0.82 });
        },
        stop: () => finish(makeFile),
      };
    });

    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment/));

    // Human-readable role labels map to protocol values.
    const roleSelect = await screen.findByLabelText('Role');
    expect(screen.getByRole('option', { name: 'Full Band (Bass, Drums & Melodic)' }).value).toBe('bass+drums+other');
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'guide.wav' } });
    fireEvent.change(roleSelect, { target: { value: 'drums' } });

    fireEvent.click(screen.getByRole('button', { name: 'Start and record' }));
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(screen.getByText('01:18')).toBeTruthy();
    expect(screen.getByText('/ 05:00')).toBeTruthy();
    expect(screen.getByRole('meter', { name: 'Input level' })).toHaveAttribute('aria-valuenow', '68');
    expect(screen.getByRole('meter', { name: 'Accompaniment level' })).toHaveAttribute('aria-valuenow', '82');
    expect(emitMetrics).toBeTypeOf('function');

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(createMrtSession).toHaveBeenCalledWith(expect.objectContaining({ filename: 'guide.wav', role: 'drums' }));
    expect(createObjectURL).toHaveBeenCalledWith(wavBlob);

    const audioEl = screen.getByLabelText('Latest take audio preview');
    expect(audioEl).toHaveAttribute('src', 'blob:take-1');

    const titleInput = screen.getByLabelText('Track title');
    expect(titleInput.value).toBe('Warm upright bass · Drums');
    fireEvent.change(titleInput, { target: { value: 'Midnight brush kit' } });

    // Guarded discard cancels without losing the take.
    fireEvent.click(screen.getByRole('button', { name: 'Discard take' }));
    expect(screen.getByText('Discard this recorded take?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Track title').value).toBe('Midnight brush kit');

    // Save uploads with edited title and revokes object URL.
    fireEvent.click(screen.getByRole('button', { name: 'Save as new track' }));
    expect(await screen.findByRole('link', { name: 'Open in DAW' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in DAW' })).toHaveAttribute('href', '/music/daw/track/track-9');
    expect(run).toHaveBeenCalledWith('Midnight brush kit', expect.any(Function), expect.any(Function));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:take-1');
  });

  it('renders plain-language error guidance inside an alert banner with a Retry action', async () => {
    liveMusic.mockResolvedValueOnce({ supported: true, ready: true, installed: true });
    const startSpy = vi.fn()
      .mockRejectedValueOnce(new Error('Microphone access was blocked. Allow microphone permission for this site in your browser settings, then click Retry.'))
      .mockResolvedValueOnce(undefined);

    createMrtSession.mockImplementation(({ onState, finish }) => ({
      mix: vi.fn(),
      start: async () => {
        onState?.('starting_audio');
        await startSpy();
        onState?.('recording');
      },
      stop: (msg) => finish(null, msg),
    }));

    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment/));
    fireEvent.click(await screen.findByRole('button', { name: 'Start and record' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Microphone access was blocked/i);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it('gates new sessions and hides Retry while reviewing an unsaved partial take after a recording error, and retries save on save error', async () => {
    liveMusic.mockResolvedValueOnce({ supported: true, ready: true, installed: true });
    const wavBlob = new File(['RIFF'], 'accompaniment.wav', { type: 'audio/wav' });
    const makeFile = vi.fn(() => wavBlob);
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('Disk full'))
      .mockImplementationOnce(async (_title, _file, done) => done('track-9'));
    const drop = vi.fn();
    createAudioSave.mockReturnValue({ run, drop });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:partial-take');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let finishSession;
    createMrtSession.mockImplementation(({ onState, finish }) => {
      finishSession = finish;
      return {
        mix: vi.fn(),
        start: async () => {
          onState?.('starting_audio');
          onState?.('warming_up');
          onState?.('recording');
        },
        stop: vi.fn(),
      };
    });

    renderPanel();
    fireEvent.click(screen.getByText(/Live accompaniment/));
    fireEvent.click(await screen.findByRole('button', { name: 'Start and record' }));
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy();

    // Simulate mid-recording error that leaves a partial unsaved take.
    act(() => {
      finishSession(makeFile, 'MRT3 fell behind by one second. Check the host load and connection.');
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/MRT3 fell behind/i);
    // Retry and Start and record must NOT be offered while the unsaved partial take is pending.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start and record' })).toBeNull();
    expect(screen.getByText(/Save or discard the latest take before starting a new recording/i)).toBeTruthy();
    expect(screen.getByLabelText('Latest take audio preview')).toHaveAttribute('src', 'blob:partial-take');
    expect(createMrtSession).toHaveBeenCalledTimes(1);

    // If saving fails, Retry IS offered and retries saving (not starting a new recording).
    fireEvent.click(screen.getByRole('button', { name: 'Save as new track' }));
    expect(await screen.findByText('Disk full')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Open in DAW' })).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(2);
    expect(createMrtSession).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:partial-take');
    // After saving clears the take, Start and record is available again.
    expect(screen.getByRole('button', { name: 'Start and record' })).toBeTruthy();
  });
});
