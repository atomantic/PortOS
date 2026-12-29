import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';
import VoiceTab from './VoiceTab';
import { getProviders } from '../../services/apiProviders';
import { nanoAvailability } from '../../services/browserLlm';
import { getConversationalGemmaSetupStatus } from '../../services/apiLocalLlm.js';
import toast from '../ui/Toast';

vi.mock('../ui/Toast');

const voiceApi = vi.hoisted(() => ({
  getVoiceStatus: vi.fn(),
  getVoiceConfig: vi.fn(),
  updateVoiceConfig: vi.fn(),
  listVoices: vi.fn(),
  listVoiceEngines: vi.fn(),
  testTts: vi.fn(),
  fetchPiperVoice: vi.fn(),
  getFaceTimeStatus: vi.fn(),
  getQwen3InstallStatus: vi.fn().mockResolvedValue({ runtime: { installed: true }, install: { current: true } }),
  installQwen3Runtime: vi.fn(),
  cancelQwen3RuntimeInstall: vi.fn(),
  controlFaceTime: vi.fn(),
  getFaceTimeSoftware: vi.fn().mockResolvedValue({ job: null, lastJob: null }),
  installFaceTimeHelper: vi.fn(),
  installFaceTimeCallAudio: vi.fn(),
}));

vi.mock('../../services/apiVoice', () => voiceApi);
vi.mock('../../services/apiProviders', () => ({
  getProviders: vi.fn().mockResolvedValue({ providers: [] }),
  refreshProviderModels: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getLocalLlmInstallStatus: vi.fn().mockResolvedValue({ installs: [] }),
  getConversationalGemmaSetupStatus: vi.fn().mockResolvedValue({ supported: true, llamaInstalled: false, ggufExists: false, running: false, phase: 'idle' }),
  startConversationalGemmaSetup: vi.fn(),
  cancelConversationalGemmaSetup: vi.fn(),
}));
vi.mock('../../services/voiceClient', () => ({ playWav: vi.fn(), prepareVoicePlayback: vi.fn(), webSpeechSupported: true }));
vi.mock('../../services/browserLlm', () => ({ nanoAvailability: vi.fn().mockResolvedValue('available') }));
vi.mock('../../services/voiceVisibility', () => ({
  readVoiceHidden: vi.fn(() => false),
  writeVoiceHidden: vi.fn(),
}));
const featureFlags = vi.hoisted(() => ({ facetime: false }));
vi.mock('../../hooks/useInstanceFeatures', () => ({
  useInstanceFeatures: () => ({ isFeatureEnabled: (name) => name === 'facetime' && featureFlags.facetime }),
}));

const config = {
  enabled: false,
  hotkey: 'Space',
  facetime: {},
  stt: {
    engine: 'web-speech', endpoint: 'http://127.0.0.1:5562', model: 'base.en', coreml: false,
  },
  tts: {
    engine: 'qwen3-tts',
    rate: 1,
    kokoro: { voice: 'af_heart', dtype: 'q8' },
    piper: { voice: 'en_GB-jenny_dioco-medium' },
    qwen3: { voice: 'warm-narrator' },
  },
  llm: {
    provider: 'lmstudio',
    model: 'auto',
    visionModel: 'auto',
    systemPrompt: '',
    usePersonality: false,
    personality: {},
    tools: { enabled: false },
    codeAgent: { enabled: false },
    proactive: { enabled: false },
    fastPath: { enabled: false },
  },
};

