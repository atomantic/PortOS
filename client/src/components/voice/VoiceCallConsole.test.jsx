import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({
  getVoiceRealtimeStatus: vi.fn(),
  updateVoiceConfig: vi.fn(),
  startRealtimeCall: vi.fn(),
  socketHandlers: new Map(),
  socketEmit: vi.fn(),
  handsetProps: null,
  library: null,
  runtime: { data: { supported: false }, error: null, updateData: vi.fn(), refetch: vi.fn() },
  patchChannel: vi.fn(),
}));

vi.mock('../../services/socket', () => ({
  default: {
    connected: true,
    emit: mocks.socketEmit,
    on: (event, fn) => mocks.socketHandlers.set(event, fn),
    off: vi.fn(),
  },
}));

vi.mock('../../services/apiVoice', () => ({
  getVoiceRealtimeStatus: mocks.getVoiceRealtimeStatus,
  updateVoiceConfig: mocks.updateVoiceConfig,
}));
vi.mock('../../services/voiceRealtime', () => ({
  startRealtimeCall: mocks.startRealtimeCall,
}));
vi.mock('./useAvatarRuntime', () => ({
  useAvatarRuntime: () => mocks.runtime,
}));
vi.mock('../../services/apiVoiceAvatar', () => ({ patchAvatarChannel: mocks.patchChannel }));
vi.mock('./useAvatarLibrary', async (original) => ({
  ...(await original()),
  useAvatarLibrary: () => mocks.library,
  channelLlm: (_ch, provider, model) => ({ provider, model }),
}));
vi.mock('../../hooks/useVoiceLlmResidency', () => ({
  default: () => null,
}));
vi.mock('./SatPhoneHandset', () => ({
  default: (props) => {
    mocks.handsetProps = props;
    return <div data-testid="satphone-handset" />;
  },
}));
vi.mock('./AvatarRuntimeSettings', () => ({
  default: () => <div data-testid="avatar-runtime-settings" />,
}));
vi.mock('./ChannelBrainPicker', () => ({
  default: () => <div data-testid="channel-brain-picker" />,
}));
vi.mock('./AvatarChannelsPanel', () => ({
  default: ({ tuneRequest, appearanceRequest }) => (
    <div
      data-testid="avatar-channels-panel"
      data-tune={tuneRequest?.index}
      data-appearance-index={appearanceRequest?.index}
      data-appearance-prompt={appearanceRequest ? String(Boolean(appearanceRequest.needsRigPrompt)) : undefined}
      data-appearance-error={appearanceRequest?.rigError || undefined}
    />
  ),
}));

import VoiceCallConsole from './VoiceCallConsole';

const consoleWith = (props = {}, path = '/voice/call') => (
  <MemoryRouter initialEntries={[path]}>
    <VoiceCallConsole
      stage="idle"
      history={[]}
      interimTranscript=""
      capturing={false}
      handsFree={false}
      canChangeMicMode
      hotkey="Space"
      draft=""
      onDraft={vi.fn()}
      onSend={vi.fn()}
      onMic={vi.fn()}
      onMode={vi.fn()}
      onInterrupt={vi.fn()}
      onEnd={vi.fn()}
      onClear={vi.fn()}
      voiceLabel="Piper"
      llmProvider="ollama"
      llmModel="auto"
      onLlmSaved={vi.fn()}
      agentDefaults={{}}
      images={[]}
      {...props}
    />
  </MemoryRouter>
);
const renderConsole = (props) => render(consoleWith(props));

