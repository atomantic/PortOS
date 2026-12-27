import { beforeEach, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({ state: {}, validate: vi.fn(), remove: vi.fn() }));
vi.mock('../settings.js', () => ({
  getSettings: async () => mocked.state,
  updateSettingsWith: async (mutate) => { mocked.state = await mutate(mocked.state); },
}));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));
vi.mock('../mediaCollections/collectionStore.js', () => ({
  ERR_DUPLICATE: 'DUP', ERR_NOT_FOUND: 'NOT_FOUND', itemKey: vi.fn(),
}));
vi.mock('../mediaCollections/collectionEdits.js', () => ({ addItem: vi.fn(), removeItem: mocked.remove }));
vi.mock('../mediaCollections/ownerAdapters.js', () => ({
  AVATAR_COLLECTION_ID: 'avatars',
  findOrCreateAvatarCollection: async () => ({ id: 'avatars', name: 'Avatars', items: [] }),
}));
vi.mock('./riggedAvatarAsset.js', () => ({ requireVoiceRigAsset: mocked.validate }));

import { updateAvatarChannel, updateAvatarChannels, removeAvatar } from './avatarLibrary.js';

const rig = { mediaKey: 'face-rig.glb', sourceAvatar: 'face.png' };

beforeEach(async () => {
  mocked.state = {};
  mocked.validate.mockReset().mockResolvedValue({ morphCount: 68 });
  mocked.remove.mockReset().mockResolvedValue({});
  await updateAvatarChannel(0, { avatar: 'face.png' });
});

it('persists a validated rig without setting the renderer until the operator chooses it', async () => {
  const selected = await updateAvatarChannel(0, { rig });
  expect(mocked.validate).toHaveBeenCalledWith('face-rig.glb');
  expect(selected.channels[0]).toMatchObject({ avatar: 'face.png', rig });
  expect(selected.channels[0].renderer).toBeUndefined();
  const enabled = await updateAvatarChannel(0, { renderer: 'rigged' });
  expect(enabled.channels[0].renderer).toBe('rigged');
  const other = await updateAvatarChannels({ active: 1 });
  expect(other.channels[0].rig).toEqual(rig);
});

it('refuses selection when validation fails or when enabling 3D without a rig', async () => {
  await updateAvatarChannel(0, { avatar: 'other.png' });
  mocked.validate.mockRejectedValueOnce(new Error('invalid model'));
  await expect(updateAvatarChannel(0, { rig })).rejects.toThrow('invalid model');
  await expect(updateAvatarChannel(0, { renderer: 'rigged' })).rejects.toMatchObject({ code: 'VOICE_RIG' });
});

it('preserves an attached rig when changing or removing the fallback portrait and detaches only when explicitly cleared', async () => {
  await updateAvatarChannel(0, { rig, renderer: 'rigged' });
  let next = await updateAvatarChannel(0, { avatar: 'other.png' });
  expect(next.channels[0]).toMatchObject({ avatar: 'other.png', rig, renderer: 'rigged' });
  next = await removeAvatar('other.png');
  expect(next.channels[0]).toMatchObject({ avatar: null, rig, renderer: 'rigged' });
  next = await updateAvatarChannel(0, { rig: null });
  expect(next.channels[0]).toEqual({ avatar: null, label: '', agent: {} });
});

it('keeps an explicitly still channel still and preserves its rig when removing its fallback portrait', async () => {
  await updateAvatarChannel(0, { renderer: 'still', rig });
  await updateAvatarChannel(1, { avatar: 'other.png', renderer: 'still' });
  const next = await removeAvatar('face.png');
  expect(next.channels[0]).toEqual({ avatar: null, label: '', renderer: 'still', rig, agent: {} });
  expect(next.channels[1]).toMatchObject({ avatar: 'other.png', renderer: 'still' });
});
