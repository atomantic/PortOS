import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import toast from '../ui/Toast';
import LoomHostedSessionModal from './LoomHostedSessionModal';

vi.mock('../ui/Toast');

const preflight = {
  ready: true,
  checks: {
    https: { ok: true },
    host: { ok: true },
    tts: { ok: true, voice: 'default' },
    playback: { ok: true },
  },
  errors: [],
  warnings: [],
};
const hosted = {
  session: { id: 'sess-9', audioTarget: 'host' },
  joinUrl: 'https://example.test/fableloom/join#session=sess-9&token=aud-tok',
};
const response = (body, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});
const refusal = response({ error: 'Service unavailable' }, 503);
const fetchMock = vi.fn();

const modal = (props) => (
  <LoomHostedSessionModal
    loom={{ id: 'loom-1' }}
    episode={{ id: 'ep-1' }}
    isOpen
    onClose={vi.fn()}
    {...props}
  />
);
const waitForPreflight = () => screen.findByText('Ready for Hosted Play');

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset().mockResolvedValueOnce(response(preflight));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('LoomHostedSessionModal', () => {
  it('allows starting a hosted session when ready', async () => {
    render(modal());
    await waitForPreflight();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();
  });

  it('opens in front of the full-screen player', async () => {
    render(modal());
    await waitForPreflight();
    const layer = screen.getByRole('dialog').parentElement.className.match(/z-\[(\d+)\]/)?.[1];
    expect(Number(layer)).toBeGreaterThan(100);
  });

  it('asks for a review of an unsafe opening hold loop, says why, and still starts', async () => {
    const warning = 'The opening hold loop has speech or loud sound.';
    const { unmount } = render(modal());
    expect(await screen.findByText('Hold Safety: Safe')).toBeInTheDocument();
    unmount();
    fetchMock.mockResolvedValueOnce(response({
      ...preflight, checks: { ...preflight.checks, playback: { ok: false } }, warnings: [warning],
    }));
    render(modal());
    expect(await screen.findByText('Hold Safety: Review')).toBeInTheDocument();
    expect(screen.getByText(`• ${warning}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();
  });

  it.each([
    [refusal, 'Preflight check failed: Service unavailable'],
    [response({ code: 'HOST_CONTROL_FORBIDDEN', error: 'Operator session required' }, 403), 'Operator session required'],
  ])('shows one toast when preflight is refused', async (failure, message) => {
    fetchMock.mockReset().mockResolvedValueOnce(failure);
    render(modal());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      action: 'Start Hosted Session',
      method: 'POST',
      path: '/api/fableloom/loom-1/episodes/ep-1/sessions/host',
      error: 'Failed to create session',
    },
    {
      action: 'End Hosted Session',
      activeSession: hosted,
      method: 'DELETE',
      path: '/api/fableloom/sessions/sess-9',
      error: 'Failed to end session',
    },
  ])('guards repeated $action clicks and releases the lock on failure', async ({ action, activeSession, method, path, error }) => {
    const pending = Promise.withResolvers();
    const onSuccess = vi.fn();
    fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response(hosted));
    render(modal({ activeSession, onSessionCreated: onSuccess, onSessionEnded: onSuccess }));
    await waitForPreflight();
    const button = screen.getByRole('button', { name: action });
    // Both clicks arrive before React commits the disabled state.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    const mutationCount = () => fetchMock.mock.calls.filter(([url, options]) => url === path && options.method === method).length;
    expect(mutationCount()).toBe(1);
    expect(button).toBeDisabled();

    await act(async () => pending.resolve(refusal));
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(`${error}: Service unavailable`);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
    await act(async () => { fireEvent.click(button); });
    expect(mutationCount()).toBe(2);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('rolls back the optimistic output target and uses the confirmed target for the next session', async () => {
    const pending = Promise.withResolvers();
    const onAudioTargetChange = vi.fn();
    fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response(hosted));
    const { rerender } = render(modal({ activeSession: hosted, onAudioTargetChange }));
    await waitForPreflight();
    const computer = screen.getByRole('button', { name: 'Computer Speakers' });
    const phone = screen.getByRole('button', { name: 'Audience Phone' });
    expect(computer).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(phone);
    expect(phone).toHaveAttribute('aria-pressed', 'true');

    await act(async () => pending.resolve(refusal));
    expect(computer).toHaveAttribute('aria-pressed', 'true');
    expect(phone).toHaveAttribute('aria-pressed', 'false');
    expect(onAudioTargetChange).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to update audio target: Service unavailable');

    rerender(modal());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start Hosted Session' })); });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/fableloom/loom-1/episodes/ep-1/sessions/host',
      expect.objectContaining({ body: JSON.stringify({ audioTarget: 'host' }) }),
    );
  });

  it('keeps Start Hosted Session disabled while preflight is in flight', async () => {
    const pending = Promise.withResolvers();
    fetchMock.mockReset().mockReturnValueOnce(pending.promise);
    render(modal());

    expect(screen.getByText('Checking system and HTTPS readiness…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeDisabled();

    await act(async () => pending.resolve(response(preflight)));
    expect(screen.getByText('Ready for Hosted Play')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();
  });

  it('renders an inline error banner with retry on preflight failure and recovers on retry', async () => {
    const retryPending = Promise.withResolvers();
    fetchMock.mockReset()
      .mockResolvedValueOnce(refusal)
      .mockReturnValueOnce(retryPending.promise);
    render(modal());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Service unavailable');
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry preflight' }));
    expect(screen.getByText('Checking system and HTTPS readiness…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeDisabled();

    await act(async () => retryPending.resolve(response(preflight)));
    expect(screen.getByText('Ready for Hosted Play')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();
  });

  it('clears stale preflight data and ignores superseded responses when switching episodes', async () => {
    const stale = Promise.withResolvers();
    const fresh = Promise.withResolvers();
    fetchMock.mockReset()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);

    const { rerender } = render(modal({ episode: { id: 'ep-1' } }));
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeDisabled();

    rerender(modal({ episode: { id: 'ep-2' } }));
    await act(async () => fresh.resolve(response(preflight)));
    expect(screen.getByText('Ready for Hosted Play')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();

    await act(async () => stale.resolve(refusal));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start Hosted Session' })).toBeEnabled();
  });

  it('reports a successful audio update for a reopened session with a nested create response', async () => {
    const onAudioTargetChange = vi.fn();
    fetchMock.mockResolvedValueOnce(response({}));
    render(modal({ activeSession: hosted, onAudioTargetChange }));
    await waitForPreflight();
    expect(screen.getByRole('textbox', { name: 'Hosted play join link' })).toHaveValue(hosted.joinUrl);
    fireEvent.click(screen.getByRole('button', { name: 'Audience Phone' }));

    await waitFor(() => expect(onAudioTargetChange).toHaveBeenCalledWith('audience'));
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/fableloom/sessions/sess-9',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ audioTarget: 'audience' }) }),
    );
  });
});