describe('VoiceCallConsole', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.library = { data: { channels: [], active: 0 }, updateData: vi.fn(), refetch: vi.fn() };
    mocks.runtime = { data: { supported: false }, error: null, updateData: vi.fn(), refetch: vi.fn() };
  });

  it('opens the requested channel for tuning from the avatar editor', async () => {
    render(consoleWith({}, '/voice/call?tune=4'));
    expect(await screen.findByTestId('avatar-channels-panel')).toHaveAttribute('data-tune', '3');
  });

  it('opens the Realtime voice station tab and keeps an active call mounted across tab switches', async () => {
    const stop = vi.fn();
    mocks.startRealtimeCall.mockResolvedValue({ stop, interrupt: vi.fn() });
    mocks.getVoiceRealtimeStatus.mockResolvedValue({
      enabled: true,
      installed: true,
      size: '4B',
      home: '/models/sophon',
      parts: { python: true, engine: true, weights: true },
    });
    renderConsole();

    const tab = screen.getByRole('button', { name: /Realtime voice/ });
    expect(tab).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-expanded', 'true');
    const startBtn = await screen.findByRole('button', { name: 'Start realtime call' });
    expect(screen.queryByTestId('avatar-runtime-settings')).toBeNull();
    fireEvent.click(startBtn);
    await screen.findByRole('button', { name: 'Hang up' });

    fireEvent.click(screen.getByRole('button', { name: /Voice brain/ }));
    expect(tab).toHaveAttribute('aria-expanded', 'false');
    expect(stop).not.toHaveBeenCalled();
  });

  it('keeps a channel switch when an earlier video selection finishes late', async () => {
    const pending = Promise.withResolvers();
    mocks.patchChannel.mockReturnValueOnce(pending.promise);
    const channels = [{ label: 'A' }, { label: 'B', renderer: 'still' }];
    mocks.library.data = { active: 0, channels };
    const { rerender } = renderConsole();
    const still = screen.getByRole('button', { name: 'Still portrait' });
    fireEvent.click(still);
    expect(still).toBeDisabled();
    expect(mocks.patchChannel).toHaveBeenCalledWith(0, { renderer: 'still' }, { silent: true });
    mocks.library.data = { active: 1, channels };
    rerender(consoleWith());
    await act(async () => pending.resolve({ active: 0, channels }));
    expect(mocks.library.updateData).not.toHaveBeenCalled();
    expect(mocks.library.refetch).toHaveBeenCalledOnce();
    expect(screen.getByRole('region', { name: 'Video feed for channel 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Still portrait', pressed: true })).toBeEnabled();
  });

  it('renders canonical renderer labels in order and derives Video feed chip status from the shared helper', () => {
    mocks.library.data = { active: 0, channels: [{ label: 'Alpha', renderer: 'auto' }] };
    const { rerender } = renderConsole();

    const group = screen.getByRole('group', { name: 'Video source' });
    const labels = within(group).getAllByRole('button').map((button) => button.textContent);
    expect(labels).toEqual(['Automatic', 'Still portrait', '3D avatar']);
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('Automatic');

    mocks.runtime = { data: { supported: true, phase: 'running' }, error: null, updateData: vi.fn(), refetch: vi.fn() };
    rerender(consoleWith());
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('Automatic · Live');

    mocks.library.data = { active: 0, channels: [{ label: 'Alpha', renderer: 'still' }] };
    rerender(consoleWith());
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('Still portrait');

    mocks.library.data = { active: 0, channels: [{ label: 'Alpha', renderer: 'rigged', rig: { humanoidAvatarId: 'h1', humanoidName: 'Nova' } }] };
    rerender(consoleWith());
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('3D avatar');

    mocks.library.data = { active: 0, channels: [{ label: 'Alpha', renderer: 'rigged', rig: { humanoidAvatarId: 'h1', unavailable: true } }] };
    rerender(consoleWith());
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('3D unavailable');
  });

  it('opens Channel Appearance with a rig prompt when selecting 3D avatar without a saved rig', async () => {
    mocks.library.data = { active: 1, channels: [{ label: 'A' }, { label: 'B', renderer: 'auto' }] };
    renderConsole();

    fireEvent.click(screen.getByRole('button', { name: '3D avatar' }));

    const panel = await screen.findByTestId('avatar-channels-panel');
    expect(panel).toHaveAttribute('data-appearance-index', '1');
    expect(panel).toHaveAttribute('data-appearance-prompt', 'true');
    expect(mocks.patchChannel).not.toHaveBeenCalled();
  });

  it('hands off to Channel Appearance with a rig prompt after a failed rig check', async () => {
    mocks.library.data = { active: 0, channels: [{ renderer: 'still', rig: { mediaKey: 'avatar.glb' } }] };
    mocks.patchChannel.mockRejectedValueOnce(new Error('OpenXR targets missing'));
    renderConsole();

    fireEvent.click(screen.getByRole('button', { name: '3D avatar' }));

    const panel = await screen.findByTestId('avatar-channels-panel');
    expect(panel).toHaveAttribute('data-appearance-index', '0');
    expect(panel).toHaveAttribute('data-appearance-prompt', 'true');
    expect(panel).toHaveAttribute('data-appearance-error', expect.stringContaining('facial animation shapes'));
    expect(mocks.library.updateData).not.toHaveBeenCalled();
  });

  it('opens Channel Appearance from Change model without forcing the missing-rig prompt and clears stale handoff on tab switch', async () => {
    mocks.library.data = { active: 0, channels: [{ renderer: 'rigged', rig: { humanoidAvatarId: 'h1', humanoidName: 'Nova' } }] };
    renderConsole();

    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));

    const panel = await screen.findByTestId('avatar-channels-panel');
    expect(panel).toHaveAttribute('data-appearance-index', '0');
    expect(panel).toHaveAttribute('data-appearance-prompt', 'false');

    fireEvent.click(screen.getByRole('button', { name: /Video feed/ }));
    fireEvent.click(screen.getByRole('button', { name: /Channels/ }));
    await waitFor(() => {
      expect(screen.getByTestId('avatar-channels-panel')).not.toHaveAttribute('data-appearance-index');
    });
  });

  it('leaves a reader who scrolled back in the log where they are while words arrive, until they send something (#26052)', () => {
    const history = [{ role: 'user', text: 'first', at: 1 }];
    const { rerender } = renderConsole({ history });
    const well = screen.getByRole('log', { name: 'Transmission log' }).parentElement;
    let height = 900;
    Object.defineProperty(well, 'clientHeight', { value: 200 });
    Object.defineProperty(well, 'scrollHeight', { get: () => height });
    const show = (props) => { height += 20; rerender(consoleWith({ history, ...props })); };

    show({ interimTranscript: 'some' });
    expect(well.scrollTop).toBe(920);
    well.scrollTop = 300;
    fireEvent.scroll(well);
    show({ interimTranscript: 'some words' });
    show({ history: [...history, { role: 'assistant', text: 'second', at: 2 }] });
    expect(well.scrollTop).toBe(300);

    act(() => mocks.handsetProps.onSend());
    show({ history: [...history, { role: 'user', text: 'mine', at: 3 }] });
    expect(well.scrollTop).toBe(980);
  });

  it('shows server and app stage timings in the Transmission log while the timing toggle is on', () => {
    renderConsole({ history: [{ role: 'user', text: 'hello', at: 1 }] });
    const toggle = screen.getByRole('button', { name: 'Stage timings' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(mocks.socketEmit).toHaveBeenCalledWith('voice:debug:timing', { enabled: true });
    act(() => mocks.socketHandlers.get('voice:timing')({ turnId: 't1', label: 'stt.done 812ms chars=5', ms: 830 }));
    const log = screen.getByRole('log', { name: 'Transmission log' });
    expect(log).toHaveTextContent('+830ms srv stt.done 812ms chars=5');
    expect(log.textContent.indexOf('hello')).toBeLessThan(log.textContent.indexOf('stt.done'));

    fireEvent.click(toggle);
    expect(mocks.socketEmit).toHaveBeenLastCalledWith('voice:debug:timing', { enabled: false });
    expect(log).not.toHaveTextContent('stt.done');
  });

  it('docks the handset over the log without the station settings, which stay on the Voice Call page', () => {
    renderConsole({ layout: 'dock', history: [{ role: 'agent', text: 'Queue is clear.', at: 1 }] });

    expect(screen.getByRole('region', { name: 'PortOS call console' })).toBeInTheDocument();
    expect(screen.getByTestId('satphone-handset')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Station settings' })).toBeNull();
    expect(screen.queryByTestId('avatar-runtime-settings')).toBeNull();
    // The handset's brain and channel-tune shortcuts open station panels, so a
    // docked handset offers neither rather than a control that does nothing.
    expect(mocks.handsetProps.onOpenBrain).toBeUndefined();
    expect(mocks.handsetProps.onTuneChannel).toBeUndefined();
    expect(mocks.handsetProps.brainExpanded).toBe(false);
    expect(screen.getByRole('log', { name: 'Transmission log' })).toHaveTextContent('Queue is clear.');
  });

  it('keeps the station settings beside the handset on the page layout', () => {
    renderConsole();

    expect(screen.getByRole('group', { name: 'Station settings' })).toBeInTheDocument();
    expect(typeof mocks.handsetProps.onOpenBrain).toBe('function');
    expect(typeof mocks.handsetProps.onTuneChannel).toBe('function');
  });
});