describe('VoiceTab TTS engine registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue(structuredClone(config));
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({
      engines: [
        { id: 'kokoro', configKey: 'kokoro', label: 'Kokoro', description: 'In-process, high quality' },
        { id: 'piper', configKey: 'piper', label: 'Piper', description: 'CLI binary, lightweight' },
        { id: 'qwen3-tts', configKey: 'qwen3', label: 'Qwen3-TTS', description: 'Voice design, cloning, and streaming', voiceHint: 'Choose a designed or cloned voice.', aliases: ['qwen3'] },
      ],
    });
    voiceApi.listVoices.mockResolvedValue({
      engine: 'qwen3-tts',
      voices: [
        { name: 'warm-narrator', label: 'Warm Narrator', language: 'en', gender: 'neutral' },
        { name: 'expressive-alto', label: 'Expressive Alto', language: 'en', gender: 'female' },
      ],
    });
    voiceApi.updateVoiceConfig.mockImplementation(async (nextConfig) => ({
      config: nextConfig,
      reconciliation: { skipped: true },
    }));
  });

  it.each([
    [false, 'Install'],
    [true, 'Repair'],
  ])('starts an explicit Qwen3-TTS install or repair (existing venv: %s)', async (venvPresent, label) => {
    const initial = { runtime: { installed: false, venvPresent }, install: { supported: true, busy: false, managed: false } };
    const installing = { supported: true, busy: true, phase: 'installing', detail: 'Installing verified Python wheels…' };
    const canceled = { supported: true, busy: false, phase: 'canceled', detail: 'Installation canceled.' };
    voiceApi.getQwen3InstallStatus
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ runtime: null, install: installing })
      .mockResolvedValueOnce({ ...initial, install: canceled });
    voiceApi.installQwen3Runtime.mockResolvedValueOnce(installing);
    voiceApi.cancelQwen3RuntimeInstall.mockResolvedValueOnce(canceled);
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const action = await screen.findByRole('button', { name: `${label} Qwen3-TTS runtime` });
    expect(voiceApi.installQwen3Runtime).not.toHaveBeenCalled();
    fireEvent.click(action);

    const cancel = await screen.findByRole('button', { name: 'Cancel installation' });
    expect(voiceApi.installQwen3Runtime).toHaveBeenCalledOnce();
    expect(screen.getByText(installing.detail)).toBeTruthy();
    await waitFor(() => expect(cancel).toBeEnabled());
    fireEvent.click(cancel);

    expect(await screen.findByText(canceled.detail)).toBeTruthy();
    expect(voiceApi.cancelQwen3RuntimeInstall).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByRole('button', { name: `${label} Qwen3-TTS runtime` })).toBeEnabled());
  });

  it('guides a fresh install through the brain, selected Piper voice and optional features', async () => {
    const selectedVoice = 'en_US-amy-medium';
    const voicePath = '~/.portos/voice/voices/en_US-amy-medium.onnx';
    const providers = { providers: [{ id: 'lmstudio', name: 'LM Studio', type: 'api', models: ['test-brain'] }] };
    getProviders.mockResolvedValueOnce(providers);
    const initial = {
      ...config, avatar: { autoStart: true }, realtime: { enabled: false },
      tts: { ...config.tts, engine: 'piper' },
    };
    voiceApi.getVoiceConfig.mockResolvedValueOnce(initial);
    voiceApi.updateVoiceConfig.mockImplementationOnce(async (next) => ({
      config: { ...initial, ...next, tts: { ...initial.tts, ...next.tts }, llm: { ...initial.llm, ...next.llm } },
      reconciliation: { piperProvisioned: true },
    }));
    voiceApi.listVoices.mockResolvedValueOnce({ voices: [{ name: selectedVoice, path: voicePath, downloaded: false }] });
    render(<MemoryRouter><VoiceTab startGuided /></MemoryRouter>);

    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    await within(guide).findByRole('option', { name: 'test-brain' });
    fireEvent.change(within(guide).getByLabelText('LLM model'), { target: { value: 'test-brain' } });
    await within(guide).findByRole('option', { name: /en_US-amy-medium/ });
    fireEvent.change(within(guide).getByLabelText('Piper voice'), { target: { value: selectedVoice } });
    expect(within(guide).getByRole('button', { name: 'Install Piper before previewing' })).toBeDisabled();
    expect(voiceApi.fetchPiperVoice).not.toHaveBeenCalled();
    expect(voiceApi.updateVoiceConfig).not.toHaveBeenCalled();
    const optional = within(guide).getByRole('button', { name: /Realtime speech and animated avatar/ });
    if (optional.getAttribute('aria-expanded') === 'false') fireEvent.click(optional);
    fireEvent.click(within(guide).getByRole('checkbox', { name: 'Enable realtime speech-to-speech calls' }));
    fireEvent.click(within(guide).getByRole('checkbox', { name: 'Start an installed avatar automatically' }));

    await act(async () => fireEvent.click(within(guide).getByRole('button', { name: 'Install Piper & enable Voice' })));
    expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith({
      enabled: true, stt: { engine: 'whisper' }, llm: { model: 'test-brain' },
      tts: { piper: { voice: selectedVoice, voicePath, speakerId: null } },
      realtime: { enabled: true }, avatar: { autoStart: false },
    }, { silent: true, setup: true });
  });

  it('offers Piper setup when existing Voice is broken and keeps failures actionable', async () => {
    const initial = { ...config, enabled: true, tts: { ...config.tts, engine: 'piper' } };
    voiceApi.getVoiceConfig.mockResolvedValueOnce(initial);
    voiceApi.updateVoiceConfig.mockImplementationOnce(async (nextConfig) => ({
      config: { ...initial, ...nextConfig }, reconciliation: { error: 'Piper download interrupted' },
    }));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const open = await screen.findByRole('button', { name: 'Set up Piper' });
    fireEvent.change(screen.getByLabelText('Hotkey'), { target: { value: 'KeyM' } });
    fireEvent.click(open);
    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    await act(async () => fireEvent.click(within(guide).getByRole('button', { name: 'Install Piper' })));
    expect(within(guide).getByRole('alert')).toHaveTextContent('Piper download interrupted');
    expect(within(guide).getByRole('button', { name: 'Install Piper' })).toBeEnabled();
    expect(within(guide).queryByRole('link', { name: 'Open call console' })).toBeNull();
    expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith({ enabled: true }, { silent: true, setup: true });
    fireEvent.click(within(guide).getByRole('button', { name: 'Advanced settings' }));
    expect(await screen.findByLabelText('Hotkey')).toHaveValue('KeyM');
  });

  it('reports the Qwen3-TTS voice as runtime-managed, not missing', async () => {
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {}, models: { ttsVoice: null } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByText('managed by the Qwen3-TTS runtime')).toBeTruthy();
    expect(screen.queryByText('missing')).toBeNull();
  });

  it('toggles and saves realtime calls and avatar auto-start from Advanced settings', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const realtime = await screen.findByRole('checkbox', { name: /Enable realtime speech-to-speech calls/ });
    const avatar = screen.getByRole('checkbox', { name: /Start an installed avatar automatically/ });
    expect(realtime).not.toBeChecked();
    expect(avatar).toBeChecked();
    fireEvent.click(realtime);
    fireEvent.click(avatar);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' })));
    expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ realtime: { enabled: true }, avatar: { autoStart: false } }),
      { silent: true, setup: true },
    );
  });

  it('explains the Kokoro upgrade and keeps Piper setup user-triggered', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config), tts: { ...config.tts, engine: 'piper', retiredEngine: 'kokoro' },
    });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByText(/Kokoro has been retired/)).toHaveTextContent('Save & Reconcile');
    expect(screen.getByRole('combobox', { name: 'Text-to-Speech engine' })).toHaveValue('piper');
    expect(voiceApi.updateVoiceConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalled());
  });

  it('labels a healthy facetime service probe without a false down badge', async () => {
    voiceApi.getVoiceStatus.mockResolvedValue({ services: { facetime: { ok: true, state: 'ready' } } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByText(/FaceTime Audio/)).toBeTruthy();
    expect(screen.queryByText(/facetime down/i)).toBeNull();
  });

  it('disables the speech rate field with a reason only for engines that cannot change rate', async () => {
    voiceApi.listVoiceEngines.mockResolvedValue({
      engines: [
        { id: 'piper', configKey: 'piper', label: 'Piper', capabilities: { rate: true } },
        { id: 'qwen3-tts', configKey: 'qwen3', label: 'Qwen3-TTS', aliases: ['qwen3'], capabilities: { rate: false } },
      ],
    });
    const { unmount } = render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const rate = await screen.findByRole('spinbutton', { name: /Speech rate/ });
    await waitFor(() => expect(rate).toBeDisabled());
    expect(screen.getByText('This voice engine cannot change speech speed.')).toBeTruthy();
    unmount();

    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), tts: { ...config.tts, engine: 'piper' } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByRole('spinbutton', { name: /Speech rate/ })).not.toBeDisabled();
  });

  it('loads engine options and patches the registry configuration key for Qwen3 voices', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const engineSelect = await screen.findByRole('combobox', { name: 'Text-to-Speech engine' });
    expect(voiceApi.listVoiceEngines).toHaveBeenCalledWith({ silent: true });
    expect(engineSelect).toHaveValue('qwen3-tts');
    expect(screen.getByRole('option', { name: 'Qwen3-TTS (Voice design, cloning, and streaming)' })).toBeTruthy();

    // The selector mounts before its async voice catalog has loaded.
    await screen.findByRole('option', { name: /Expressive Alto/ });
    const voiceSelect = screen.getByRole('combobox', { name: 'Qwen3-TTS voice' });
    expect(screen.getByText('Qwen3-TTS voice').control).toBe(voiceSelect);
    expect(voiceSelect).toHaveAccessibleDescription('Choose a designed or cloned voice.');
    fireEvent.change(voiceSelect, { target: { value: 'expressive-alto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' }));

    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        tts: expect.objectContaining({
          qwen3: expect.objectContaining({ voice: 'expressive-alto' }),
          piper: expect.objectContaining({ voice: 'en_GB-jenny_dioco-medium' }),
        }),
      }),
      { silent: true, setup: true },
    ));
  });

  it('summarizes the configured voice and keeps speech edits across independent disclosures', async () => {
    voiceApi.getVoiceConfig.mockResolvedValueOnce({ ...structuredClone(config), enabled: true });
    voiceApi.getVoiceStatus.mockResolvedValueOnce({ services: { llm: { ok: true, state: 'ready' } } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const actions = within(await screen.findByRole('region', { name: 'Voice actions' }));
    expect(screen.getByText(/Input: web-speech · Output: Qwen3-TTS \/ warm-narrator · Model: lmstudio \/ auto/)).toBeVisible();
    expect(within(screen.getByRole('region', { name: 'Service health' })).getByText('LLM provider')).toBeVisible();
    const speech = screen.getByText('Speech and hotkey');
    const models = screen.getByText('Models and behavior');
    expect(speech.closest('details')).not.toHaveAttribute('open');
    expect(models.closest('details')).not.toHaveAttribute('open');
    expect(actions.getByRole('button', { name: 'Save & Reconcile' })).toBeVisible();
    expect(actions.getByRole('button', { name: 'Refresh' })).toBeVisible();
    const test = actions.getByRole('button', { name: 'Test voice' });
    expect(test).toBeEnabled();

    fireEvent.click(speech);
    await screen.findByRole('option', { name: /Expressive Alto/ });
    const voice = screen.getByRole('combobox', { name: 'Qwen3-TTS voice' });
    fireEvent.change(voice, { target: { value: 'expressive-alto' } });
    fireEvent.click(models);
    expect(speech.closest('details')).toHaveAttribute('open');
    fireEvent.click(speech);
    expect(models.closest('details')).toHaveAttribute('open');
    expect(actions.getByRole('status')).toHaveTextContent('Unsaved changes.');
    expect(test).toBeDisabled();
    expect(test).toHaveAccessibleDescription(/Save & Reconcile your text-to-speech changes/);
    fireEvent.click(speech);
    expect(voice).toHaveValue('expressive-alto');
    expect(voiceApi.updateVoiceConfig).not.toHaveBeenCalled();
    expect(voiceApi.testTts).not.toHaveBeenCalled();
    expect(voiceApi.installQwen3Runtime).not.toHaveBeenCalled();
  });

  it('tests only saved TTS settings and waits for reconciliation even when TTS is unchanged', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const test = await screen.findByRole('button', { name: 'Test voice' });
    expect(test).toBeEnabled();

    const voice = screen.getByRole('combobox', { name: 'Qwen3-TTS voice' });
    await screen.findByRole('option', { name: /Expressive Alto/ });
    fireEvent.change(voice, { target: { value: 'expressive-alto' } });
    expect(test).toBeDisabled();
    expect(test).toHaveAccessibleDescription(/Save & Reconcile your text-to-speech changes/);
    fireEvent.click(test);
    expect(voiceApi.testTts).not.toHaveBeenCalled();
    fireEvent.change(voice, { target: { value: 'warm-narrator' } });
    expect(test).toBeEnabled();

    fireEvent.change(screen.getByLabelText('Hotkey'), { target: { value: 'KeyV' } });
    const save = Promise.withResolvers();
    voiceApi.updateVoiceConfig.mockReturnValueOnce(save.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' }));
    expect(test).toBeDisabled();
    expect(test).toHaveAccessibleDescription(/Wait for Save & Reconcile to finish/);
    await act(async () => save.resolve({ config, reconciliation: {} }));
    expect(test).toBeEnabled();

    fireEvent.change(voice, { target: { value: 'expressive-alto' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' })));
    expect(test).toBeEnabled();
    await act(async () => fireEvent.click(test));
    expect(voiceApi.testTts).toHaveBeenCalledWith('Voice mode is online. I am ready to help.');
  });

  it('preserves the saved engine and disables voice edits when registry metadata is unavailable', async () => {
    voiceApi.listVoiceEngines.mockRejectedValueOnce(new Error('offline'));

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const engineSelect = await screen.findByRole('combobox', { name: 'Text-to-Speech engine' });
    expect(engineSelect).toHaveValue('qwen3-tts');
    expect(screen.getByRole('option', { name: 'qwen3-tts (current)' })).toBeTruthy();
    expect(await screen.findByText(/Could not load the Text-to-Speech engine registry/)).toBeTruthy();

    const voiceSelect = await screen.findByRole('combobox', { name: 'qwen3-tts voice' });
    expect(voiceSelect).toHaveValue('warm-narrator');
    expect(voiceSelect).toBeDisabled();
    expect(voiceSelect).toHaveAccessibleDescription(/read-only until engine configuration metadata is available/);
  });

  it('normalizes a legacy Qwen engine alias from registry metadata', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      tts: { ...structuredClone(config.tts), engine: 'qwen3' },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    expect(await screen.findByRole('combobox', { name: 'Text-to-Speech engine' })).toHaveValue('qwen3-tts');
    expect(screen.getByRole('combobox', { name: 'Qwen3-TTS voice' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Test voice' })).toBeEnabled();
  });

  it('keeps a linked voice the fetched catalog no longer has selectable', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      tts: { ...structuredClone(config.tts), qwen3: { voice: 'retired-voice' } },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const voiceSelect = await screen.findByRole('combobox', { name: 'Qwen3-TTS voice' });
    expect(voiceSelect).toHaveValue('retired-voice');
    expect(screen.getByRole('option', { name: 'retired-voice (current)' })).toBeTruthy();
  });

  it('shows an error row with Retry when the voice catalog fails, not a picker offering only the saved voice', async () => {
    voiceApi.listVoices.mockRejectedValueOnce(new Error('voices 500'));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load voices — voices 500');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('option', { name: /Expressive Alto/ });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('VoiceTab Piper voice download guards', () => {
  const piperVoices = [
    { name: 'voice-a', label: 'Voice A', downloaded: false, path: '/a' },
    { name: 'voice-b', label: 'Voice B', downloaded: false, path: '/b' },
  ];
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), tts: { ...config.tts, engine: 'piper' } });
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({
      engines: [
        { id: 'piper', configKey: 'piper', label: 'Piper', description: 'CLI' },
        { id: 'qwen3-tts', configKey: 'qwen3', label: 'Qwen3-TTS', description: 'x', aliases: ['qwen3'] },
      ],
    });
    voiceApi.listVoices.mockImplementation(async (engine) => (engine === 'piper'
      ? { voices: piperVoices }
      : { voices: [{ name: 'warm-narrator', label: 'Warm Narrator' }] }));
  });

  it('does not overwrite the new engine voice list when a Piper download resolves after an engine switch', async () => {
    const d = deferred();
    voiceApi.fetchPiperVoice.mockReturnValue(d.promise);
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    await screen.findByRole('option', { name: /voice-b/ });
    fireEvent.change(screen.getByRole('combobox', { name: 'Piper voice' }), { target: { value: 'voice-a' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Text-to-Speech engine' }), { target: { value: 'qwen3-tts' } });
    await screen.findByRole('option', { name: /Warm Narrator/ });
    await act(async () => { d.resolve(); await new Promise((r) => setTimeout(r, 20)); });
    await waitFor(() => expect(voiceApi.listVoices).toHaveBeenCalledWith('piper', { silent: true }));
    expect(screen.getByRole('option', { name: /Warm Narrator/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /voice-b/ })).toBeNull();
  });

  it('keeps the latest requested voice downloading when an earlier download settles first', async () => {
    const a = deferred();
    const b = deferred();
    voiceApi.fetchPiperVoice.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    await screen.findByRole('option', { name: /voice-b/ });
    const select = screen.getByRole('combobox', { name: 'Piper voice' });
    fireEvent.change(select, { target: { value: 'voice-a' } });
    fireEvent.change(select, { target: { value: 'voice-b' } });
    await act(async () => { a.resolve(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole('button', { name: 'Downloading voice-b…' }).disabled).toBe(true);
    await act(async () => { b.resolve(); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview this voice' }).disabled).toBe(false));
  });

  it('performs no state updates or toasts after unmount when a download fails', async () => {
    const d = deferred();
    voiceApi.fetchPiperVoice.mockReturnValue(d.promise.then(() => { throw new Error('boom'); }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    await screen.findByRole('option', { name: /voice-b/ });
    fireEvent.change(screen.getByRole('combobox', { name: 'Piper voice' }), { target: { value: 'voice-a' } });
    unmount();
    await act(async () => { d.resolve(); await new Promise((r) => setTimeout(r, 20)); });
    expect(toast.error).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe('VoiceTab LLM / code-agent pickers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue(structuredClone(config));
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({ engines: [] });
    voiceApi.listVoices.mockResolvedValue({ engine: 'qwen3-tts', voices: [] });
  });

  it('labels the served Conversational Gemma option without replacing the provider’s actual id', async () => {
    const id = 'trelis/gemma-4-31b-it-conversational';
    getProviders.mockResolvedValue({
      providers: [{ id: config.llm.provider, type: 'api', name: 'Local OpenAI API', models: ['gemma4:31b', id] }],
    });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const model = await screen.findByRole('combobox', { name: 'LLM model' });
    const option = await within(model).findByRole('option', { name: 'Conversational Gemma 4 31B' });
    expect(option).toHaveValue(id);
    fireEvent.change(model, { target: { value: id } });
    expect(model).toHaveValue(id);
  });

  it('keeps a linked LLM provider, model, and vision model the registry no longer lists selectable', async () => {
    getProviders.mockResolvedValue({
      providers: [{ id: 'lmstudio', type: 'api', name: 'LM Studio', models: ['some-model'] }],
    });
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: {
        ...structuredClone(config.llm),
        provider: 'retired-provider',
        model: 'retired-model',
        visionModel: 'retired-vision-model',
      },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const providerSelect = await screen.findByRole('combobox', { name: 'LLM provider' });
    expect(providerSelect).toHaveValue('retired-provider');
    expect(screen.getByRole('option', { name: 'retired-provider (not an API provider)' })).toBeTruthy();

    expect(screen.getByRole('combobox', { name: 'LLM model' })).toHaveValue('retired-model');
    expect(screen.getByRole('option', { name: 'retired-model (current)' })).toBeTruthy();

    expect(screen.getByRole('combobox', { name: 'Vision model' })).toHaveValue('retired-vision-model');
    expect(screen.getByRole('option', { name: 'retired-vision-model (current)' })).toBeTruthy();
  });

  it('shows the saved LLM provider without a false "not an API provider" label while the registry has not loaded', async () => {
    getProviders.mockReturnValue(new Promise(() => {})); // never resolves
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: { ...structuredClone(config.llm), provider: 'lmstudio' },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const providerSelect = await screen.findByRole('combobox', { name: 'LLM provider' });
    expect(providerSelect).toHaveValue('lmstudio');
    expect(screen.getByRole('option', { name: 'lmstudio' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /not an API provider/ })).toBeNull();
  });

  it('keeps a linked coding agent and its model selectable once the registry has loaded', async () => {
    getProviders.mockResolvedValue({
      providers: [{ id: 'claude-code', type: 'cli', name: 'Claude Code', models: ['sonnet'] }],
    });
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: {
        ...structuredClone(config.llm),
        codeAgent: { enabled: true, provider: 'retired-agent', model: 'retired-agent-model' },
      },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    const agentSelect = await screen.findByRole('combobox', { name: 'Coding agent' });
    expect(agentSelect).toHaveValue('retired-agent');
    expect(screen.getByRole('option', { name: 'retired-agent (not a coding agent)' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('retired-agent-model');
    expect(screen.getByRole('option', { name: 'retired-agent-model (current)' })).toBeTruthy();
  });

  it('does not mislabel a saved coding agent while the registry has not loaded', async () => {
    getProviders.mockReturnValue(new Promise(() => {})); // never resolves
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: {
        ...structuredClone(config.llm),
        codeAgent: { enabled: true, provider: 'retired-agent', model: 'retired-agent-model' },
      },
    });

    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    await screen.findByRole('combobox', { name: 'Coding agent' });
    expect(screen.queryByRole('option', { name: /not a coding agent/ })).toBeNull();
  });

  it('shows a load error with Retry beside the provider pickers, and a successful retry fills them', async () => {
    getProviders
      .mockRejectedValueOnce(new Error('registry 500'))
      .mockResolvedValueOnce({
        providers: [{ id: 'lmstudio', type: 'api', name: 'LM Studio', models: ['some-model'] }],
      });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('registry 500');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findAllByRole('option', { name: 'some-model' })).not.toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('VoiceTab personality traits input', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: { ...structuredClone(config.llm), usePersonality: true },
    });
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({ engines: [] });
    voiceApi.listVoices.mockResolvedValue({ engine: 'qwen3-tts', voices: [] });
    getProviders.mockResolvedValue({ providers: [] });
  });

  it('keeps typed commas and spaces and saves the normalized trait list', async () => {
    voiceApi.updateVoiceConfig.mockImplementation(async (c) => ({ config: c, reconciliation: {} }));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const input = await screen.findByLabelText(/Traits/);
    let typed = '';
    for (const ch of 'concise, warm, very direct') {
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
      expect(input).toHaveValue(typed);
    }
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalled());
    expect(voiceApi.updateVoiceConfig.mock.calls[0][0].llm.personality.traits)
      .toEqual(['concise', 'warm', 'very direct']);
  });
});

describe('VoiceTab FaceTime identity gating', () => {
  const saved = { targetName: 'Alex', targetHandle: '+15550100' };
  const buttons = () => ['Probe', 'Test call', 'Hangup'].map((n) => screen.getByRole('button', { name: n }));

  beforeEach(() => {
    vi.clearAllMocks();
    featureFlags.facetime = true;
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({ engines: [] });
    voiceApi.listVoices.mockResolvedValue({ engine: 'qwen3-tts', voices: [] });
    voiceApi.getFaceTimeStatus.mockResolvedValue({});
    getProviders.mockResolvedValue({ providers: [] });
  });

  afterEach(() => { featureFlags.facetime = false; });

  it('keeps controls disabled for typed-but-unsaved identity until Save succeeds', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue(structuredClone(config));
    voiceApi.updateVoiceConfig.mockImplementation(async (c) => ({ config: c, reconciliation: {} }));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('Target name'), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText('Target handle'), { target: { value: '+15550100' } });
    buttons().forEach((b) => expect(b).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => buttons().forEach((b) => expect(b).toBeEnabled()));
  });

  it('disables controls when a saved handle is edited and re-enables when reverted', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), facetime: { ...saved } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const handle = await screen.findByLabelText('Target handle');
    await waitFor(() => buttons().forEach((b) => expect(b).toBeEnabled()));
    fireEvent.change(handle, { target: { value: '+15550199' } });
    buttons().forEach((b) => expect(b).toBeDisabled());
    fireEvent.change(handle, { target: { value: '+15550100' } });
    buttons().forEach((b) => expect(b).toBeEnabled());
  });

  it('surfaces the server refusal message on a 409 FaceTime test call', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), facetime: { ...saved } });
    voiceApi.controlFaceTime.mockRejectedValueOnce(Object.assign(
      new Error('No FaceTime call host tab is attached'),
      { code: 'NO_CALL_HOST', status: 409, context: { command: 'call', reason: 'no-call-host' } },
    ));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const testCallBtn = await screen.findByRole('button', { name: 'Test call' });
    await waitFor(() => expect(testCallBtn).toBeEnabled());
    fireEvent.click(testCallBtn);
    await waitFor(() => expect(screen.getByText(/No FaceTime call host tab is attached/)).toBeInTheDocument());
    expect(voiceApi.controlFaceTime).toHaveBeenCalledWith('call', { silent: true });
  });
});

describe('VoiceTab initial load failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue(structuredClone(config));
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({ engines: [] });
    voiceApi.listVoices.mockResolvedValue({ engine: 'qwen3-tts', voices: [] });
  });

  it('shows an alert with the error message and a working Retry when config fails', async () => {
    voiceApi.getVoiceConfig.mockRejectedValueOnce(new Error('config boom'));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('config boom');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/config boom/)).toBeNull());
    expect(voiceApi.getVoiceConfig).toHaveBeenCalledTimes(2);
  });

  it('still renders the form when only the status probe fails', async () => {
    voiceApi.getVoiceStatus.mockRejectedValue(new Error('status down'));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading voice settings' })).toBeNull());
    expect(screen.queryByText(/Could not load voice settings/)).toBeNull();
  });
});

