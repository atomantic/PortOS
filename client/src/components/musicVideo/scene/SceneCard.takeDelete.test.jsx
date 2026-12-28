import { show } from './SceneCard.testFixtures.jsx';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import SceneCard from './SceneCard.jsx';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

vi.mock('../../../services/apiMedia.js', async (original) => ({ ...await original(), lookupMediaUsages: vi.fn(async () => ({ items: {} })) }));

beforeAll(warmSceneCard, 30000);

// Confirms a take's question once its usage lookup has settled, then returns the group's Delete.
const confirmTake = async (number) => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  fireEvent.click(within(screen.getByRole('group', { name: new RegExp(`^Delete (frame|clip) take ${number}$`, 'i') })).getByRole('button', { name: 'Delete' }));
};

// #27295: ShotCardHost passes onDeleteTake; SceneCard must forward it so frame and clip takes show Delete.
describe('take Delete from an open shot', () => {
  const scene = {
    sceneId: 's1', prompt: 'Memory footage', referenceImageId: 'start.png', videoHistoryId: 'clip-1', startSec: 0, endSec: 4,
    takes: [
      { takeId: 'f1', kind: 'image', assetId: 'start.png', status: 'selected' },
      { takeId: 'c1', kind: 'video', assetId: 'clip-1', status: 'selected' },
    ],
  };

  // Uniquely catches a shot's take actions being dropped before they reach the take strips.
  it('shows Delete on a frame take and a clip take, and confirming calls onDeleteTake with that take', async () => {
    const onDeleteTake = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onDeleteTake }} media={{ falVideoSettings: { backend: 'local' } }}/>);

    show('Still');
    fireEvent.click(within(screen.getByRole('list', { name: /^Frame takes/ })).getByRole('button', { name: 'Delete frame take 1' }));
    await confirmTake(1);
    expect(onDeleteTake).toHaveBeenCalledWith(scene, scene.takes[0], expect.anything());

    show('Clip');
    fireEvent.click(within(screen.getByRole('list', { name: /^Clip takes/ })).getByRole('button', { name: 'Delete clip take 1' }));
    await confirmTake(1);
    expect(onDeleteTake).toHaveBeenLastCalledWith(scene, scene.takes[1], expect.anything());
  });
});
