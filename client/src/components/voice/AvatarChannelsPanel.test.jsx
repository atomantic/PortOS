import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => {
  const handlers = new Map();
  return {
    handlers,
    socket: {
      on: vi.fn((event, handler) => handlers.set(event, handler)),
      off: vi.fn(),
      emit: vi.fn(),
      connected: true,
    },
  };
});

vi.mock('../../services/socket', () => ({ default: mocks.socket }));
vi.mock('../../services/apiHumanoidAvatars', async (original) => ({
  ...(await original()),
  listHumanoidAvatars: vi.fn(),
}));
vi.mock('../../services/apiVoiceAvatar', () => ({
  fetchAvatarLibrary: vi.fn(),
  addAvatarToLibrary: vi.fn(),
  removeAvatarFromLibrary: vi.fn(),
  saveAvatarChannels: vi.fn(),
  patchAvatarChannel: vi.fn(),
}));
// The tuning panel's pickers fetch voices and providers; the panel test only drives its own fields.
vi.mock('./VoicePicker', () => ({
  default: ({ value, onChange, placeholder }) => (
    <button type="button" onClick={() => onChange('piper:test-voice')}>{value || placeholder}</button>
  ),
}));
vi.mock('../../services/apiImageVideo', async (original) => ({
  ...(await original()),
  generateImage: vi.fn(),
  listImageVariants: vi.fn(),
  previewImagePrompt: vi.fn(),
}));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({ providers: [], availableModels: [] }) }));
vi.mock('../../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}) }));
vi.mock('../../hooks/useImageEditChoices.js', () => ({ default: () => [] }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
// The job thumb reports the finished render's filename as the real one does on completion.
vi.mock('../pipeline/MediaJobThumb', () => ({
  default: ({ jobId, onFilename }) => (
    <button type="button" onClick={() => onFilename?.('rendered.png')}>{`job ${jobId}`}</button>
  ),
}));
vi.mock('./RiggedAvatarAuthoring.jsx', () => ({
  default: ({ avatarFilename, defaultOpen, onSelectRig }) => (
    <div data-testid="rigged-avatar-authoring" data-avatar={avatarFilename || ''} data-open={String(Boolean(defaultOpen))}>
      Rigged authoring
      <button type="button" onClick={() => onSelectRig?.({ mediaKey: 'rebuilt.glb' }).catch(() => {})}>
        Use built 3D avatar
      </button>
    </div>
  ),
}));
vi.mock('../imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect }) => (open
    ? <button type="button" onClick={() => onSelect({ filename: 'gallery.png' })}>Pick gallery.png</button>
    : null),
}));

import AvatarChannelsPanel from './AvatarChannelsPanel';
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars';
import portraitUrl from './call-portrait.webp';
import { CONVERSATIONAL_GEMMA } from '../../../../server/lib/voice/modelCatalog.js';
import { mergeChannelAgentPatch } from '../../../../server/lib/voice/channels.js';
import {
  addAvatarToLibrary, fetchAvatarLibrary, patchAvatarChannel, removeAvatarFromLibrary, saveAvatarChannels,
} from '../../services/apiVoiceAvatar';

import { listImageVariants, previewImagePrompt, generateImage } from '../../services/apiImageVideo';
const library = (overrides = {}) => ({
  collectionId: 'avatars',
  collectionName: 'Avatars',
  avatars: [{ filename: 'face.png', addedAt: '2026-11-27T00:00:00.000Z' }],
  active: 0,
  channels: Array.from({ length: 6 }, () => ({ label: '', avatar: null })),
  ...overrides,
});

const renderPanel = (props = {}) => render(<MemoryRouter><AvatarChannelsPanel {...props} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  fetchAvatarLibrary.mockResolvedValue(library());
  listHumanoidAvatars.mockResolvedValue({ avatars: [] });
});

// Mirrors the server: a channel edit merges into the stored channels.
let stored;
const patchStored = async (index, { agent, ...fields }) => {
  stored = {
    ...stored,
    channels: stored.channels.map((channel, i) => (i !== index ? channel : {
      ...channel, ...fields, ...(agent !== undefined && { agent: mergeChannelAgentPatch(channel.agent, agent) }),
    })),
  };
  return stored;
};