describe('VoiceTab fast-path and footer refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: { ...structuredClone(config.llm), fastPath: { enabled: true, browserLlm: true } },
    });
    voiceApi.getVoiceStatus.mockResolvedValue({ services: {} });
    voiceApi.listVoiceEngines.mockResolvedValue({ engines: [] });
    voiceApi.listVoices.mockResolvedValue({ engine: 'qwen3-tts', voices: [] });
    nanoAvailability.mockResolvedValue('available');
  });

  it('probes Gemini Nano status in the fast-path section and refreshes voices from footer Refresh', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByText('On-device model ready')).toBeTruthy();

    nanoAvailability.mockResolvedValue('downloadable');
    fireEvent.click(screen.getByLabelText(/Tier 2 — on-device browser model/));
    fireEvent.click(screen.getByLabelText(/Tier 2 — on-device browser model/));
    expect(await screen.findByText('Available — downloads on first use')).toBeTruthy();

    const callsBefore = voiceApi.listVoices.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(voiceApi.listVoices.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(voiceApi.getVoiceStatus).toHaveBeenCalledTimes(2);
  });
  it('shows one pending Refresh probe and restores Refresh after failure', async () => {
    const probe = Promise.withResolvers();
    voiceApi.getVoiceStatus.mockResolvedValueOnce({ services: {} }).mockReturnValueOnce(probe.promise);
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));

    const refreshing = screen.getByRole('button', { name: 'Refreshing…' });
    expect(refreshing).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Refreshing…' })).toBeInTheDocument();
    fireEvent.click(refreshing);
    expect(voiceApi.getVoiceStatus).toHaveBeenCalledTimes(2);
    expect(voiceApi.getVoiceStatus).toHaveBeenLastCalledWith({ silent: false });
    await act(async () => probe.reject(new Error('probe failed')));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('defaults transceiver SFX to on in Voice settings and persists toggling it off', async () => {
    localStorage.clear();
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const sfx = await screen.findByLabelText(/Transceiver sound effects \(SFX\)/);
    // The checkbox renders before the speech section's voice list and the
    // Conversational Gemma setup status land; settle both inside the test.
    await waitFor(() => {
      expect(voiceApi.listVoices).toHaveBeenCalled();
      expect(getConversationalGemmaSetupStatus).toHaveBeenCalled();
    });
    await act(async () => {});
    expect(sfx).toBeChecked();

    fireEvent.click(sfx);
    expect(sfx).not.toBeChecked();
    expect(localStorage.getItem('portos.voice.sfx')).toBe('0');

    fireEvent.click(sfx);
    expect(sfx).toBeChecked();
    expect(localStorage.getItem('portos.voice.sfx')).toBe('1');
  });

  it('edits and saves the Whisper vocabulary prompt and hands-free thresholds', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      stt: { ...config.stt, engine: 'whisper', vocabularyPrompt: '' },
      vad: { endOfSpeechMs: 700, minUtteranceMs: 250 },
    });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('Vocabulary prompt'), { target: { value: 'PortOS, Tailscale' } });
    fireEvent.change(screen.getByLabelText('End-of-speech pause (ms)'), { target: { value: '1500' } });
    fireEvent.change(screen.getByLabelText('Minimum speech (ms)'), { target: { value: '400' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalled());
    const [sent] = voiceApi.updateVoiceConfig.mock.calls[0];
    expect(sent.stt.vocabularyPrompt).toBe('PortOS, Tailscale');
    expect(sent.vad).toEqual({ endOfSpeechMs: 1500, minUtteranceMs: 400 });
    await act(async () => {});
  });

  it('saves tool rounds per turn and never saves a prefix of a refused value', async () => {
    voiceApi.getVoiceConfig.mockResolvedValue({
      ...structuredClone(config),
      llm: { ...config.llm, tools: { enabled: true, maxIterations: 3 } },
    });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const rounds = await screen.findByLabelText('Tool rounds per turn');
    expect(rounds).toHaveValue(3);
    // Real typing: "1" is valid on its own, then "11" is refused.
    fireEvent.change(rounds, { target: { value: '1' } });
    fireEvent.change(rounds, { target: { value: '11' } });
    fireEvent.blur(rounds);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 1 to 10.');
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalledTimes(1));
    expect(voiceApi.updateVoiceConfig.mock.calls[0][0].llm.tools.maxIterations).toBe(3);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.change(rounds, { target: { value: '' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.change(rounds, { target: { value: '6' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(rounds);
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalledTimes(2));
    expect(voiceApi.updateVoiceConfig.mock.calls[1][0].llm.tools.maxIterations).toBe(6);
    await act(async () => {});
  });

  it('disables tool rounds while tools are off', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    expect(await screen.findByLabelText('Tool rounds per turn')).toBeDisabled();
  });

  it('keeps the form dirty and reports the error when a save fails', async () => {
    voiceApi.updateVoiceConfig.mockRejectedValueOnce(new Error('disk full'));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const hotkey = await screen.findByLabelText(/Hotkey/i);
    fireEvent.change(hotkey, { target: { value: 'F9' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save voice settings: disk full Check the connection and try again.'));
    expect(screen.getByLabelText(/Hotkey/i)).toHaveValue('F9');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows and saves quiet hours while proactive speech is disabled', async () => {
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    const quietHours = await screen.findByLabelText('Quiet hours');
    expect(voiceApi.getVoiceConfig).toHaveBeenCalled();
    expect(screen.getByLabelText(/Allow proactive speech/)).not.toBeChecked();
    fireEvent.click(quietHours);
    fireEvent.change(screen.getByLabelText(/Start \(HH:MM\)/), { target: { value: '23:15' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ llm: expect.objectContaining({ proactive: { enabled: false, quietHours: expect.objectContaining({ enabled: true, start: '23:15' }) } }) }),
      expect.anything(),
    ));
  });

  it.each([
    ['whisper', 'auto', 'auto'],
    ['web-speech', 'es', 'es'],
    ['whisper', 'custom', 'sv'],
  ])('saves the STT language for %s (%s)', async (engine, choice, expected) => {
    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), stt: { ...config.stt, engine } });
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Speech-to-Text language'), { target: { value: choice } });
    if (choice === 'custom') {
      fireEvent.change(screen.getByLabelText('Custom language code'), { target: { value: expected } });
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save & Reconcile' })));

    expect(voiceApi.updateVoiceConfig.mock.calls[0][0].stt.language).toBe(expected);
  });

  it('asks before navigating away with an unsaved edit and discards on confirm', async () => {
    const router = createMemoryRouter([
      { path: '/settings/voice', element: <VoiceTab /> },
      { path: '/elsewhere', element: <div>Elsewhere</div> },
    ], { initialEntries: ['/settings/voice'] });
    render(<RouterProvider router={router} />);
    fireEvent.change(await screen.findByLabelText(/Hotkey/i), { target: { value: 'F9' } });
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(screen.getByText('Discard your unsaved voice settings?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByText('Elsewhere');
  });

  it('asks before navigating away with an edit made only in guided setup', async () => {
    const router = createMemoryRouter([
      { path: '/settings/voice', element: <VoiceTab startGuided /> },
      { path: '/elsewhere', element: <div>Elsewhere</div> },
    ], { initialEntries: ['/settings/voice'] });
    render(<RouterProvider router={router} />);
    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    const optional = within(guide).getByRole('button', { name: /Realtime speech and animated avatar/ });
    if (optional.getAttribute('aria-expanded') === 'false') fireEvent.click(optional);
    fireEvent.click(within(guide).getByRole('checkbox', { name: 'Enable realtime speech-to-speech calls' }));
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(screen.getByText('Discard your unsaved voice settings?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByText('Elsewhere');
  });

  it('keeps an unsaved advanced edit in the same section when guided setup saves a different field', async () => {
    getProviders.mockResolvedValue({ providers: [{ id: 'lmstudio', name: 'LM Studio', type: 'api', models: ['test-brain'] }] });
    voiceApi.updateVoiceConfig.mockImplementationOnce(async (next) => ({
      config: { ...structuredClone(config), ...next, llm: { ...config.llm, ...next.llm } }, reconciliation: { skipped: true },
    }));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('System prompt'), { target: { value: 'unsaved prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open guided setup' }));
    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    await within(guide).findByRole('option', { name: 'test-brain' });
    fireEvent.change(within(guide).getByLabelText('LLM model'), { target: { value: 'test-brain' } });
    await act(async () => fireEvent.click(within(guide).getByRole('button', { name: 'Enable Voice' })));
    expect(voiceApi.updateVoiceConfig).toHaveBeenCalledWith({ stt: { engine: 'whisper' }, enabled: true, llm: { model: 'test-brain' } }, { silent: true, setup: true });
    fireEvent.click(within(guide).getByRole('button', { name: 'Advanced settings' }));
    expect(await screen.findByLabelText('System prompt')).toHaveValue('unsaved prompt');
    voiceApi.updateVoiceConfig.mockClear();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save/ })));
    expect(voiceApi.updateVoiceConfig.mock.calls[0][0].llm.systemPrompt).toBe('unsaved prompt');
  });

  it('adopts another session\'s change to an untouched section when guided setup saves', async () => {
    getProviders.mockResolvedValue({ providers: [{ id: 'lmstudio', name: 'LM Studio', type: 'api', models: ['test-brain'] }] });
    voiceApi.updateVoiceConfig.mockImplementationOnce(async (next) => ({
      config: { ...structuredClone(config), hotkey: 'F8', ...next, llm: { ...config.llm, ...next.llm } }, reconciliation: { skipped: true },
    }));
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    await screen.findByLabelText('System prompt');
    fireEvent.click(screen.getByRole('button', { name: 'Open guided setup' }));
    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    await within(guide).findByRole('option', { name: 'test-brain' });
    fireEvent.change(within(guide).getByLabelText('LLM model'), { target: { value: 'test-brain' } });
    await act(async () => fireEvent.click(within(guide).getByRole('button', { name: 'Enable Voice' })));
    fireEvent.click(within(guide).getByRole('button', { name: 'Advanced settings' }));
    await screen.findByLabelText('System prompt');
    voiceApi.updateVoiceConfig.mockClear();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save/ })));
    expect(voiceApi.updateVoiceConfig.mock.calls[0][0].hotkey).toBe('F8');
  });

  it.each([
    ['a first-time setup', {}, 'whisper'],
    ['an enabled install', { enabled: true }, 'web-speech'],
    ['an install that disabled Voice after using it', { everEnabled: true }, 'web-speech'],
  ])('selects the guided STT engine for %s', async (_name, saved, engine) => {
    voiceApi.getVoiceConfig.mockResolvedValue({ ...structuredClone(config), ...saved });
    render(<MemoryRouter><VoiceTab startGuided /></MemoryRouter>);
    const guide = await screen.findByRole('region', { name: 'Guided Voice setup' });
    expect(within(guide).getByRole('combobox', { name: 'Speech-to-Text engine' })).toHaveValue(engine);
    expect(await within(guide).findByText(engine === 'whisper'
      ? /transcribed there by Whisper/
      : /sends recordings to its maker's speech service/)).toBeInTheDocument();
  });

  it('offers an on-device speech install and reports the result', async () => {
    let status = 'downloadable';
    const Recognition = function Recognition() {};
    Recognition.available = vi.fn(async () => status);
    Recognition.install = vi.fn(async () => { status = 'available'; return true; });
    vi.stubGlobal('SpeechRecognition', Recognition);
    render(<MemoryRouter><VoiceTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Install on-device speech' }));
    expect(Recognition.install).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect(await screen.findByText('Speech stays on this device.')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
