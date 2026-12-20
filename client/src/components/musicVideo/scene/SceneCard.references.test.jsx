import { clipRenderOn, show } from './SceneCard.testFixtures.jsx';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SceneCard from './SceneCard.jsx';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

beforeAll(warmSceneCard, 30000);

// Each test starts from the project setting for the last Render on pick.
beforeEach(() => {
  localStorage.clear();
  useVideoFileSrc.mockReturnValue({});
  previewVideoPrompt.mockClear();
});

it('passes the selected LTX character references and prompt labels from the shot card', async () => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }];
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  expect(screen.getByLabelText(/Use LTX reference images/)).toBeChecked();
  // The server previews the same body Render posts, the reference sheet line included.
  await waitFor(() => expect(previewVideoPrompt).toHaveBeenCalledWith(expect.objectContaining({
    backend: 'local', mode: 'ic-ingredients-25', icReferenceImageFiles: ['rider.png'],
    prompt: 'Reference sheet: Rider.\n\nGenerated video: The rider turns',
    musicVideo: expect.objectContaining({ expectedClipReferenceLabels: ['Rider'], promptAsTyped: true }),
  }), { silent: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Render' }));
  expect(onGenerateVideo).toHaveBeenCalledWith(scene, expect.objectContaining({ card: expect.objectContaining({
    ltxReferences: true, songAudio: false, endFrame: false,
    expectedClipReferenceFiles: ['rider.png'],
    expectedClipReferenceLabels: ['Rider'],
    prompt: 'Reference sheet: Rider.\n\nGenerated video: The rider turns',
  }) }));
});

describe('LTX reference box default', () => {
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }];
  const project = (scene) => ({ id: 'mv-reference', scenes: [scene],
    concept: { subjects: [{ id: 'cast-rider', kind: 'character', name: 'Rider' }] },
    visualSpec: { references: [
      { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true, catalogSubjectId: 'cast-rider' },
    ] },
  });
  const renderCard = (over) => {
    const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png', startSec: 0, endSec: 6, takes: [], ...over };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={project(scene)} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example', generationMode: 'suppliedAudio' } }}/>);
    show('Clip');
    return onGenerateVideo;
  };
  const box = () => screen.getByLabelText(/Use LTX reference images/);

  it('stays off for an auto cast and warns its references stay behind', () => {
    renderCard({ frameReferenceIds: ['rider'] });
    expect(box()).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('These references are not sent');
  });

  it('keeps the clip render available when its only saved pick was omitted', () => {
    const onGenerateVideo = renderCard({ clipReferenceIds: ['rider'], omittedCatalogSubjectIds: ['cast-rider'] });
    expect(box()).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ expectedClipReferenceFiles: [] });
  });

  it('honors unticking a picked selection and warns the references stay behind', () => {
    const onGenerateVideo = renderCard({ clipReferenceIds: ['rider'] });
    fireEvent.click(box());
    expect(box()).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('Turn on Use LTX reference images');
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ expectedClipReferenceFiles: [] });
    expect(onGenerateVideo.mock.calls[0][1].card).not.toHaveProperty('ltxReferences');
  });

  it('gives way when the director asks for song audio', () => {
    renderCard({ clipReferenceIds: ['rider'] });
    expect(box()).toBeChecked();
    const song = screen.getByRole('checkbox', { name: /^song audio/i });
    expect(song).not.toBeChecked();
    fireEvent.click(song);
    expect(box()).not.toBeChecked();
    expect(song).toBeChecked();
  });
});

describe('project LTX 2.5 References mode on the shot card (#15482)', () => {
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }, { id: 'ltx23_example', name: 'LTX 2.3', runtime: 'ltx2', supportedModes: ['image'] }];
  const renderCard = (settings, over = {}) => {
    const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png', clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [], ...over };
    const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
      { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
    ] } };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: settings }}/>);
    show('Clip');
    return onGenerateVideo;
  };

  it('opts into Diffusion for this render without changing the saved target', () => {
    const onGenerateVideo = renderCard({ backend: 'local', modelId: 'ltx25_example' });
    const decoder = screen.getByLabelText('Video decoder');
    expect(decoder).toHaveValue('conv');
    fireEvent.change(decoder, { target: { value: 'diffusion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1]).toMatchObject({ card: { ltxVideoDecoder: 'diffusion' } });
    expect(onGenerateVideo.mock.calls[0][1]).not.toHaveProperty('target');
  });

  // Uniquely catches the project mode not turning the per-shot box on, or unticking it not reaching the request.
  it('ticks the box by default and lets this shot untick it as an override', () => {
    const onGenerateVideo = renderCard({ backend: 'local', modelId: 'ltx25_example', generationMode: 'ltxReferences' }, { clipReferenceIds: undefined, frameReferenceIds: ['rider'] });
    const box = screen.getByLabelText(/Use LTX reference images/);
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ ltxReferences: false });
  });

  it('does not mention LTX references when a hosted backend renders the clip', () => {
    renderCard({ backend: 'grok' });
    expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
    expect(screen.queryByText(/LTX reference images need/)).toBeNull();
  });

  // Uniquely catches the checkbox silently disappearing.
  it.each([
    ['a hosted backend in LTX References mode', { backend: 'grok', generationMode: 'ltxReferences' }, {}, /Render on set to Local/],
    ['a model that is not LTX 2.5', { backend: 'local', modelId: 'ltx23_example' }, {}, /LTX 2.5 local model/],
    ['Audio reactive mode', { backend: 'local', modelId: 'ltx25_example', generationMode: 'audioReactive' }, {}, /Audio reactive/],
    ['no start frame yet (storyboard shot)', { backend: 'local', modelId: 'ltx25_example' }, { panelId: 'panel-1', panelArt: 'panel.png', referenceImageId: null }, /Generate the storyboard frame first/],
  ])('says why References is not offered for %s', (_name, settings, over, reason) => {
    renderCard(settings, over);
    expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
    expect(screen.getByText(reason)).toBeTruthy();
  });
});