it('renders six compact channel rows without inline 3D setup, assigns an avatar in the drawer, names a channel and puts it on air', async () => {
  stored = library();
  patchAvatarChannel.mockImplementation(patchStored);
  saveAvatarChannels.mockImplementation(async (patch) => ({ ...stored, active: patch.active ?? stored.active }));
  renderPanel();
  const channels = await screen.findByRole('list', { name: 'Transceiver channels' });
  expect(within(channels).getAllByRole('listitem')).toHaveLength(6);
  expect(screen.queryByTestId('rigged-avatar-authoring')).toBeNull();
  expect(screen.queryByText(/Use a saved humanoid or select/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Appearance for channel 3' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  const picker = within(drawer).getByRole('group', { name: 'Avatars for channel 3' });
  fireEvent.click(within(picker).getByRole('button', { name: 'Assign avatar 1' }));
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenCalledWith(2, { avatar: 'face.png' }));

  fireEvent.click(within(drawer).getByRole('button', { name: 'Close channel appearance' }));
  const name = screen.getByLabelText('Channel 3 name');
  fireEvent.change(name, { target: { value: 'Scout' } });
  fireEvent.blur(name);
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(2, { label: 'Scout' }));
  await waitFor(() => expect(name).toHaveValue('Scout'));

  fireEvent.click(screen.getByRole('button', { name: 'CH3' }));
  await waitFor(() => expect(saveAvatarChannels).toHaveBeenLastCalledWith({ active: 2 }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'CH3' })).toHaveAttribute('aria-pressed', 'true'));
});

it('falls back to the default portrait when the channel thumbnail and original are missing', async () => {
  const channels = library().channels;
  channels[0].avatar = 'face.png';
  fetchAvatarLibrary.mockResolvedValue(library({ channels }));
  renderPanel();

  const list = await screen.findByRole('list', { name: 'Transceiver channels' });
  const firstRow = within(list).getAllByRole('listitem')[0];
  const image = within(firstRow).getByRole('presentation');
  expect(image).toHaveAttribute('src', '/data/image-thumbnails/face.webp');
  fireEvent.error(image);
  expect(image).toHaveAttribute('src', '/data/images/face.png');
  fireEvent.error(image);
  expect(image).toHaveAttribute('src', portraitUrl);
});

