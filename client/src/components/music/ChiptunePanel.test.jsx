import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockVisibleIntersection } from '../../test/mockVisibleIntersection.js';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import ChiptunePanel from './ChiptunePanel';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import { getApps } from '../../services/apiApps.js';
import { renderTrackChiptune, generateTrackChiptune, publishTrackChiptune } from '../../services/apiTracks.js';

// The panel drives the real chiptune player, which needs WebAudio (absent in
// jsdom). Stub only the PLAYER — the pure schedule build stays real, since the
// summary line and the loop-length readout are derived from it — with a
// hand-driven transport so the preview playhead is assertable.
const audio = vi.hoisted(() => ({
  playing: false, position: 0, loopSec: 0,
  playCalls: 0, stopCalls: 0, setIntensityCalls: [], getIntensity: null,
}));
vi.mock('../../lib/chiptunePlayback.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createChiptunePlayer: (_getScore, opts = {}) => {
    audio.getIntensity = opts.getIntensity || null;
    return {
      play: async () => { audio.playCalls += 1; audio.playing = true; },
      stop: () => { audio.stopCalls += 1; audio.playing = false; },
      isPlaying: () => audio.playing,
      position: () => audio.position,
      loopSec: () => audio.loopSec,
      setIntensity: (v) => { audio.setIntensityCalls.push(v); },
    };
  },
}));

vi.mock('../../services/apiTracks.js', () => ({
  generateTrackChiptune: vi.fn(),
  renderTrackChiptune: vi.fn(),
  publishTrackChiptune: vi.fn(),
}));
vi.mock('../../services/apiApps.js', () => ({
  getApps: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));

const { getShellSettings, getActiveProvider, getInstanceFeatures, getPostStats, reportPostFunnelStep } = vi.hoisted(() => ({
  getShellSettings: vi.fn(),
  getActiveProvider: vi.fn(),
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: getShellSettings,
  getInstanceFeatures: (...a) => getInstanceFeatures(...a),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...a) => getPostStats(...a),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...a) => reportPostFunnelStep(...a),
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));

const SCORE = {
  title: 'Test Loop',
  bpm: 120,
  stepsPerBeat: 4,
  beatsPerBar: 4,
  channels: [{ id: 'lead', wave: 'square' }],
  patterns: { a: { bars: 1, notes: { lead: [] } } },
  order: ['a'],
};

const TRACK = { id: 'track-1', title: 'My Test Song', chiptunePrompt: 'Bouncy 8-bit theme', chiptuneScore: SCORE };

const GAME_APP = { id: 'game-app', name: 'Game App', repoPath: '/repo/game', archived: false };

// Never-resolving promise, for pinning "in flight" UI states.
const pending = () => new Promise(() => {});