it('leaves the expected clip references empty for a frame-only Higgsfield render', () => {
  const scene = { sceneId: 's1', prompt: 'A rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['lead'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-card', scenes: [scene], visualSpec: {
    references: [{ id: 'lead', imageId: 'lead.png', role: 'character', condition: true }],
  } };
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ falVideoSettings: { backend: 'higgsfield' } }}/>);
  show('Clip');
  fireEvent.click(screen.getByRole('checkbox', { name: /tick for plain image-to-video/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Render(?: draft)?$/i }));
  expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ frameRoute: 'image', expectedClipReferenceFiles: [] });
});

it('does not offer LTX references for a storyboard clip that cannot carry them', () => {
  const scene = { sceneId: 's1', panelId: 'panel-1', panelArt: 'panel.png', prompt: 'The rider turns',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image'] }];
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateFrame: vi.fn() }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  expect(screen.getByRole('button', { name: 'Clip from storyboard' })).toBeTruthy();
  expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
  expect(screen.getByText(/Generate the storyboard frame first to use LTX reference images/)).toBeTruthy();
});

it.each([[1, 25], [2, 49], [3, 73], [4, 97]])('renders a %ss local clip without changing the project renderer', (seconds, frames) => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-short', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const model = { id: 'ltx25_mlx_q8', name: 'LTX 2.5', runtime: 'ltx25', frameStride: 8, supportedModes: ['image'] };
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: [model], falVideoSettings: { backend: 'local', modelId: model.id, generationMode: 'ltxReferences' } }}/>);
  show('Clip');
  expect(clipRenderOn().value).toBe('');
  const length = screen.getByLabelText('Clip length');
  expect(length.value).toBe('');
  expect(length.querySelector(`option[value="${frames}"]`)).toBeNull();
  expect(screen.getByText(/turn off LTX reference images/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  expect(length.querySelector(`option[value="${frames}"]`).textContent).toMatch(new RegExp(`^${seconds}s`));
  fireEvent.change(length, { target: { value: String(frames) } });
  fireEvent.click(screen.getByRole('button', { name: 'Render' }));
  expect(onGenerateVideo.mock.calls[0][1]).toMatchObject({
    target: { backend: 'local', numFrames: frames },
    card: { ltxReferences: false, expectedClipReferenceFiles: [] },
  });
  expect(onGenerateVideo.mock.calls[0][1].target).not.toHaveProperty('modelId');
});

it('shows the effective LTX reference clip length and refuses an empty motion prompt', () => {
  const scene = { sceneId: 's1', prompt: '', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 3, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', frameStride: 8, supportedModes: ['image'] }];
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  fireEvent.change(clipRenderOn(), { target: { value: 'local' } });
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  fireEvent.change(screen.getByLabelText('Clip length'), { target: { value: '73' } });
  expect(screen.getByLabelText('Clip length').value).toBe('73');
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  expect(screen.getByLabelText('Clip length').value).toBe('121');
  expect([...screen.getByLabelText('Clip length').options].every((option) => Number(option.value) >= 121)).toBe(true);
  expect(screen.getByTestId('render-refusal')).toHaveTextContent('Add a shot prompt first');
  expect(screen.getByRole('button', { name: 'Render' })).toBeDisabled();
  expect(onGenerateVideo).not.toHaveBeenCalled();
});

it('explains why a greybox shot cannot use LTX reference images', () => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    setReference: { greyboxShotId: 'greybox-1' }, startSec: 0, endSec: 4, takes: [] };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image'] }];
  render(<SceneCard scene={scene} project={{ id: 'p', scenes: [scene] }} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  expect(screen.getByLabelText(/Use LTX reference images/)).toBeDisabled();
  expect(screen.getByText(/Clear the greybox reference to use LTX reference images/)).toBeTruthy();
});