it('sends overlapping edits to different channels as separate merges without waiting on each other', async () => {
  stored = library();
  let finishNameSave;
  patchAvatarChannel.mockImplementationOnce((index, patch) => new Promise((resolve) => {
    finishNameSave = () => resolve(patchStored(index, patch));
  })).mockImplementation(patchStored);

  renderPanel();
  const name = await screen.findByLabelText('Channel 1 name');
  fireEvent.change(name, { target: { value: 'Scout' } });
  fireEvent.blur(name);
  fireEvent.click(screen.getByRole('button', { name: 'Appearance for channel 2' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Assign avatar 1' }));
  });
  expect(patchAvatarChannel).toHaveBeenCalledWith(0, { label: 'Scout' });
  expect(patchAvatarChannel).toHaveBeenCalledWith(1, { avatar: 'face.png' });
  await act(async () => { finishNameSave(); });

  expect(name).toHaveValue('Scout');
  expect(screen.getByRole('button', { name: 'Assign avatar 1' })).toHaveAttribute('aria-pressed', 'true');
});

it('tunes one channel\'s agent and falls back to the defaults', async () => {
  stored = library();
  patchAvatarChannel.mockImplementation(patchStored);
  render(
    <MemoryRouter>
      <AvatarChannelsPanel agentDefaults={{ personality: { name: 'Base', speechStyle: 'brief', traits: ['warm'] }, provider: 'ollama', model: CONVERSATIONAL_GEMMA.id, voiceLabel: 'base-voice' }} />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Tune the agent on channel 2' }));
  const editor = screen.getByRole('group', { name: 'Agent for channel 2' });
  expect(within(editor).getByLabelText('Name')).toHaveAttribute('placeholder', 'Base');
  expect(within(editor).getByRole('button', { name: 'Default (Conversational Gemma 4 31B)' })).toBeInTheDocument();

  fireEvent.click(within(editor).getByRole('button', { name: 'Default (base-voice)' }));
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(1, { agent: { voiceId: 'piper:test-voice' } }));

  const styles = within(editor).getByRole('group', { name: 'Speech style for channel 2' });
  fireEvent.click(within(styles).getByRole('button', { name: 'dry and witty' }));
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(1, { agent: { speechStyle: 'dry and witty' } }));

  // Tapping a trait while inheriting starts this channel's list from the defaults, and two
  // quick toggles before the first save answers both land.
  // The server applies edits in arrival order and answers in that order.
  const held = [];
  const hold = (index, patch) => {
    const snapshot = patchStored(index, patch);
    return new Promise((resolve) => { held.push(() => resolve(snapshot)); });
  };
  patchAvatarChannel.mockImplementationOnce(hold).mockImplementationOnce(hold);
  const traits = within(editor).getByRole('group', { name: 'Traits for channel 2' });
  fireEvent.click(within(traits).getByRole('button', { name: 'curious' }));
  fireEvent.click(within(traits).getByRole('button', { name: 'witty' }));
  expect(patchAvatarChannel.mock.calls.at(-1)[1]).toEqual({ agent: { traits: ['warm', 'curious', 'witty'] } });
  await act(async () => { held[0](); });
  expect(within(traits).getByRole('button', { name: 'witty' })).toHaveAttribute('aria-pressed', 'true');
  await act(async () => { held[1](); });
  expect(within(traits).getByRole('button', { name: 'witty' })).toHaveAttribute('aria-pressed', 'true');
  expect(await screen.findByRole('button', { name: 'Tune the agent on channel 2' })).toHaveTextContent('3');

  fireEvent.click(within(editor).getByRole('button', { name: 'Use defaults' }));
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(1, { agent: null }));
  await waitFor(() => expect(within(editor).queryByRole('button', { name: 'Use defaults' })).toBeNull());
});

it('generates a square avatar from the prompt as written and files it into the collection', async () => {
  generateImage.mockResolvedValue({ jobId: 'job-1' });
  addAvatarToLibrary.mockResolvedValue(library({
    avatars: [{ filename: 'rendered.png', addedAt: '2026-11-27T01:00:00.000Z' }, ...library().avatars],
  }));
  renderPanel();
  const prompt = await screen.findByLabelText('Create an avatar');
  fireEvent.change(prompt, { target: { value: 'A weathered radio operator' } });
  fireEvent.click(screen.getByRole('button', { name: 'Generate avatar' }));
  await waitFor(() => expect(generateImage).toHaveBeenCalledWith({
    prompt: 'A weathered radio operator', width: 1024, height: 1024, collectionName: 'Avatars',
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'job job-1' }));
  await waitFor(() => expect(addAvatarToLibrary).toHaveBeenCalledWith('rendered.png'));
  expect(await screen.findByRole('heading', { name: 'Avatars (2)' })).toBeInTheDocument();
});

