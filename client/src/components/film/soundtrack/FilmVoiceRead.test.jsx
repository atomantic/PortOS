import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import FilmVoiceRead from './FilmVoiceRead.jsx';
import FilmAudioSources from './FilmAudioSources.jsx';
import * as apiVoice from '../../../services/apiVoice.js';
import * as apiFilm from '../../../services/apiFilm.js';

vi.mock('../../../services/apiVoice.js', () => ({
  getVoiceStudioStatus: vi.fn(),
  listStudioVoices: vi.fn(),
}));

vi.mock('../../../services/apiFilm.js', () => ({
  readElevenLabsAccount: vi.fn(),
  readFilmLine: vi.fn(),
  readFilmLineWithElevenLabs: vi.fn(),
}));

vi.mock('../../../services/apiCatalog.js', () => ({
  listVoiceDesigns: vi.fn(),
  saveVoiceDesign: vi.fn(),
}));

vi.mock('../../voice/VoicePicker', () => ({
  default: ({ value, onChange, disabled }) => (
    <select aria-label="Voice" disabled={disabled} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">Choose a local voice</option>
      <option value="piper:amy">Amy</option>
    </select>
  ),
}));

const shot = {
  sceneId: 'scene-1',
  blocks: [{ name: 'ALICE', text: 'We need to leave now.' }],
};

