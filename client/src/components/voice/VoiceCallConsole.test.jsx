import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({
  getVoiceRealtimeStatus: vi.fn(),
  updateVoiceConfig: vi.fn(),
  startRealtimeCall: vi.fn(),
  patchAvatarChannel: vi.fn(),
  updateLibrary: vi.fn(),
  activeChannel: null,
  socketHandlers: new Map(),
  socketEmit: vi.fn(),
  handsetProps: null,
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
vi.mock('../../services/apiVoiceAvatar', () => ({
  patchAvatarChannel: mocks.patchAvatarChannel,
}));
vi.mock('../../services/voiceRealtime', () => ({
  startRealtimeCall: mocks.startRealtimeCall,
}));
vi.mock('./useAvatarRuntime', () => ({
  useAvatarRuntime: () => ({ data: { supported: false }, error: null, updateData: vi.fn(), refetch: vi.fn() }),
}));
vi.mock('./useAvatarLibrary', async (original) => ({
  ...(await original()),
  useAvatarLibrary: () => ({ data: { channels: [], active: 0 }, updateData: mocks.updateLibrary }),
  activeChannelOf: () => mocks.activeChannel,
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
      data-appearance={appearanceRequest?.index}
      data-needs-rig={appearanceRequest?.needsRigPrompt ? 'true' : undefined}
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
    mocks.activeChannel = null;
    window.localStorage.clear();
  });

  it('switches the on-air channel renderer inline from the Video feed tab without leaving the tab', async () => {
    mocks.activeChannel = { index: 0, label: 'Operator', renderer: 'auto', rig: { humanoidAvatarId: 'h1', humanoidName: 'Nova' } };
    mocks.patchAvatarChannel.mockResolvedValue({ active: 0, channels: [] });
    renderConsole();

    expect(screen.queryByRole('button', { name: 'Manage channel renderer' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Still portrait' }));
    expect(mocks.patchAvatarChannel).toHaveBeenCalledWith(0, { renderer: 'still' });

    fireEvent.click(screen.getByRole('button', { name: '3D avatar' }));
    expect(mocks.patchAvatarChannel).toHaveBeenLastCalledWith(0, { renderer: 'rigged' });
    expect(screen.queryByTestId('avatar-channels-panel')).toBeNull();
  });

  it('opens the Channel Appearance drawer when selecting 3D avatar on a channel with no rig', () => {
    mocks.activeChannel = { index: 1, label: 'Research', renderer: 'auto' };
    renderConsole();

    fireEvent.click(screen.getByRole('button', { name: '3D avatar' }));
    expect(mocks.patchAvatarChannel).not.toHaveBeenCalled();
    const panel = screen.getByTestId('avatar-channels-panel');
    expect(panel).toHaveAttribute('data-appearance', '1');
    expect(panel).toHaveAttribute('data-needs-rig', 'true');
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