it('adds a gallery image and removes an avatar after an inline confirmation', async () => {
  addAvatarToLibrary.mockResolvedValue(library({
    avatars: [...library().avatars, { filename: 'gallery.png', addedAt: '2026-11-26T00:00:00.000Z' }],
  }));
  removeAvatarFromLibrary.mockResolvedValue(library({ avatars: [] }));
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Add from gallery' }));
  fireEvent.click(screen.getByRole('button', { name: 'Pick gallery.png' }));
  await waitFor(() => expect(addAvatarToLibrary).toHaveBeenCalledWith('gallery.png'));
  expect(await screen.findByRole('heading', { name: 'Avatars (2)' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Remove avatar 1 from the collection' }));
  expect(removeAvatarFromLibrary).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(removeAvatarFromLibrary).toHaveBeenCalledWith('face.png'));
  expect(await screen.findByRole('heading', { name: 'Avatars (0)' })).toBeInTheDocument();
});

it('guards against duplicate avatar generation submits and keeps confirmation open on remove failure', async () => {
  let resolveGen;
  generateImage.mockImplementation(() => new Promise((resolve) => { resolveGen = resolve; }));
  removeAvatarFromLibrary.mockRejectedValue(new Error('Disk busy'));

  renderPanel();
  const prompt = await screen.findByLabelText('Create an avatar');
  fireEvent.change(prompt, { target: { value: 'Radio operator' } });
  const form = prompt.closest('form');
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(generateImage).toHaveBeenCalledTimes(1);
  resolveGen({ jobId: 'job-2' });
  await screen.findByRole('button', { name: 'job job-2' });

  fireEvent.click(screen.getByRole('button', { name: 'Remove avatar 1 from the collection' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(removeAvatarFromLibrary).toHaveBeenCalledWith('face.png'));
  expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
});

it('opens the standard editor from the avatar gallery and files the edited image without retuning a channel', async () => {
  listImageVariants.mockResolvedValue({ items: [{ filename: 'face.png', width: 1024, height: 1024, prompt: 'A catalogued portrait' }] });
  previewImagePrompt.mockResolvedValue({
    sentPrompt: 'Change the jacket', reviewedReferenceImage: 'data:image/png;base64,AA==',
    reviewedReferenceDigest: 'test-reference', reviewedPromptDigest: 'test-prompt',
  });
  generateImage.mockResolvedValue({ jobId: 'avatar-edit', position: 1 });
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Open avatar 1 in media editor' }));
  const dialog = await screen.findByRole('dialog', { name: 'Media viewer — face.png' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'More tools...' }));
  const menu = screen.getByRole('menu', { name: 'More tools...' });
  expect(await within(menu).findByRole('menuitem', { name: 'Refine Prompt' })).toBeInTheDocument();
  fireEvent.keyDown(menu, { key: 'Escape' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Edit', exact: true }));
  const instruction = within(dialog).getByLabelText('What should change?');
  const submit = within(instruction.closest('form')).getByRole('button', { name: 'Create edit', exact: true });
  fireEvent.change(instruction, { target: { value: 'Change the jacket' } });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({
    collectionName: 'Avatars', referenceImageFiles: ['face.png'], prompt: 'Change the jacket', quickEdit: true,
  }), { silent: true }));
  expect(patchAvatarChannel).not.toHaveBeenCalled();

  // Editing stays durable on the server even if the modal or panel closes.
  // Its filing event refreshes every mounted copy from the collection.
  fetchAvatarLibrary.mockResolvedValue(library({ avatars: [{ filename: 'edit.png' }, { filename: 'face.png' }] }));
  await act(async () => { mocks.handlers.get('voice:avatar:library:changed')?.(); });
  expect(await screen.findByRole('heading', { name: 'Avatars (2)' })).toBeInTheDocument();
});

it('shows compact renderer badges on rows and plain-language 3D avatar status inside the drawer instead of raw rig mediaKey strings', async () => {
  const channels = library().channels;
  channels[0] = { label: 'Radio', avatar: 'face.png', renderer: 'auto', rig: { mediaKey: 'raw-mesh-1234.glb' } };
  channels[1] = { label: 'Humanoid', avatar: 'face.png', renderer: 'rigged', rig: { humanoidAvatarId: 'humanoid-abc', humanoidName: 'Nova' } };
  channels[2] = { label: 'Ops', avatar: 'face.png', renderer: 'still' };
  fetchAvatarLibrary.mockResolvedValue(library({ channels }));
  renderPanel();

  expect(await screen.findByText('3D: Nova')).toBeInTheDocument();
  expect(screen.getByText('Still')).toBeInTheDocument();
  expect(screen.queryByText(/Rig:/)).not.toBeInTheDocument();
  expect(screen.queryByText(/raw-mesh-1234\.glb/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Appearance for channel 1' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  await within(drawer).findByText(/No saved humanoids yet/);
  const readyBadge = within(drawer).getByText('3D avatar ready');
  expect(readyBadge).toHaveAttribute('title', 'raw-mesh-1234.glb');
  expect(within(drawer).queryByText(/raw-mesh-1234\.glb/)).not.toBeInTheDocument();

  // Switching to Build from portrait mounts RiggedAvatarAuthoring on demand.
  expect(within(drawer).queryByTestId('rigged-avatar-authoring')).toBeNull();
  fireEvent.click(within(drawer).getByRole('tab', { name: 'Build from portrait' }));
  expect(within(drawer).getByTestId('rigged-avatar-authoring')).toHaveAttribute('data-avatar', 'face.png');
  expect(within(drawer).getByTestId('rigged-avatar-authoring')).toHaveAttribute('data-open', 'true');
});

const humanoid = { id: 'avatar-studio', spec: { name: 'Studio host' }, build: { backend: 'metahuman', voiceLipSyncReady: true } };

it('recovers channel controls after a failed initial read and preserves the 3D rig when changing the fallback portrait', async () => {
  stored = library();
  stored.channels[0] = { label: 'Operator', avatar: null, renderer: 'rigged', rig: { humanoidAvatarId: humanoid.id } };
  fetchAvatarLibrary.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(stored);
  patchAvatarChannel.mockImplementation(patchStored);
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry channels' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Appearance for channel 1' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  expect(within(drawer).getByText('Changing the fallback portrait keeps your 3D avatar active.')).toBeInTheDocument();
  expect(within(drawer).queryByText(/detaches/)).toBeNull();

  fireEvent.click(within(drawer).getByRole('button', { name: 'Assign avatar 1' }));
  await waitFor(() => expect(patchAvatarChannel).toHaveBeenCalledWith(0, { avatar: 'face.png' }));
  expect(stored.channels[0]).toMatchObject({ avatar: 'face.png', renderer: 'rigged', rig: { humanoidAvatarId: humanoid.id } });
});

it('keeps 3D avatar selectable without a rig and prompts inside the drawer instead of failing', async () => {
  stored = library();
  fetchAvatarLibrary.mockResolvedValue(stored);
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Appearance for channel 1' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  await within(drawer).findByText(/No saved humanoids yet/);
  const threeDButton = within(drawer).getByRole('button', { name: '3D avatar' });
  expect(threeDButton).toBeEnabled();
  fireEvent.click(threeDButton);
  expect(within(drawer).getByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeInTheDocument();
  expect(patchAvatarChannel).not.toHaveBeenCalled();
});

it('opens one drawer on demand, previews the selected human and assigns only that channel while preserving its agent and portrait', async () => {
  stored = library();
  stored.channels[1] = { label: 'Radio', avatar: 'face.png', agent: { name: 'Guide', voiceId: 'piper:sample' } };
  fetchAvatarLibrary.mockResolvedValue(stored);
  listHumanoidAvatars.mockResolvedValue({ avatars: [
    humanoid,
    { id: 'partial', spec: { name: 'Static face' }, build: { backend: 'metahuman', lipSyncStatus: 'partial', voiceLipSyncReady: false } },
  ] });
  patchAvatarChannel.mockImplementation(patchStored);
  renderPanel();
  const first = await screen.findByRole('button', { name: 'Appearance for channel 1' });
  expect(listHumanoidAvatars).not.toHaveBeenCalled();
  fireEvent.click(first);
  expect(await screen.findByRole('option', { name: /Static face.*Needs lip sync/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Use on CH1' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Close channel appearance' }));
  fireEvent.click(screen.getByRole('button', { name: 'Appearance for channel 2' }));
  expect(first).toHaveAttribute('aria-expanded', 'false');
  fireEvent.change(await screen.findByLabelText('Humanoid for channel 2'), { target: { value: humanoid.id } });
  expect(screen.getByRole('link', { name: 'Preview Studio host in editor' })).toHaveAttribute('href', '/3d/avatars/avatar-studio?channel=2');
  expect(patchAvatarChannel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Use on CH2' }));
  expect(await screen.findByRole('link', { name: 'Edit humanoid for channel 2' })).toHaveAttribute('href', '/3d/avatars/avatar-studio?channel=2');
  expect(patchAvatarChannel).toHaveBeenCalledWith(1, { renderer: 'rigged', rig: { humanoidAvatarId: humanoid.id } }, { silent: true });
  expect(stored.channels[1]).toMatchObject({ label: 'Radio', avatar: 'face.png', agent: { name: 'Guide', voiceId: 'piper:sample' } });
  expect(stored.active).toBe(0);
  expect(saveAvatarChannels).not.toHaveBeenCalled();
});

it('offers a replacement for a missing rig and distinguishes a failed or invalid read from an empty library', async () => {
  stored = library();
  stored.channels[0].renderer = 'rigged';
  stored.channels[0].rig = { humanoidAvatarId: 'gone', unavailable: true };
  fetchAvatarLibrary.mockResolvedValue(stored);
  listHumanoidAvatars.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ avatars: [null] }).mockResolvedValueOnce({ avatars: [] });
  renderPanel();
  expect(await screen.findByText('3D unavailable')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Appearance for channel 1' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  expect(within(drawer).getByText('3D avatar unavailable')).toBeInTheDocument();
  expect(within(drawer).getByRole('link', { name: 'Create or import humanoid for channel 1' })).toHaveAttribute('href', '/3d/avatars?channel=1');
  fireEvent.click(await within(drawer).findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(listHumanoidAvatars).toHaveBeenCalledTimes(2));
  expect(within(drawer).getByRole('alert')).toHaveTextContent('Could not load saved humanoids');
  fireEvent.click(within(drawer).getByRole('button', { name: 'Retry' }));
  expect(await within(drawer).findByText(/No saved humanoids yet/)).toBeInTheDocument();
  expect(patchAvatarChannel).not.toHaveBeenCalled();
});

it('retains custom framing on reactivation, drops derived fields and keeps the current renderer after a rejected check', async () => {
  stored = library();
  const camera = { height: .4, target: [0, 1.5, 0] };
  stored.channels[2].renderer = 'still';
  stored.channels[2].rig = { humanoidAvatarId: humanoid.id, camera, humanoidName: 'Studio host', revision: 'a' };
  fetchAvatarLibrary.mockResolvedValue(stored);
  listHumanoidAvatars.mockResolvedValue({ avatars: [humanoid] });
  patchAvatarChannel.mockRejectedValueOnce(new Error('OpenXR targets missing')).mockImplementationOnce(patchStored);
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Appearance for channel 3' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  expect(within(drawer).getByText('Studio host')).toBeInTheDocument();
  const apply = await within(drawer).findByRole('button', { name: 'Use on CH3' });
  fireEvent.click(apply);
  expect(await within(drawer).findByRole('alert')).toHaveTextContent('facial animation shapes');
  expect(within(drawer).getByRole('button', { name: 'Still portrait' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(apply);
  expect(patchAvatarChannel).toHaveBeenLastCalledWith(2, { renderer: 'rigged', rig: { humanoidAvatarId: humanoid.id, camera } }, { silent: true });
  await waitFor(() => expect(within(drawer).getByRole('button', { name: '3D avatar' })).toHaveAttribute('aria-pressed', 'true'));
});

it('clears a choice removed in another tab instead of applying the next model', async () => {
  const other = { id: 'other', spec: { name: 'Guest' }, build: { backend: 'procedural' } };
  listHumanoidAvatars.mockResolvedValueOnce({ avatars: [humanoid, other] }).mockResolvedValue({ avatars: [other] });
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Appearance for channel 1' }));
  const select = await screen.findByLabelText('Humanoid for channel 1');
  fireEvent.change(select, { target: { value: humanoid.id } });
  const apply = screen.getByRole('button', { name: 'Use on CH1' });
  expect(apply).toBeEnabled();
  await act(async () => { mocks.handlers.get('voice:avatar:library:changed')(); });
  await waitFor(() => expect(select).toHaveValue(''));
  expect(apply).toBeDisabled();
  expect(patchAvatarChannel).not.toHaveBeenCalled();
});

it('opens Channel Appearance directly from appearanceRequest with Saved humanoid, Build from portrait, and Detach', async () => {
  stored = library();
  stored.channels[0] = { label: 'Lead', avatar: 'face.png', renderer: 'rigged', rig: { humanoidAvatarId: 'gone', unavailable: true } };
  fetchAvatarLibrary.mockResolvedValue(stored);
  renderPanel({ appearanceRequest: { index: 0, needsRigPrompt: true, seq: 1 } });

  const drawer = await screen.findByRole('dialog', { name: 'Channel Appearance' });
  expect(within(drawer).getByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeInTheDocument();
  expect(within(drawer).getByRole('tab', { name: 'Saved humanoid' })).toBeInTheDocument();
  expect(within(drawer).getByRole('tab', { name: 'Build from portrait' })).toBeInTheDocument();
  expect(within(drawer).getByRole('button', { name: 'Detach 3D avatar from channel 1' })).toBeInTheDocument();
});

it('shows carried validation error and replacement guidance for a stale rig and activates 3D mode when built from portrait', async () => {
  stored = library();
  stored.channels[0] = { label: 'Lead', avatar: 'face.png', renderer: 'still', rig: { mediaKey: 'stale.glb' } };
  fetchAvatarLibrary.mockResolvedValue(stored);
  patchAvatarChannel.mockImplementation(patchStored);
  renderPanel({
    appearanceRequest: {
      index: 0,
      needsRigPrompt: true,
      rigError: 'This 3D model is missing the facial animation shapes needed for talking and blinking. Rebuild it with the 3D avatar builder.',
      seq: 1,
    },
  });

  const drawer = await screen.findByRole('dialog', { name: 'Channel Appearance' });
  expect(within(drawer).getByRole('alert')).toHaveTextContent('facial animation shapes');
  expect(within(drawer).getByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeInTheDocument();
  expect(within(drawer).getByRole('button', { name: 'Still portrait' })).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(within(drawer).getByRole('tab', { name: 'Build from portrait' }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Use built 3D avatar' }));

  await waitFor(() => expect(patchAvatarChannel).toHaveBeenCalledWith(0, { renderer: 'rigged', rig: { mediaKey: 'rebuilt.glb' } }, { silent: true }));
  await waitFor(() => expect(within(drawer).getByRole('button', { name: '3D avatar' })).toHaveAttribute('aria-pressed', 'true'));
  expect(within(drawer).queryByRole('alert')).toBeNull();
  expect(within(drawer).queryByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeNull();
});

it('keeps still renderer and shows replacement guidance when clicking 3D avatar inside the drawer fails validation on a stale rig', async () => {
  stored = library();
  stored.channels[0] = { label: 'Lead', avatar: 'face.png', renderer: 'still', rig: { mediaKey: 'stale.glb' } };
  fetchAvatarLibrary.mockResolvedValue(stored);
  patchAvatarChannel.mockRejectedValueOnce(new Error('OpenXR targets missing')).mockImplementationOnce(patchStored);
  renderPanel();

  fireEvent.click(await screen.findByRole('button', { name: 'Appearance for channel 1' }));
  const drawer = screen.getByRole('dialog', { name: 'Channel Appearance' });
  fireEvent.click(within(drawer).getByRole('button', { name: '3D avatar' }));

  expect(await within(drawer).findByRole('alert')).toHaveTextContent('facial animation shapes');
  expect(within(drawer).getByText(/Pick a saved humanoid or switch to Build from portrait/)).toBeInTheDocument();
  expect(within(drawer).getByRole('button', { name: 'Still portrait' })).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(within(drawer).getByRole('tab', { name: 'Build from portrait' }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Use built 3D avatar' }));

  await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(0, { renderer: 'rigged', rig: { mediaKey: 'rebuilt.glb' } }, { silent: true }));
  await waitFor(() => expect(within(drawer).getByRole('button', { name: '3D avatar' })).toHaveAttribute('aria-pressed', 'true'));
});