describe('ChiptunePanel', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    __resetInstanceFeatureCache();
    getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
    getPostStats.mockResolvedValue({ completedToday: false });
    audio.playing = false;
    audio.position = 0;
    audio.loopSec = 0;
    audio.playCalls = 0;
    audio.stopCalls = 0;
    audio.setIntensityCalls = [];
    audio.getIntensity = null;
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'anthropic', name: 'Anthropic' });
    getSettings.mockResolvedValue({ music: {} });
    getApps.mockResolvedValue([GAME_APP]);
    patchSettingsSlice.mockResolvedValue({});
  });

  it('baseline: enables Generate, Render, and Publish when nothing is in flight', async () => {
    render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

    const generateBtn = await screen.findByRole('button', { name: /revise score/i });
    const renderBtn = screen.getByRole('button', { name: /render take/i });
    const publishBtn = screen.getByRole('button', { name: /publish to app/i });

    expect(generateBtn).not.toBeDisabled();
    expect(renderBtn).not.toBeDisabled();
    expect(publishBtn).not.toBeDisabled();
  });

  it('disables Generate and Publish while a render is in flight', async () => {
    renderTrackChiptune.mockReturnValue(pending());
    render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

    const renderBtn = await screen.findByRole('button', { name: /render take/i });
    fireEvent.click(renderBtn);

    await waitFor(() => expect(screen.getByRole('button', { name: /rendering/i })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /revise score/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /publish to app/i })).toBeDisabled();
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'anthropic', providerName: 'Anthropic', model: 'claude', effort: 'high' }));
    generateTrackChiptune.mockResolvedValue({ track: TRACK });
    const { unmount } = render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

    expect(await screen.findByRole('button', { name: /Default model: Anthropic · claude · high/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /revise score/i }));
    await waitFor(() => expect(generateTrackChiptune).toHaveBeenCalledWith(
      'track-1',
      expect.objectContaining({ providerId: 'anthropic', model: 'claude', effort: 'high' }),
      { silent: true },
    ));
    unmount();

    generateTrackChiptune.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /revise score/i }));
    await waitFor(() => expect(generateTrackChiptune).toHaveBeenCalledTimes(1));
    expect(generateTrackChiptune.mock.calls[0][1]).not.toHaveProperty('providerId');
    expect(generateTrackChiptune.mock.calls[0][1]).not.toHaveProperty('model');
  });

  it('disables Render while a generate is in flight', async () => {
    generateTrackChiptune.mockReturnValue(pending());
    render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

    const generateBtn = await screen.findByRole('button', { name: /revise score/i });
    fireEvent.click(generateBtn);

    await waitFor(() => expect(screen.getByRole('button', { name: /composing/i })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /render take/i })).toBeDisabled();
  });

  it('shows a load error with Retry — not the "no managed apps" copy — when the publish targets cannot be read', async () => {
    getApps.mockRejectedValueOnce(new Error('Server unavailable'));
    render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /publish to app/i })); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load managed apps — Server unavailable');
    expect(screen.queryByText(/No managed apps with a repo path/)).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await screen.findByLabelText(/target app/i)).toBeInTheDocument();
  });

  describe('stale publish-target guard', () => {
    it('clears a saved publish target that no longer appears in the fresh apps list', async () => {
      // The saved prefs point at an app that has since been deleted/archived —
      // getApps() no longer returns it.
      getSettings.mockResolvedValue({ music: { chiptune: { publishAppId: 'ghost-app' } } });
      render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

      const publishToggle = await screen.findByRole('button', { name: /publish to app/i });
      await act(async () => { fireEvent.click(publishToggle); });

      await waitFor(() => expect(getApps).toHaveBeenCalled());
      const select = await screen.findByLabelText(/target app/i);
      // The stale id is gone; the select falls back to the empty placeholder.
      expect(select).toHaveValue('');
      expect(screen.getByRole('button', { name: /^publish loop$/i })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: /^publish loop$/i }));
      expect(publishTrackChiptune).not.toHaveBeenCalled();
    });

    it('keeps a saved publish target that is still valid and publishes with it', async () => {
      getSettings.mockResolvedValue({ music: { chiptune: { publishAppId: 'game-app', publishSubdir: 'game/assets/music' } } });
      publishTrackChiptune.mockResolvedValue({ appName: 'Game App', files: ['loop.ogg'], note: 'done' });
      render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);

      const publishToggle = await screen.findByRole('button', { name: /publish to app/i });
      await act(async () => { fireEvent.click(publishToggle); });

      await waitFor(() => expect(getApps).toHaveBeenCalled());
      const select = await screen.findByLabelText(/target app/i);
      expect(select).toHaveValue('game-app');

      const publishBtn = screen.getByRole('button', { name: /^publish loop$/i });
      expect(publishBtn).not.toBeDisabled();
      fireEvent.click(publishBtn);

      await waitFor(() => expect(publishTrackChiptune).toHaveBeenCalledTimes(1));
      expect(publishTrackChiptune).toHaveBeenCalledWith(
        'track-1',
        { appId: 'game-app', subdir: 'game/assets/music', slug: 'my-test-song' },
        { silent: true },
      );
      // Only the panel's own sub-slice is sent; the server merges it.
      await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith(
        'music.chiptune', { publishAppId: 'game-app', publishSubdir: 'game/assets/music' }, { silent: true },
      ));
    });
  });

  // The preview playhead is painted by a rAF loop straight into the DOM (no
  // per-frame setState) — stub requestAnimationFrame to a manual queue so each
  // frame() runs exactly one frame and the assertions read the painted nodes.
  describe('preview progress bar', () => {
    let rafQueue;
    let cancelSpy;
    const frame = () => {
      const q = rafQueue;
      rafQueue = [];
      act(() => { q.forEach((cb) => cb()); });
    };

    beforeEach(() => {
      rafQueue = [];
      cancelSpy = vi.fn();
      vi.stubGlobal('requestAnimationFrame', (cb) => { rafQueue.push(cb); return rafQueue.length; });
      vi.stubGlobal('cancelAnimationFrame', cancelSpy);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const startPreview = async () => {
      const result = render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);
      const playBtn = await screen.findByRole('button', { name: /preview loop/i });
      await act(async () => { fireEvent.click(playBtn); });
      await screen.findByRole('button', { name: /^stop$/i });
      return result;
    };

    it('tracks the playhead across a loop pass and wraps on the next one', async () => {
      audio.loopSec = 20;
      await startPreview();
      const bar = screen.getByTestId('chiptune-progress-bar');

      audio.position = 5;
      frame();
      expect(bar.style.transform).toBe('scaleX(0.25)');
      expect(screen.getByTestId('chiptune-progress-time')).toHaveTextContent('0:05.00');

      // Second pass: position() keeps climbing (the player re-bases its cursor
      // rather than restarting), so the bar must wrap, not run off the end.
      audio.position = 25;
      frame();
      expect(bar.style.transform).toBe('scaleX(0.25)');
      expect(screen.getByTestId('chiptune-progress-time')).toHaveTextContent('0:05.00');
    });

    it('reads the total off the sounding schedule, not a score regenerated mid-preview', async () => {
      // The fixture score is a 2s loop; the player is sounding a 20s one (as it
      // would be after a mid-preview regeneration, since the schedule is built
      // at play()). Idle shows the score's length, playback the sounding one —
      // otherwise elapsed/total disagree about which loop is running.
      audio.loopSec = 20;
      render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);
      const playBtn = await screen.findByRole('button', { name: /preview loop/i });
      expect(screen.getByTestId('chiptune-progress-total')).toHaveTextContent('0:02.00');

      await act(async () => { fireEvent.click(playBtn); });
      await screen.findByRole('button', { name: /^stop$/i });
      frame();
      expect(screen.getByTestId('chiptune-progress-total')).toHaveTextContent('0:20.00');

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^stop$/i })); });
      expect(screen.getByTestId('chiptune-progress-total')).toHaveTextContent('0:02.00');
    });

    it('clamps the transport lead-in (negative position) to the start of the bar', async () => {
      audio.loopSec = 20;
      await startPreview();

      audio.position = -0.08;
      frame();
      expect(screen.getByTestId('chiptune-progress-bar').style.transform).toBe('scaleX(0)');
    });

    it('cancels the frame loop and resets the bar on stop', async () => {
      audio.loopSec = 20;
      await startPreview();
      audio.position = 10;
      frame();
      expect(screen.getByTestId('chiptune-progress-bar').style.transform).toBe('scaleX(0.5)');

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^stop$/i })); });
      expect(cancelSpy).toHaveBeenCalled();
      expect(screen.getByTestId('chiptune-progress-bar').style.transform).toBe('scaleX(0)');
      expect(screen.getByTestId('chiptune-progress-time')).toHaveTextContent('0:00.00');
    });

    it('cancels the frame loop on unmount while playing', async () => {
      audio.loopSec = 20;
      const { unmount } = await startPreview();
      frame();
      cancelSpy.mockClear();
      unmount();
      expect(cancelSpy).toHaveBeenCalled();
    });
  });

  describe('intensity slider', () => {
    const LAYERED_SCORE = {
      ...SCORE,
      channels: [
        { id: 'triangle', wave: 'triangle', enterAt: 0 },
        { id: 'noise', wave: 'noise', enterAt: 0.4 },
        { id: 'pulse1', wave: 'square', enterAt: 0.75 },
      ],
    };
    const LAYERED_TRACK = { ...TRACK, chiptuneScore: LAYERED_SCORE };

    it('is hidden when no channel has enterAt > 0', async () => {
      render(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);
      await screen.findByRole('button', { name: /preview loop/i });
      expect(screen.queryByRole('slider', { name: /intensity/i })).toBeNull();
    });

    it('defaults to 1, fades buses live without restarting playback, and resets to 1 on double-click', async () => {
      render(<ChiptunePanel track={LAYERED_TRACK} onTrackUpdate={vi.fn()} />);
      const playBtn = await screen.findByRole('button', { name: /preview loop/i });
      await act(async () => { fireEvent.click(playBtn); });
      expect(audio.playCalls).toBe(1);
      expect(audio.stopCalls).toBe(0);

      const slider = screen.getByRole('slider', { name: /intensity/i });
      expect(slider).toHaveValue('1');
      expect(audio.getIntensity?.()).toBe(1);

      fireEvent.change(slider, { target: { value: '0.45' } });
      expect(slider).toHaveValue('0.45');
      expect(audio.getIntensity?.()).toBe(0.45);
      expect(audio.setIntensityCalls.at(-1)).toBe(0.45);
      // Moving the slider never stops or restarts the loop.
      expect(audio.playCalls).toBe(1);
      expect(audio.stopCalls).toBe(0);

      fireEvent.doubleClick(slider);
      expect(slider).toHaveValue('1');
      expect(audio.getIntensity?.()).toBe(1);
      expect(audio.setIntensityCalls.at(-1)).toBe(1);
    });

    it('hides and resets intensity to 1 when switching to a score without enterAt', async () => {
      const { rerender } = render(<ChiptunePanel track={LAYERED_TRACK} onTrackUpdate={vi.fn()} />);
      const slider = await screen.findByRole('slider', { name: /intensity/i });
      fireEvent.change(slider, { target: { value: '0.2' } });
      expect(audio.getIntensity?.()).toBe(0.2);

      rerender(<ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} />);
      await waitFor(() => expect(screen.queryByRole('slider', { name: /intensity/i })).toBeNull());
      expect(audio.getIntensity?.()).toBe(1);
    });
  });

  describe('RenderPracticeOffer', () => {
    beforeEach(() => {
      mockVisibleIntersection();
      getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
      getPostStats.mockResolvedValue({ completedToday: false });
    });

    afterEach(() => vi.unstubAllGlobals());

    it('renders RenderPracticeOffer while composing a score and hides it when idle', async () => {
      generateTrackChiptune.mockReturnValue(pending());
      render(<MemoryRouter initialEntries={['/music/tracks/track-1']}><ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} /></MemoryRouter>);
      const composeBtn = await screen.findByRole('button', { name: /revise score/i });
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

      fireEvent.click(composeBtn);
      const link = await screen.findByRole('link', { name: 'One-minute drill' });
      expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
      const url = new URL(link.getAttribute('href'), 'http://localhost');
      expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/music/tracks/track-1' });
      // PostPromptShown reports once the marker receives the viewport notification.
      await waitFor(() => expect(reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]));
    });

    it('renders RenderPracticeOffer while rendering a take', async () => {
      renderTrackChiptune.mockReturnValue(pending());
      render(<MemoryRouter initialEntries={['/music/tracks/track-1']}><ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} /></MemoryRouter>);
      const renderBtn = await screen.findByRole('button', { name: /render take/i });
      fireEvent.click(renderBtn);

      await screen.findByRole('link', { name: 'One-minute drill' });
      expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
      await waitFor(() => expect(reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]));
    });

    it('omits RenderPracticeOffer when POST is disabled, completed today, or dismissed today', async () => {
      localStorage.setItem('portos.post.renderOfferHidden', new Date().toDateString());
      renderTrackChiptune.mockReturnValue(pending());
      render(<MemoryRouter initialEntries={['/music/tracks/track-1']}><ChiptunePanel track={TRACK} onTrackUpdate={vi.fn()} /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: /render take/i }));
      await waitFor(() => expect(screen.getByRole('button', { name: /rendering/i })).toBeInTheDocument());
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
      expect(reportPostFunnelStep).not.toHaveBeenCalled();
    });
  });
});
