import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SceneGreyboxMotion from './SceneGreyboxMotion.jsx';

const api = vi.hoisted(() => ({
  getMusicVideoGreyboxMotion: vi.fn(async () => ({ jobId: null })),
  startMusicVideoGreyboxMotion: vi.fn(async () => ({ refusal: 'Example refusal' })),
}));
vi.mock('../../../services/apiMusicVideo.js', () => api);
vi.mock('../../catalog/GreyboxViewer.jsx', () => ({
  default: ({ shotView }) => <p>{shotView.position.join(', ')} at {shotView.focalLengthMm} mm</p>,
}));

const project = { id: 'example-project', concept: { subjects: [{ id: 'set-a', kind: 'place', name: 'Example Place', ingredientId: 'cat-place' }] },
  treatment: { brief: { aspectRatio: '9:16' } } };
const scene = { sceneId: 'shot-a', startSec: 0, endSec: 1, setReference: { subjectId: 'set-a', greyboxShotId: 'start' } };
const show = (layout) => render(<SceneGreyboxMotion project={project} scene={scene} shown
  places={{ 'cat-place': { ingredient: { greyboxRevision: 'layout-revision', payload: { greybox: layout } } } }} />);

it('shows a primitive-only refusal for a GLB Place', () => {
  show({ source: 'glb' });
  expect(screen.getByText(/primitive greybox layouts only/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Render motion guide' })).not.toBeInTheDocument();
});

it('scrubs to the exact last camera and starts only on an explicit render action', async () => {
  show({ source: 'spec', parts: [{ id: 'floor', type: 'box', size: [6, 0.1, 6], position: [0, 0, 0], rotationDegrees: [0, 0, 0] }], shots: [
    { id: 'start', label: 'Start', position: [0, 2, 6], target: [0, 1, 0], focalLengthMm: 22 },
    { id: 'end', label: 'End', position: [4, 1, 2], target: [1, 1, 0], focalLengthMm: 40 },
  ] });
  fireEvent.click(screen.getByRole('button', { name: 'Preview motion' }));
  expect(await screen.findByText('0, 2, 6 at 22 mm')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('slider', { name: /Preview frame/ }), { target: { value: '23' } });
  expect(screen.getByText('4, 1, 2 at 40 mm')).toBeInTheDocument();
  expect(api.startMusicVideoGreyboxMotion).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Render motion guide' }));
  await waitFor(() => expect(api.startMusicVideoGreyboxMotion).toHaveBeenCalledExactlyOnceWith(
    'example-project', 'shot-a', { subjectId: 'set-a', placeRevision: 'layout-revision', aspect: '9:16', startShotId: 'start', endShotId: 'end', durationSec: 1 }, { silent: true },
  ));
  expect(await screen.findByText('Example refusal')).toBeInTheDocument();
});
