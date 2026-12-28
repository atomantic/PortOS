import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({
  socket: {
    connected: true,
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  },
  fetchAvatarLibrary: vi.fn(),
  patchAvatarChannel: vi.fn(),
  saveAvatarChannels: vi.fn(),
  addAvatarToLibrary: vi.fn(),
  removeAvatarFromLibrary: vi.fn(),
  listHumanoidAvatars: vi.fn(),
  getVoiceRealtimeStatus: vi.fn(),
  updateVoiceConfig: vi.fn(),
  startRealtimeCall: vi.fn(),
}));

vi.mock('../../services/socket', () => ({ default: mocks.socket }));
vi.mock('../../services/apiVoice', () => ({
  getVoiceRealtimeStatus: mocks.getVoiceRealtimeStatus,
  updateVoiceConfig: mocks.updateVoiceConfig,
}));
vi.mock('../../services/voiceRealtime', () => ({
  startRealtimeCall: mocks.startRealtimeCall,
}));
vi.mock('./useAvatarRuntime', () => ({
  useAvatarRuntime: () => ({ data: { supported: false }, error: null, updateData: vi.fn(), refetch: vi.fn() }),
}));
vi.mock('../../services/apiVoiceAvatar', () => ({
  fetchAvatarLibrary: mocks.fetchAvatarLibrary,
  patchAvatarChannel: mocks.patchAvatarChannel,
  saveAvatarChannels: mocks.saveAvatarChannels,
  addAvatarToLibrary: mocks.addAvatarToLibrary,
  removeAvatarFromLibrary: mocks.removeAvatarFromLibrary,
}));
vi.mock('../../services/apiHumanoidAvatars', async (original) => ({
  ...(await original()),
  listHumanoidAvatars: mocks.listHumanoidAvatars,
}));
vi.mock('../../hooks/useVoiceLlmResidency', () => ({ default: () => null }));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({ providers: [], availableModels: [] }) }));
vi.mock('../../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}) }));
vi.mock('../../hooks/useImageEditChoices.js', () => ({ default: () => [] }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('./SatPhoneHandset', () => ({ default: () => <div data-testid="satphone-handset" /> }));
vi.mock('./AvatarRuntimeSettings', () => ({ default: () => <div data-testid="avatar-runtime-settings" /> }));
vi.mock('./ChannelBrainPicker', () => ({ default: () => <div data-testid="channel-brain-picker" /> }));
vi.mock('./VoicePicker', () => ({ default: () => <div data-testid="voice-picker" /> }));
vi.mock('../imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('./RiggedAvatarAuthoring.jsx', () => ({
  default: ({ avatarFilename, onSelectRig }) => (
    <div data-testid="rigged-avatar-authoring" data-avatar={avatarFilename || ''}>
      <button type="button" onClick={() => onSelectRig?.({ mediaKey: 'rebuilt.glb' }).catch(() => {})}>
        Use this 3D avatar
      </button>
    </div>
  ),
}));

import VoiceCallConsole from './VoiceCallConsole';

const renderConsole = () => render(
  <MemoryRouter initialEntries={['/voice/call']}>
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
    />
  </MemoryRouter>,
);

describe('VoiceCallConsole stale-rig handoff to Channel Appearance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('preserves still renderer, carries actionable facial-shapes error and replacement guidance, and activates 3D mode after portrait build', async () => {
    let stored = {
      collectionId: 'avatars',
      collectionName: 'Avatars',
      avatars: [{ filename: 'face.png', addedAt: '2026-11-27T00:00:00.000Z' }],
      active: 0,
      channels: [
        { label: 'Alpha', avatar: 'face.png', renderer: 'still', rig: { mediaKey: 'avatar.glb' } },
        ...Array.from({ length: 5 }, () => ({ label: '', avatar: null })),
      ],
    };
    mocks.fetchAvatarLibrary.mockImplementation(async () => stored);
    mocks.listHumanoidAvatars.mockResolvedValue({ avatars: [] });
    mocks.patchAvatarChannel
      .mockRejectedValueOnce(new Error('OpenXR targets missing'))
      .mockImplementationOnce(async (index, fields) => {
        stored = {
          ...stored,
          channels: stored.channels.map((channel, i) => (i === index ? { ...channel, ...fields } : channel)),
        };
        return stored;
      });

    renderConsole();

    const threeDButton = await screen.findByRole('button', { name: '3D avatar' });
    expect(screen.getByRole('button', { name: 'Still portrait', pressed: true })).toBeEnabled();

    fireEvent.click(threeDButton);

    const drawer = await screen.findByRole('dialog', { name: 'Channel Appearance' });
    expect(mocks.patchAvatarChannel).toHaveBeenCalledWith(0, { renderer: 'rigged' }, { silent: true });
    expect(within(drawer).getByRole('alert')).toHaveTextContent('facial animation shapes');
    expect(within(drawer).getByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeInTheDocument();
    expect(await within(drawer).findByText(/No saved humanoids yet/)).toBeInTheDocument();
    expect(within(drawer).getByRole('link', { name: 'Create or import humanoid for channel 1' })).toHaveAttribute('href', '/3d/avatars?channel=1');
    expect(within(drawer).getByRole('button', { name: 'Still portrait' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Video feed/, hidden: true })).toHaveTextContent('Still portrait');

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Build from portrait' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Use this 3D avatar' }));

    await waitFor(() => expect(mocks.patchAvatarChannel).toHaveBeenLastCalledWith(
      0,
      { renderer: 'rigged', rig: { mediaKey: 'rebuilt.glb' } },
      { silent: true },
    ));
    await waitFor(() => expect(within(drawer).getByRole('button', { name: '3D avatar' })).toHaveAttribute('aria-pressed', 'true'));
    expect(within(drawer).queryByRole('alert')).toBeNull();
    expect(within(drawer).queryByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeNull();

    fireEvent.click(within(drawer).getByRole('button', { name: 'Close channel appearance' }));
    expect(screen.getByRole('button', { name: /Video feed/ })).toHaveTextContent('3D avatar');
  });
});