const readyStatus = {
  supported: true,
  ready: true,
  busy: false,
  state: 'idle',
  zonos: { supported: true, small: true, mini: false, busy: false, state: 'idle', detail: '' },
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('FilmVoiceRead inline hints, readiness checks, and cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiVoice.listStudioVoices.mockResolvedValue({
      items: [{ id: 'ref-1', label: 'Alice Ref', canReference: true }],
      nextCursor: null,
    });
    apiVoice.getVoiceStudioStatus.mockResolvedValue(readyStatus);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows inline direction hint on default directed voice and enables Speak line once filled', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <FilmVoiceRead direct workId="work-1" shot={shot} voices={{}} busy={false} run={vi.fn()} cancel={vi.fn()} />
      </MemoryRouter>,
    );

    const speakBtn = screen.getByRole('button', { name: 'Speak line' });
    await waitFor(() => {
      expect(screen.getAllByText(/Enter voice or acting direction, or choose a confirmed speaker reference/i).length).toBeGreaterThan(0);
    });
    expect(speakBtn).toBeDisabled();

    await user.type(screen.getByLabelText('Voice direction'), 'Low calm alto');
    expect(speakBtn).toBeEnabled();
    expect(screen.queryByText(/Enter voice or acting direction/i)).not.toBeInTheDocument();
  });

  it('shows rights reminder for speaker reference and seed range hint in FilmVoiceRead', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <FilmVoiceRead direct workId="work-1" shot={shot} voices={{}} busy={false} run={vi.fn()} cancel={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(apiVoice.getVoiceStudioStatus).toHaveBeenCalledTimes(1));
    const refSelect = await screen.findByLabelText(/Speaker reference/i);
    await screen.findByRole('option', { name: 'Alice Ref' });
    await user.selectOptions(refSelect, 'ref-1');

    expect(screen.getAllByText(/Confirm permission to use the selected speaker reference/i).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeDisabled();

    await user.click(screen.getByRole('checkbox'));
    expect(screen.queryByText(/Confirm permission to use the selected speaker reference/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeEnabled();

    const seedInput = screen.getByLabelText(/Variation seed/i);
    await user.clear(seedInput);
    expect(screen.getAllByText(/0 to 2147483647/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeDisabled();
  });

  it('gates uninstalled and busy Zonos 3 Small and AuK-Flash models with resource note and /voices link', async () => {
    const user = userEvent.setup();
    apiVoice.getVoiceStudioStatus.mockResolvedValue({
      supported: true,
      ready: false,
      busy: false,
      state: 'idle',
      zonos: { supported: true, small: false, mini: false, busy: false, state: 'idle', detail: '' },
    });

    render(
      <MemoryRouter>
        <FilmVoiceRead direct workId="work-1" shot={shot} voices={{}} busy={false} run={vi.fn()} cancel={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Zonos 3 Small is not installed yet/i).length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/40 GB/i)).toBeInTheDocument();
    expect(screen.getByText(/64 GB/i)).toBeInTheDocument();
    expect(screen.getByText(/several minutes per line/i)).toBeInTheDocument();
    const voicesLink = screen.getByRole('link', { name: /Set up in Voice Studio/i });
    expect(voicesLink).toHaveAttribute('href', '/voices');

    await user.type(screen.getByLabelText('Voice direction'), 'Low calm alto');
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeDisabled();

    // Switch to AuK-Flash when uninstalled
    await user.selectOptions(screen.getByLabelText('Performance'), 'auk');
    await waitFor(() => {
      expect(screen.getAllByText(/AuK-Flash is not installed yet/i).length).toBeGreaterThan(0);
    });
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeDisabled();
  });

  it('does not fetch /api/voice/studio/status when Catalog voice or qwen-design is selected', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <FilmVoiceRead direct={false} workId="work-1" shot={shot} voices={{}} busy={false} run={vi.fn()} cancel={vi.fn()} />
      </MemoryRouter>,
    );

    await Promise.resolve();
    expect(apiVoice.getVoiceStudioStatus).not.toHaveBeenCalled();

    await user.selectOptions(screen.getByLabelText('Performance'), 'qwen-design');
    await Promise.resolve();
    expect(apiVoice.getVoiceStudioStatus).not.toHaveBeenCalled();
  });

  it('cancels an active render in FilmAudioSources + FilmVoiceRead, aborts fetch, clears busy without error, and allows immediate resubmission', async () => {
    const user = userEvent.setup();
    const firstReq = deferred();
    const secondReq = deferred();
    const signals = [];
    apiFilm.readFilmLine
      .mockImplementationOnce((_workId, _req, opts) => {
        signals.push(opts?.signal);
        return firstReq.promise;
      })
      .mockImplementationOnce((_workId, _req, opts) => {
        signals.push(opts?.signal);
        return secondReq.promise;
      });

    const soundtrack = {
      voices: {},
      busy: false,
      error: null,
      libraryChanged: vi.fn(),
      applyTake: vi.fn(),
      importTake: vi.fn(),
    };

    render(
      <MemoryRouter>
        <FilmAudioSources
          direct
          target={{ role: 'voiceover', label: 'VO 1', startSec: 0 }}
          workId="work-1"
          shot={shot}
          soundtrack={soundtrack}
          library={[]}
          loadLibrary={vi.fn()}
          brokenFiles={{}}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(apiVoice.getVoiceStudioStatus).toHaveBeenCalled());
    await user.type(screen.getByLabelText('Voice direction'), 'Warm narrator');

    const speakBtn = screen.getByRole('button', { name: 'Speak line' });
    expect(speakBtn).toBeEnabled();
    await user.click(speakBtn);

    expect(apiFilm.readFilmLine).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Cancel render button is enabled and outside any disabled fieldset
    const cancelBtn = screen.getByRole('button', { name: 'Cancel render' });
    expect(cancelBtn).toBeEnabled();
    expect(cancelBtn.closest('fieldset')).toBeNull();

    await user.click(cancelBtn);
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.queryByRole('button', { name: 'Cancel render' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeEnabled();

    // Rejecting the aborted request with AbortError must not show an error banner
    firstReq.reject(new DOMException('Aborted', 'AbortError'));
    await Promise.resolve();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Immediate resubmission works
    await user.click(screen.getByRole('button', { name: 'Speak line' }));
    expect(apiFilm.readFilmLine).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    secondReq.resolve({ filename: 'take-2.wav', label: 'Take 2', origin: 'generated' });
    await waitFor(() => {
      expect(screen.getByText('Take 2')).toBeInTheDocument();
    });
  });

  it('preserves in-flight lock and completion library refresh when switching sources during a pending ElevenLabs paid read', async () => {
    const user = userEvent.setup();
    const paidReq = deferred();
    apiFilm.readElevenLabsAccount.mockResolvedValue({
      connected: true,
      voices: [{ id: 'el-1', label: 'Rachel' }],
      models: [{ id: 'eleven_v3', label: 'Eleven v3', maxText: 1000 }],
      credits: { remaining: 5000, tier: 'starter' },
    });
    apiFilm.readFilmLineWithElevenLabs.mockReturnValueOnce(paidReq.promise);

    const soundtrack = {
      voices: {},
      busy: false,
      error: null,
      libraryChanged: vi.fn(),
      applyTake: vi.fn(),
      importTake: vi.fn(),
    };

    render(
      <MemoryRouter>
        <FilmAudioSources
          target={{ role: 'voiceover', label: 'VO 1', startSec: 0 }}
          workId="work-1"
          shot={shot}
          soundtrack={soundtrack}
          library={[]}
          loadLibrary={vi.fn()}
          brokenFiles={{}}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );

    const sourceSelect = screen.getByLabelText('Source');
    await user.selectOptions(sourceSelect, 'elevenlabs');

    const elVoiceSelect = await screen.findByLabelText('ElevenLabs voice');
    await user.selectOptions(elVoiceSelect, 'el-1');

    const speakPaidBtn = screen.getByRole('button', { name: 'Speak with ElevenLabs credits' });
    expect(speakPaidBtn).toBeEnabled();
    await user.click(speakPaidBtn);

    expect(apiFilm.readFilmLineWithElevenLabs).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Speaking…' })).toBeDisabled();

    // Switch sources away and back while the paid read is still pending
    await user.selectOptions(sourceSelect, 'voice');
    expect(screen.queryByRole('button', { name: 'Cancel render' })).not.toBeInTheDocument();

    await user.selectOptions(sourceSelect, 'elevenlabs');
    const elVoiceSelectAgain = await screen.findByLabelText('ElevenLabs voice');

    // Paid controls must remain disabled because the original paid request is still running
    expect(elVoiceSelectAgain).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Speaking…' })).toBeDisabled();

    // When the paid request finishes, library refreshes once, obsolete take is detached, and controls unlock
    paidReq.resolve({ filename: 'el-take-1.wav', label: 'EL Take 1', origin: 'generated' });
    await waitFor(() => {
      expect(soundtrack.libraryChanged).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('EL Take 1')).not.toBeInTheDocument();
    expect(elVoiceSelectAgain).toBeEnabled();
    await user.selectOptions(elVoiceSelectAgain, 'el-1');
    expect(screen.getByRole('button', { name: 'Speak with ElevenLabs credits' })).toBeEnabled();
  });

  it('does not offer Cancel render for non-cancellable catalog voice reads and preserves library refresh on source switch', async () => {
    const user = userEvent.setup();
    const catalogReq = deferred();
    apiFilm.readFilmLine.mockReturnValueOnce(catalogReq.promise);

    const soundtrack = {
      voices: {},
      busy: false,
      error: null,
      libraryChanged: vi.fn(),
      applyTake: vi.fn(),
      importTake: vi.fn(),
    };

    render(
      <MemoryRouter>
        <FilmAudioSources
          target={{ role: 'voiceover', label: 'VO 1', startSec: 0 }}
          workId="work-1"
          shot={shot}
          soundtrack={soundtrack}
          library={[]}
          loadLibrary={vi.fn()}
          brokenFiles={{}}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );

    const sourceSelect = screen.getByLabelText('Source');
    await user.selectOptions(sourceSelect, 'voice');
    await user.selectOptions(screen.getByLabelText('Voice'), 'piper:amy');

    await user.click(screen.getByRole('button', { name: 'Speak line' }));

    expect(apiFilm.readFilmLine).toHaveBeenCalledWith(
      'work-1',
      { text: 'We need to leave now.', voice: 'piper:amy' },
      { silent: true },
    );
    expect(screen.getByRole('button', { name: 'Speaking…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Cancel render' })).not.toBeInTheDocument();

    await user.selectOptions(sourceSelect, 'library');
    await user.selectOptions(sourceSelect, 'voice');
    expect(screen.getByRole('button', { name: 'Speaking…' })).toBeDisabled();

    catalogReq.resolve({ filename: 'cat-take-1.wav', label: 'Catalog Take 1', origin: 'generated' });
    await waitFor(() => {
      expect(soundtrack.libraryChanged).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('Catalog Take 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Speak line' })).toBeInTheDocument();
  });
});
