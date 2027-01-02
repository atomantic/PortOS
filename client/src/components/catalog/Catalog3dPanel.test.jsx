import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    connected: true,
    handlers,
    emit: vi.fn(),
    on: vi.fn((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => {
      handlers.get(event)?.delete(handler);
    }),
    fire: (event, data) => { for (const handler of handlers.get(event) || []) handler(data); },
  };
});
const socketListeners = socket.handlers;
vi.mock('../../services/socket', () => ({ default: socket }));
vi.mock('../../services/apiCatalog', () => ({ attachCatalogExistingSurfaceMap: vi.fn(), recheckCatalogSurfaceMap: vi.fn(), setCatalogSurfaceMapOverride: vi.fn(), generateCatalogSurfaceMap: vi.fn(), getCatalogLocalDepthStatus: vi.fn(), generateCatalogView: vi.fn(), getActiveCatalogMetaHumanBuild: vi.fn(), startCatalogMetaHumanBuild: vi.fn(), updateCatalogIngredientMediaLibrary: vi.fn(), acceptCatalogViewEdit: vi.fn() }));
vi.mock('../imageGen/GalleryImagePicker', () => ({ default: ({ onSelect, multiple, excluded }) => (
  <div data-testid="picker" data-multiple={String(multiple)} data-excluded={excluded.join(',')}>
    <button type="button" onClick={() => onSelect({ filename: 'a.png' })}>pick a</button>
    <button type="button" onClick={() => onSelect({ filename: 'b.png' })}>pick b</button>
  </div>
) }));
vi.mock('../../hooks/useModelInputPreview', () => ({ useModelInputPreview: () => ({ preview: {
  sentPrompt: 'example', reviewedPromptDigest: 'a'.repeat(64), reviewedReferenceDigest: 'b'.repeat(64), reviewedReferenceImage: '/example.png',
}, error: null }) }));
vi.mock('../../services/apiImageVideo.js', () => ({ generateImage: vi.fn(), previewImagePrompt: vi.fn() }));
vi.mock('../../hooks/useImageEditChoices.js', () => ({ default: () => [] }));
vi.mock('../../services/apiMediaJobs', () => ({ cancelMediaJob: vi.fn() }));
vi.mock('../pipeline/MediaJobThumb', () => ({ default: ({ onFilename, onStatus }) => (
  <div>
    <button type="button" onClick={() => onFilename('edited.png')}>Complete view edit</button>
    <button type="button" onClick={() => onStatus('failed', 'Example failure')}>Fail view edit</button>
  </div>
) }));
vi.mock('../../hooks/useImageRenderSettings', () => {
  const Icon = () => null;
  return { default: () => ({
    backends: [{ id: 'codex', label: 'Codex', icon: Icon }, { id: 'gemini', label: 'Gemini', icon: Icon }], imageCfg: { mode: 'codex' },
  }) };
});
vi.mock('../media/GlbViewer', () => ({ default: ({ src }) => <div data-testid="glb">{src}</div> }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../services/apiVoiceAvatar.js', () => ({
  fetchAvatarLibrary: vi.fn(),
  patchAvatarChannel: vi.fn(),
}));
import { fetchAvatarLibrary, patchAvatarChannel } from '../../services/apiVoiceAvatar.js';
vi.mock('../../services/apiHumanoidAvatars.js', () => ({ listHumanoidAvatars: vi.fn() }));
vi.mock('../../hooks/useRunWithPicker', () => ({ default: () => ({
  providers: [{ id: 'codex' }], selectorProps: {}, loading: false, error: null,
  pin: { provider: 'codex', model: 'example-model', effort: 'max' },
}) }));
// Covered in CastMetaHumanBuild.test.jsx.
vi.mock('../blenderModels/AgentBlenderReadiness.jsx', () => ({ default: () => null }));
vi.mock('../ProviderModelSelector', () => ({ default: () => <div>Agent model and effort picker</div> }));
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars.js';
import { resetMetaHumanBuildQueueStore } from './CastMetaHumanBuild';
import Catalog3dPanel from './Catalog3dPanel';
import { attachCatalogExistingSurfaceMap, recheckCatalogSurfaceMap, setCatalogSurfaceMapOverride, generateCatalogSurfaceMap, getCatalogLocalDepthStatus, generateCatalogView, getActiveCatalogMetaHumanBuild, startCatalogMetaHumanBuild, updateCatalogIngredientMediaLibrary, acceptCatalogViewEdit } from '../../services/apiCatalog';
import { generateImage } from '../../services/apiImageVideo.js';
import { cancelMediaJob } from '../../services/apiMediaJobs';

const ref = (mediaKey, library = {}, extra = {}) => ({ mediaKey, kind: 'reference', library, ...extra });
const depth = (mediaKey, source, check) => ref(mediaKey, { derivedFrom: { mediaKey: source, kind: 'reference' },
  map: { type: 'depth', source: { mode: 'codex', model: 'example-image-model' }, check } }, { role: 'map:depth' });
const media = [
  ref('front.png', { view: { slot: 'front' } }),
  ref('spare.png'),
  depth('good-depth.png', 'front.png', { ok: true, reasons: [] }),
  depth('bad-depth.png', 'front.png', { ok: false, reasons: ['The depth map is nearly flat.'] }),
  depth('old-depth.png', 'replaced.png', { ok: true, reasons: [] }),
  { mediaKey: 'built.glb', kind: 'model', library: { builtFrom: { front: 'front.png' } } },
  { mediaKey: 'older.glb', kind: 'model', library: { builtFrom: { front: 'replaced.png' } } },
];
const mount = (props = {}) => render(<MemoryRouter>
  <Catalog3dPanel record={{ id: 'prop', type: 'object', payload: { size: 'about 2 m tall' } }} media={media} missingMedia={new Set()}
    onChanged={vi.fn()} onDetach={vi.fn()} {...props} />
</MemoryRouter>);
// The model viewer loads lazily; wait for it so no update lands after the test.
const mountReady = async (props) => { const view = mount(props); await screen.findAllByTestId('glb'); return view; };

beforeEach(() => {
  vi.clearAllMocks();
  socketListeners.clear();
  sessionStorage.clear();
  resetMetaHumanBuildQueueStore();
  generateImage.mockResolvedValue({ jobId: "view-edit-job" });
  acceptCatalogViewEdit.mockResolvedValue({});
  cancelMediaJob.mockResolvedValue({});
  generateCatalogSurfaceMap.mockResolvedValue({ jobId: 'job' });
  getCatalogLocalDepthStatus.mockResolvedValue({ runs: [] });
  recheckCatalogSurfaceMap.mockResolvedValue({ ok: true, registration: { status: 'mismatch' } });
  setCatalogSurfaceMapOverride.mockResolvedValue({ override: null });
  generateCatalogView.mockResolvedValue({ jobId: 'job' });
  updateCatalogIngredientMediaLibrary.mockResolvedValue({});
  attachCatalogExistingSurfaceMap.mockResolvedValue({ attached: true, check: { ok: true, reasons: [] } });
  getActiveCatalogMetaHumanBuild.mockResolvedValue(null);
});

describe('Catalog3dPanel', () => {
  it.each(['generated', 'legacy', 'metahuman'])('binds the attached %s model with its Cast framing and look', async (kind) => {
    const library = { active: 1, channels: [{ avatar: null }, { avatar: 'fallback.png', label: 'Scout' }] };
    fetchAvatarLibrary.mockResolvedValue(library);
    patchAvatarChannel.mockResolvedValue(library);
    const portraitCamera = { height: 0.42, target: [0, 1.6, 0] };
    const portraitLook = { studio: false, iris: 'blue', brows: .8, light: .7, finish: 0 };
    const humanoidAvatar = { avatarId: 'saved-avatar', portraitCamera, ...(kind === 'metahuman' && { backend: kind, portraitLook }) };
    const castAvatar = {
      mediaKey: 'cast-avatar.glb',
      kind: 'model',
      role: 'humanoid-avatar',
      ...(kind !== 'legacy' && { library: { humanoidAvatar } }),
    };
    await mountReady({ media: [...media, castAvatar], record: { id: 'cast', type: 'character' } });

    fireEvent.click(await screen.findByRole('button', { name: 'Use in Voice Call' }));
    await waitFor(() => expect(patchAvatarChannel).toHaveBeenCalledWith(1, {
      renderer: 'rigged',
      rig: {
        mediaKey: 'cast-avatar.glb', sourceAvatar: 'fallback.png',
        ...(kind === 'generated' && { camera: portraitCamera }),
        ...(kind === 'metahuman' && { portraitCamera, portraitLook }),
      },
    }, { silent: true }));
  });

  it('shows the size, each view, every candidate with its check, and out-of-date maps', async () => {
    await mountReady();
    expect(screen.getByText('about 2 m tall')).toBeTruthy();
    expect(screen.getByText('No side view yet.')).toBeTruthy();
    expect(screen.getByText('Depth map · 2')).toBeTruthy();
    expect(screen.getAllByText('Format OK')).toHaveLength(2);
    expect(screen.getAllByText('The depth map is nearly flat.').length).toBeGreaterThan(0);
    expect(screen.getByText('Out of date')).toBeTruthy();
  });

  const edited = ref('edited.png', { derivedFrom: { mediaKey: 'front.png', kind: 'reference' } }, { role: 'view-edit:front' });

  async function sendViewEdit() {
    fireEvent.click(screen.getByRole('button', { name: 'Edit front view' }));
    fireEvent.change(await screen.findByLabelText('What should change?'), { target: { value: 'Change the trim' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create edit' }));
    await screen.findByRole('button', { name: 'Cancel edit' });
  }

  it('edits the exact current view through the original edit form, not a generic gallery render', async () => {
    await mountReady();
    await sendViewEdit();
    expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({
      catalogIngredientId: 'prop', catalogMediaKind: 'reference',
      catalogViewEdit: { slot: 'front', mediaKey: 'front.png', kind: 'reference' },
      quickEdit: true, referenceImageFiles: ['front.png'], prompt: 'Change the trim',
      reviewedPromptDigest: 'a'.repeat(64), reviewedReferenceDigest: 'b'.repeat(64),
    }), { silent: true });
    expect(updateCatalogIngredientMediaLibrary).not.toHaveBeenCalled();
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Complete view edit' }));
    expect(screen.getByText('Filing the edited reference…')).toBeInTheDocument();
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
  });

  it('offers an edited candidate for an explicit replacement of the same view', async () => {
    const onChanged = vi.fn();
    await mountReady({ media: [...media, edited], onChanged });
    expect(screen.getByText('Edited candidates')).toBeInTheDocument();
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use as front view' }));
    await waitFor(() => expect(acceptCatalogViewEdit).toHaveBeenCalledWith('prop', {
      slot: 'front', mediaKey: 'edited.png', sourceMediaKey: 'front.png', sourceKind: 'reference',
    }, { silent: true }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(updateCatalogIngredientMediaLibrary).not.toHaveBeenCalled();
  });

  it('offers an earlier accepted edit again after deliberately restoring its original view', async () => {
    const shell = items => <MemoryRouter><Catalog3dPanel
      record={{ id: 'prop', type: 'object', payload: {} }} media={items} missingMedia={new Set()}
      onChanged={vi.fn()} onDetach={vi.fn()} /></MemoryRouter>;
    const original = [...media, edited];
    const view = render(shell(original));
    await screen.findAllByTestId('glb');
    fireEvent.click(screen.getByRole('button', { name: 'Use as front view' }));
    await screen.findByRole('button', { name: 'Applied' });
    view.rerender(shell([...media.map(m => m.mediaKey === 'front.png' ? ref('front.png') : m),
      { ...edited, library: { ...edited.library, view: { slot: 'front' } } }]));
    expect(screen.queryByText('Edited candidates')).not.toBeInTheDocument();
    view.rerender(shell(original));
    const useAgain = screen.getByRole('button', { name: 'Use as front view' });
    expect(useAgain).toBeEnabled();
    fireEvent.click(useAgain);
    await waitFor(() => expect(acceptCatalogViewEdit).toHaveBeenCalledTimes(2));
  });

  it('retains a stale candidate but does not apply it to a changed or cleared slot', async () => {
    await mountReady({ media: [...media.map(m => m.mediaKey === 'front.png' ? ref('front.png') : m),
      ref('current.png', { view: { slot: 'front' } }), edited] });
    expect(screen.getByText(/original view changed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use as front view' })).not.toBeInTheDocument();
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
  });

  it('keeps a late edit of A as a candidate after manually choosing B during the render', async () => {
    const onChanged = vi.fn();
    const shell = (items) => <MemoryRouter><Catalog3dPanel
      record={{ id: 'prop', type: 'object', payload: {} }} media={items} missingMedia={new Set()}
      onChanged={onChanged} onDetach={vi.fn()} /></MemoryRouter>;
    const view = render(shell(media));
    await screen.findAllByTestId('glb');
    await sendViewEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Change', exact: true }));
    const picker = screen.getByRole('list', { name: 'Images for the front view' });
    const spare = [...picker.querySelectorAll('button')].find(b => b.querySelector('img').src.endsWith('/data/image-thumbnails/spare.webp'));
    fireEvent.click(spare);
    await waitFor(() => expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledWith('prop', { mediaKey: 'spare.png', kind: 'reference', view: { slot: 'front' } }));
    const changed = media.map(m => m.mediaKey === 'front.png' ? ref('front.png') : m.mediaKey === 'spare.png' ? ref('spare.png', { view: { slot: 'front' } }) : m);
    view.rerender(shell(changed));
    fireEvent.click(screen.getByRole('button', { name: 'Complete view edit' }));
    view.rerender(shell([...changed, edited]));
    expect(screen.getByText(/original view changed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use as front view' })).not.toBeInTheDocument();
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
    expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledTimes(1);
  });

  it('reports a stale acceptance response without selecting the candidate or clearing the original', async () => {
    acceptCatalogViewEdit.mockRejectedValueOnce(new Error('The view or edit changed. Your current view was kept.'));
    await mountReady({ media: [...media, edited] });
    fireEvent.click(screen.getByRole('button', { name: 'Use as front view' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your current view was kept.');
    expect(updateCatalogIngredientMediaLibrary).not.toHaveBeenCalled();
  });

  it('cancels only its contextual render, and failure leaves the previous view alone', async () => {
    await mountReady();
    await sendViewEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    await waitFor(() => expect(cancelMediaJob).toHaveBeenCalledWith('view-edit-job', { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Fail view edit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Example failure');
    expect(acceptCatalogViewEdit).not.toHaveBeenCalled();
  });

  it('does not offer edit or replacement on read-only or missing references', async () => {
    await mountReady({ media: [...media, edited], missingMedia: new Set(['front.png', 'edited.png']) });
    expect(screen.queryByRole('button', { name: 'Edit front view' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use as front view' })).toBeDisabled();
  });

  it('shows format separately from misregistration, keeps the full frame and can recheck without generating', async () => {
    const candidate = depth('mismatch.png', 'front.png', { ok: true, reasons: [] });
    candidate.library.map.registration = { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1', reasons: ['The silhouette is shifted.'] };
    const onChanged = vi.fn();
    await mountReady({ media: [media[0], candidate, media[5]], onChanged });
    expect(screen.getByText('Format OK')).toBeTruthy();
    expect(screen.getByText('Alignment mismatch')).toBeTruthy();
    expect(screen.getByText('The silhouette is shifted.')).toBeTruthy();
    expect(screen.getByText('Compare with source (overlay)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Recheck alignment' }));
    await waitFor(() => expect(recheckCatalogSurfaceMap).toHaveBeenCalledWith('prop', 'mismatch.png'));
    expect(onChanged).toHaveBeenCalled();
    expect(generateCatalogSurfaceMap).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Make another with Codex' })).toBeTruthy();
  });

  const verdict = (status, extra = {}) => ({ status, sourceKey: 'front.png', method: 'normalized-frame-v1', reasons: ['Outline evidence.'], ...extra });
  const withMap = (key, map, library = {}) => {
    const row = depth(key, 'front.png', { ok: true, reasons: [] });
    return { ...row, library: { ...row.library, ...library, map: { ...row.library.map, ...map } } };
  };

  it('shows where each outline sits beside the overlay', async () => {
    await mountReady({ media: [media[0], withMap('m.png', { registration: verdict('mismatch', { evidence: { overlap: 0.41, source: [0.27, 0.73, 0.12, 0.86], map: [0.1, 0.9, 0, 1] } }) }), media[5]] });
    expect(screen.getByText('Source outline (solid): 27% to 73% across, 12% to 86% down')).toBeTruthy();
    expect(screen.getByText('Map outline (dashed): 10% to 90% across, 0% to 100% down')).toBeTruthy();
    expect(screen.getByText('Outline overlap: 41%')).toBeTruthy();
  });

  it('uses a mismatched map only on an explicit choice about the verdict shown, and can undo it', async () => {
    const onChanged = vi.fn();
    const view = await mountReady({ media: [media[0], withMap('m.png', { registration: verdict('mismatch') }), media[5]], onChanged });
    fireEvent.click(screen.getByRole('button', { name: 'Use for modeling anyway' }));
    await waitFor(() => expect(setCatalogSurfaceMapOverride).toHaveBeenCalledWith('prop', { mapKey: 'm.png', use: true, sourceKey: 'front.png', status: 'mismatch' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    view.unmount();
    const { reasons: _reasons, ...override } = verdict('mismatch');
    await mountReady({ media: [media[0], withMap('m.png', { registration: verdict('mismatch'), override }), media[5]] });
    expect(screen.getByText('Alignment mismatch')).toBeTruthy();
    expect(screen.getByText(/Used for modeling by your choice/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo my choice' }));
    await waitFor(() => expect(setCatalogSurfaceMapOverride).toHaveBeenLastCalledWith('prop', { mapKey: 'm.png', use: false }));
  });

  it('offers no choice, recheck or local map on a read-only record, and no choice on a map rated bad', async () => {
    const mismatch = withMap('m.png', { registration: verdict('mismatch') });
    const view = await mountReady({ media: [media[0], mismatch, media[5]], readOnly: true });
    for (const name of ['Use for modeling anyway', 'Recheck alignment', 'From outline', 'From depth']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByText('Alignment mismatch')).toBeTruthy();
    view.unmount();
    await mountReady({ media: [media[0], withMap('m.png', { registration: verdict('mismatch') }, { review: { status: 'bad' } }), media[5]] });
    expect(screen.getByText('Rated bad, so it is left out of modeling.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use for modeling anyway' })).toBeNull();
  });

  it('makes a mask from the outline and normals from the first usable depth map, naming what they are', async () => {
    const onChanged = vi.fn();
    generateCatalogSurfaceMap.mockResolvedValue({ local: true, filename: 'made.png', check: { ok: true, reasons: [] } });
    const normals = ref('n.png', { derivedFrom: { mediaKey: 'front.png', kind: 'reference' }, map: { type: 'normals', check: { ok: true, reasons: [] },
      source: { mode: 'local-normals', model: 'Screen-space normals from relative depth', depth: { mediaKey: 'good-depth.png', registration: 'uncertain' } } } }, { role: 'map:normals' });
    await mountReady({ media: [media[0], withMap('shifted-depth.png', { registration: verdict('mismatch') }), ...media.slice(2), normals], onChanged });
    expect(screen.getByText(/not measured geometry or a tangent-space UV texture/)).toBeTruthy();
    expect(screen.getByText('Made from a depth map whose alignment was uncertain.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'From outline' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'mask', mode: 'local-mask' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'From depth' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenLastCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'normals', mode: 'local-normals', depthKey: 'good-depth.png' }));
  });

  it('says what local normals are missing when no depth map is usable', async () => {
    await mountReady({ media: [media[0], withMap('shifted-depth.png', { registration: verdict('mismatch') }), media[5]] });
    expect(screen.getByRole('button', { name: 'From depth' })).toBeDisabled();
    expect(screen.getByText('From depth needs a usable depth map of this view.')).toBeTruthy();
  });

  it('puts an image in a view slot', async () => {
    const onChanged = vi.fn();
    await mountReady({ onChanged });
    fireEvent.click(screen.getAllByRole('button', { name: 'Choose image' })[0]);
    const picker = screen.getByRole('list', { name: 'Images for the side view' });
    fireEvent.click(picker.querySelectorAll('button')[1]);
    await waitFor(() => expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledWith('prop', { mediaKey: 'spare.png', kind: 'reference', view: { slot: 'side' } }));
    expect(onChanged).toHaveBeenCalled();
  });

  it('composes a map with the chosen model before sending it, and runs local depth straight away', async () => {
    await mountReady();
    fireEvent.click(screen.getByRole('button', { name: 'Gemini' }));
    // Make buttons in order: front view, its depth, normals and mask maps, then the side and back views.
    fireEvent.click(screen.getAllByRole('button', { name: 'Make' })[2]);
    expect(generateCatalogSurfaceMap).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'normals', mode: 'gemini' }));
    fireEvent.click(screen.getByRole('button', { name: 'Local' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenLastCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'depth', mode: 'local-depth' }));
  });

  it('makes a side view to match the front view after previewing it, and offers side and back views only once there is a front view', async () => {
    await mountReady();
    fireEvent.click(screen.getByRole('button', { name: 'Gemini' }));
    const makes = screen.getAllByRole('button', { name: 'Make' });
    expect(makes).toHaveLength(6);
    fireEvent.click(makes[4]);
    expect(generateCatalogView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(generateCatalogView).toHaveBeenCalledWith('prop', { slot: 'side', mode: 'gemini' }));
    expect(generateCatalogSurfaceMap).not.toHaveBeenCalled();
  });

  it('offers only the front view when no image holds the front slot yet', async () => {
    mount({ media: [ref('cover.png')] });
    expect(screen.getAllByRole('button', { name: 'Make' })).toHaveLength(1);
  });

  it('shows the measured size and each saved model, flagging one built from a replaced view, and uploads a GLB', async () => {
    const onUpload = vi.fn(async () => true);
    await mountReady({ onUpload, record: { id: 'prop', type: 'object', payload: { size: 'tall', dimensions: { heightM: 2, depthM: 0.5 } } } });
    expect(screen.getByText('Height 2 m · Depth 0.5 m')).toBeTruthy();
    expect((await screen.findAllByTestId('glb')).map((el) => el.textContent)).toEqual(['/data/models/built.glb', '/data/models/older.glb']);
    expect(screen.getAllByText(/Out of date: a view image changed/)).toHaveLength(1);
    const file = new File(['glTF'], 'model.glb');
    fireEvent.change(screen.getByLabelText('Upload GLB'), { target: { files: [file] } });
    await waitFor(() => expect(onUpload).toHaveBeenCalledWith(file));
  });

  it('puts a multi-view image in the reference sheet slot, which is chosen, not made, and gets its own maps', async () => {
    const sheet = ref('sheet.png', { view: { slot: 'sheet' } });
    await mountReady({ media: [...media, sheet] });
    expect(screen.getByRole('heading', { name: 'Reference sheet' })).toBeTruthy();
    // Make buttons: front view and its three maps, side, back, then the sheet's three maps; no Make for the sheet itself.
    expect(screen.getAllByRole('button', { name: 'Make' })).toHaveLength(9);
    expect(screen.getAllByRole('button', { name: 'Choose' })).toHaveLength(6);
    fireEvent.click(screen.getAllByRole('button', { name: 'Local' })[1]);
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'sheet.png', kind: 'reference', type: 'depth', mode: 'local-depth' }));
  });

  it('chooses a reference sheet from the record\'s images', async () => {
    await mountReady();
    expect(screen.getByText(/No reference sheet yet/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Choose image' }).at(-1));
    const picker = screen.getByRole('list', { name: 'Images for the reference sheet' });
    fireEvent.click(picker.querySelectorAll('button')[1]);
    await waitFor(() => expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledWith('prop', { mediaKey: 'spare.png', kind: 'reference', view: { slot: 'sheet' } }));
  });

  it('files several existing images as candidate maps of a view, leaving out its image and maps it already has', async () => {
    const onChanged = vi.fn();
    await mountReady({ onChanged });
    fireEvent.click(screen.getAllByRole('button', { name: 'Choose' })[0]);
    const picker = await screen.findByTestId('picker');
    expect(picker.dataset.multiple).toBe('true');
    expect(picker.dataset.excluded.split(',').sort()).toEqual(['bad-depth.png', 'front.png', 'good-depth.png']);
    fireEvent.click(screen.getByRole('button', { name: 'pick a' }));
    fireEvent.click(screen.getByRole('button', { name: 'pick b' }));
    await waitFor(() => expect(attachCatalogExistingSurfaceMap).toHaveBeenCalledTimes(2));
    expect(attachCatalogExistingSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'depth', mapKey: 'a.png' });
    expect(attachCatalogExistingSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'depth', mapKey: 'b.png' });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
  });

  it('shows a failed check in full with a one-tap remake by the model that made it, previewed before sending', async () => {
    await mountReady();
    expect(screen.getAllByText('The depth map is nearly flat.')[0].className).not.toMatch(/line-clamp/);
    // Codex made the failed map and is still enabled, so the remake uses it, from the current front view.
    fireEvent.click(screen.getByRole('button', { name: 'Make another with Codex' }));
    expect(generateCatalogSurfaceMap).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('prop', { mediaKey: 'front.png', kind: 'reference', type: 'depth', mode: 'codex' }));
  });

  it('sends one local remake at a time, like Make and Local', async () => {
    let finish;
    generateCatalogSurfaceMap.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const localFailed = { ...depth('local-bad.png', 'front.png', { ok: false, reasons: ['Too flat.'] }) };
    localFailed.library = { ...localFailed.library, map: { ...localFailed.library.map, source: { mode: 'local-depth' } } };
    await mountReady({ media: [...media, localFailed] });
    const remake = screen.getByRole('button', { name: 'Make another with Depth Anything' });
    fireEvent.click(remake);
    await waitFor(() => expect(remake).toBeDisabled());
    fireEvent.click(remake);
    expect(screen.getAllByRole('button', { name: /Make another with/ }).every((b) => b.disabled)).toBe(true);
    expect(generateCatalogSurfaceMap).toHaveBeenCalledTimes(1);
    await act(async () => finish({ jobId: 'job' }));
    expect(remake).not.toBeDisabled();
  });

  it('asks to detach a map in a full-width row under its image, and detaches on confirm', async () => {
    const onDetach = vi.fn();
    await mountReady({ onDetach });
    fireEvent.click(screen.getAllByRole('button', { name: 'Detach' })[0]);
    const confirm = screen.getByRole('group', { name: 'Confirm media detach' });
    expect(confirm.parentElement.className).toMatch(/border-t/);
    expect(screen.getAllByRole('button', { name: 'Detach' }).length).toBeGreaterThan(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Detach' }));
    expect(onDetach).toHaveBeenCalledWith('good-depth.png', 'reference');
  });

  it('asks for camera height and field of view on an environment view', async () => {
    await mountReady({ record: { id: 'place', type: 'place', payload: {} } });
    expect(screen.getByText('No real-world size yet. Add its measured size on the Profile tab.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Camera height (m)'), { target: { value: '1.7' } });
    fireEvent.blur(screen.getByLabelText('Camera height (m)'));
    await waitFor(() => expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledWith('place', { mediaKey: 'front.png', kind: 'reference', view: { slot: 'front', cameraHeightM: 1.7 } }));
  });

  const emitLocalDepth = (payload) => {
    for (const handler of socketListeners.get('catalog:local-depth') || []) handler(payload);
  };

  it('keeps Local disabled with live progress until catalog:local-depth settles and refreshes on completion', async () => {
    const onChanged = vi.fn();
    generateCatalogSurfaceMap.mockResolvedValue({ started: true, local: true });
    await mountReady({ onChanged });

    const localBtn = screen.getByRole('button', { name: 'Local' });
    fireEvent.click(localBtn);

    await waitFor(() => expect(localBtn).toBeDisabled());
    expect(screen.getByText('Estimating depth on this machine…')).toBeInTheDocument();
    expect(screen.getByText('Estimating depth on this machine…').closest('[role="status"]')).toBeTruthy();

    act(() => {
      emitLocalDepth({
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'completed',
        filename: 'new-depth.png',
        check: { ok: true, reasons: [] },
      });
    });

    await waitFor(() => expect(localBtn).toBeEnabled());
    expect(screen.queryByText('Estimating depth on this machine…')).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('shows inline failure alert with Retry and surfaces format-check failures on local depth completion', async () => {
    const onChanged = vi.fn();
    generateCatalogSurfaceMap.mockResolvedValue({ started: true, local: true });
    await mountReady({ onChanged });

    fireEvent.click(screen.getByRole('button', { name: 'Local' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local' })).toBeDisabled());

    act(() => {
      emitLocalDepth({
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'failed',
        error: 'Depth model crashed',
      });
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Local depth failed: Depth model crashed');
    expect(screen.getByRole('button', { name: 'Local' })).toBeEnabled();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local' })).toBeDisabled());

    act(() => {
      emitLocalDepth({
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'completed',
        filename: 'flat-depth.png',
        check: { ok: false, reasons: ['Output range is flat.'] },
      });
    });

    const checkAlert = await screen.findByRole('alert');
    expect(checkAlert).toHaveTextContent('Local depth map failed the format check: Output range is flat.');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('restores active local depth progress and recent failures on mount', async () => {
    getCatalogLocalDepthStatus.mockResolvedValueOnce({
      runs: [{ ingredientId: 'prop', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
    });
    const view = await mountReady();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local' })).toBeDisabled());
    expect(screen.getByText('Estimating depth on this machine…')).toBeInTheDocument();
    view.unmount();

    getCatalogLocalDepthStatus.mockResolvedValueOnce({
      runs: [{ ingredientId: 'prop', mediaKey: 'front.png', status: 'failed', error: 'Out of memory', endedAt: 200 }],
    });
    await mountReady();
    expect(await screen.findByRole('alert')).toHaveTextContent('Local depth failed: Out of memory');
  });

  it('keeps Local enabled when a deferred status GET resolves after socket completion', async () => {
    let resolveSnapshot;
    getCatalogLocalDepthStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveSnapshot = resolve; }));
    const onChanged = vi.fn();
    await mountReady({ onChanged });

    act(() => {
      emitLocalDepth({
        runId: 'run-1',
        revision: 1,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      emitLocalDepth({
        runId: 'run-1',
        revision: 2,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'completed',
        startedAt: 100,
        filename: 'done-depth.png',
        check: { ok: true, reasons: [] },
      });
    });

    await act(async () => {
      resolveSnapshot({
        revision: 1,
        runs: [{ runId: 'run-1', revision: 1, ingredientId: 'prop', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
      });
    });

    expect(screen.getByRole('button', { name: 'Local' })).toBeEnabled();
    expect(screen.queryByText('Estimating depth on this machine…')).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps failure alert and Retry visible when fast socket failure arrives before POST resolves, and allows retry', async () => {
    let resolveFirstPost;
    generateCatalogSurfaceMap
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstPost = resolve; }))
      .mockResolvedValueOnce({ started: true, local: true, runId: 'run-2', revision: 3, startedAt: 200 });

    await mountReady();
    fireEvent.click(screen.getByRole('button', { name: 'Local' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledTimes(1));

    act(() => {
      emitLocalDepth({
        runId: 'run-1',
        revision: 1,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      emitLocalDepth({
        runId: 'run-1',
        revision: 2,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'failed',
        startedAt: 100,
        error: 'Sidecar failed immediately',
      });
    });

    await act(async () => {
      resolveFirstPost({ started: true, local: true, runId: 'run-1', revision: 1, startedAt: 100 });
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Local depth failed: Sidecar failed immediately');
    expect(screen.getByRole('button', { name: 'Local' })).toBeEnabled();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local' })).toBeDisabled());
  });
});

describe('Cast MetaHuman build', () => {
  it('offers the agent workflow on editable characters, explains missing evidence, and queues a selected imported base with the provider pin', async () => {
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Example base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
      { id: 'avatar-partial', spec: { name: 'Partial base' }, build: { backend: 'metahuman', voiceLipSyncReady: false, mappedJointCount: 17 } },
      { id: 'avatar-procedural', spec: { name: 'Procedural' }, build: { backend: 'procedural' } },
    ] });
    startCatalogMetaHumanBuild.mockResolvedValue({ taskId: 'task-modeling' });
    await mountReady({ record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    expect(screen.getByText('Agent model and effort picker')).toBeInTheDocument();
    const select = await screen.findByLabelText('Base MetaHuman');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Example base · Voice ready' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: /Procedural/ })).toBeNull();
    expect(screen.getByRole('option', { name: /Partial base/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
    fireEvent.change(select, { target: { value: 'avatar-base' } });
    fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Match the outfit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledWith('cast-example', {
      baseAvatarId: 'avatar-base', direction: 'Match the outfit', likenessTarget: 'high', provider: 'codex', model: 'example-model', effort: 'max',
    }, { silent: true }));
    expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-modeling&source=user');
  });

  it('refines the exact attached MetaHuman with the current refs and keeps the older model visible', async () => {
    const model = { mediaKey: 'prior.glb', kind: 'model', caption: 'Prior model', library: {
      builtFrom: { front: 'replaced.png' }, humanoidAvatar: { backend: 'metahuman', avatarId: 'avatar-prior', voiceLipSyncReady: true },
    } };
    listHumanoidAvatars.mockResolvedValue({ avatars: [{ id: 'avatar-prior', castMediaKey: 'prior.glb',
      spec: { name: 'Prior model', castIngredientId: 'cast-example' },
      build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17, builtAt: 'revision-one',
        castReferenceBuild: { execution: { provider: 'codex', model: 'example-model', effort: 'max' } } } }] });
    startCatalogMetaHumanBuild.mockResolvedValue({ taskId: 'task-refinement' });
    await mountReady({ media: [...media, model], record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine with agent' }));
    const form = screen.getByRole('region', { name: 'MetaHuman refinement' });
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Queue refinement' })).toBeEnabled());
    expect(within(form).queryByLabelText('Base MetaHuman')).toBeNull();
    // A model made before the surface was measured is never shown as clean.
    expect(within(form).getByText(/^Surface not checked/)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Likeness target'), { target: { value: 'production' } });
    fireEvent.change(within(form).getByLabelText('Refinement feedback (optional)'), { target: { value: 'Improve the silhouette' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Queue refinement' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledWith('cast-example', {
      baseAvatarId: 'avatar-prior', refinement: { mediaKey: 'prior.glb', revision: 'revision-one' },
      direction: 'Improve the silhouette', likenessTarget: 'production', provider: 'codex', model: 'example-model', effort: 'max',
    }, { silent: true }));
    expect(screen.getAllByTestId('glb')).toHaveLength(3);
    expect(screen.getAllByText(/Out of date: a view image changed/)).toHaveLength(2);
    expect(await within(form).findByRole('link', { name: 'Follow the task' })).toBeTruthy();
  });

  it('does not offer a build on objects or read-only Cast entries', async () => {
    const view = await mountReady();
    expect(screen.queryByRole('button', { name: 'Create MetaHuman with agent' })).toBeNull();
    expect(getActiveCatalogMetaHumanBuild).not.toHaveBeenCalled();
    view.unmount();
    await mountReady({ record: { id: 'cast-example', type: 'character' }, readOnly: true });
    expect(screen.queryByRole('button', { name: 'Create MetaHuman with agent' })).toBeNull();
    expect(getActiveCatalogMetaHumanBuild).not.toHaveBeenCalled();
  });

  it('shares the active MetaHuman build across the initial builder and refinement cards and blocks duplicate submission', async () => {
    const model = { mediaKey: 'prior.glb', kind: 'model', caption: 'Prior model', library: {
      builtFrom: { front: 'front.png' }, humanoidAvatar: { backend: 'metahuman', avatarId: 'avatar-prior', voiceLipSyncReady: true },
    } };
    listHumanoidAvatars.mockResolvedValue({ avatars: [{ id: 'avatar-prior', castMediaKey: 'prior.glb',
      spec: { name: 'Prior model', castIngredientId: 'cast-example' },
      build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17, builtAt: 'revision-one' } }] });
    getActiveCatalogMetaHumanBuild.mockResolvedValue({ taskId: 'task-cast-active', runId: 'run-1', status: 'in_progress' });

    await mountReady({ media: [...media, model], record: { id: 'cast-example', type: 'character' } });

    const links = await screen.findAllByRole('link', { name: 'Follow the task' });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/cos/tasks?task=task-cast-active&source=user');
    }
    expect(screen.getAllByText(/Modeling agent running \(in_progress\)/)).toHaveLength(2);

    // Expanding refinement shows queueing disabled because an active build exists.
    fireEvent.click(screen.getByRole('button', { name: 'Refine with agent' }));
    const refinementRegion = screen.getByRole('region', { name: 'MetaHuman refinement' });
    await waitFor(() => expect(within(refinementRegion).getByText(/already active for this Cast/)).toBeInTheDocument());
    expect(within(refinementRegion).getByRole('button', { name: 'Queue refinement' })).toBeDisabled();

    // Completing the task in CoS clears the banner and re-enables queueing via cos:tasks:changed.
    getActiveCatalogMetaHumanBuild.mockResolvedValue(null);
    await act(async () => { socket.fire('cos:tasks:changed'); });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull());
    expect(within(refinementRegion).getByRole('button', { name: 'Queue refinement' })).toBeEnabled();
  });

  it('shares pending admission state across initial and refinement cards while a queue POST is in flight', async () => {
    const model = { mediaKey: 'prior.glb', kind: 'model', caption: 'Prior model', library: {
      builtFrom: { front: 'front.png' }, humanoidAvatar: { backend: 'metahuman', avatarId: 'avatar-prior', voiceLipSyncReady: true },
    } };
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
      { id: 'avatar-prior', castMediaKey: 'prior.glb',
        spec: { name: 'Prior model', castIngredientId: 'cast-example' },
        build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17, builtAt: 'revision-one' } },
    ] });
    const pending = Promise.withResolvers();
    startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);

    await mountReady({ media: [...media, model], record: { id: 'cast-example', type: 'character' } });

    // Start queuing from the initial builder card.
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

    // Open the sibling refinement card while the initial POST is still pending.
    fireEvent.click(screen.getByRole('button', { name: 'Refine with agent' }));
    const refinementRegion = screen.getByRole('region', { name: 'MetaHuman refinement' });
    await waitFor(() => expect(within(refinementRegion).getByText(/Queueing a modeling task for this Cast/)).toBeInTheDocument());
    expect(within(refinementRegion).getByRole('button', { name: 'Queue refinement' })).toBeDisabled();

    // Resolving the initial POST updates both cards to the active task banner.
    await act(async () => {
      pending.resolve({ taskId: 'task-shared-pending' });
      await pending.promise;
    });
    const links = await screen.findAllByRole('link', { name: 'Follow the task' });
    expect(links).toHaveLength(2);
    expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce();
  });

  it('retains pending admission across full Catalog3dPanel unmount and remount (tab switch) while a POST is still in flight', async () => {
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
    ] });
    const pending = Promise.withResolvers();
    startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);
    // Simulate server GET /active still returning null during staging.
    getActiveCatalogMetaHumanBuild.mockResolvedValue(null);

    const firstPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
    fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'First tab request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

    // Simulate switching away from the 3D tab (Catalog3dPanel unmounts completely).
    firstPanel.unmount();

    // Switching back to the 3D tab remounts Catalog3dPanel for the same Cast while POST is still pending.
    const remountedPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    const direction = await screen.findByLabelText('Modeling direction (optional)');
    expect(direction).toHaveValue('First tab request');
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
    expect(screen.getByText(/Queueing a modeling task for this Cast/)).toBeInTheDocument();

    // Duplicate submission is blocked on the remounted panel.
    fireEvent.submit(direction.closest('form'));
    expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce();

    // Another Cast is not blocked by cast-example's in-flight request.
    const otherCastPanel = await mountReady({ record: { id: 'cast-other', type: 'character' } });
    const otherCreateButtons = screen.getAllByRole('button', { name: 'Create MetaHuman with agent' });
    fireEvent.click(otherCreateButtons.at(-1));
    await waitFor(() => expect(screen.getAllByLabelText('Base MetaHuman')).toHaveLength(2));
    const otherBaseSelect = screen.getAllByLabelText('Base MetaHuman').at(-1);
    fireEvent.change(otherBaseSelect, { target: { value: 'avatar-base' } });
    expect(screen.getAllByRole('button', { name: 'Queue MetaHuman modeling' }).at(-1)).toBeEnabled();
    otherCastPanel.unmount();

    // Resolving the original POST updates the remounted panel's banner and clears the matching draft.
    await act(async () => {
      pending.resolve({ taskId: 'task-after-tab-remount' });
      await pending.promise;
    });
    expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-after-tab-remount&source=user');
    await waitFor(() => expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue(''));
    expect(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).toBeNull();
    expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce();
    remountedPanel.unmount();
  });

  it('reconciles staging state after remount when the deferred POST fails, re-enabling retry and preserving the unsent draft', async () => {
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
    ] });
    const pending = Promise.withResolvers();
    startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce(null);

    const firstPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
    fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Draft to retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

    // Unmount 3D panel and remount while server reports provisional staging reservation.
    firstPanel.unmount();
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: null, runId: 'run-staging', status: 'staging' });
    const remountedPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });

    // Staging banner is shown without any Follow the task link (no CoS task exists yet).
    expect(await screen.findByText(/Preparing modeling workspace \(staging\)/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue('Draft to retry');
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();

    // Staging fails before addTask: server GET /active is now null. Even without a socket event,
    // own request settlement refreshes activeBuild, clears staging, preserves draft, and allows retry.
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce(null);
    await act(async () => {
      pending.reject(new Error('Staging failed before queueing'));
      await pending.promise.catch(() => {});
    });

    await waitFor(() => expect(screen.queryByText(/Preparing modeling workspace \(staging\)/)).toBeNull());
    expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeEnabled();
    expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Draft to retry');
    expect(JSON.parse(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).direction).toBe('Draft to retry');
    remountedPanel.unmount();
  });

  it('preserves a newer real active task and unsent draft when a failed POST refreshes after remount', async () => {
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
    ] });
    const pending = Promise.withResolvers();
    startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce(null);

    const firstPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
    fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Keep my draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
    await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

    firstPanel.unmount();
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: null, runId: 'run-staging', status: 'staging' });
    const remountedPanel = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    expect(await screen.findByText(/Preparing modeling workspace \(staging\)/)).toBeInTheDocument();

    // When the failed POST settles, another real task is already active on the server.
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: 'task-newer-real', runId: 'run-2', status: 'in_progress' });
    await act(async () => {
      pending.reject(new Error('Staging failed'));
      await pending.promise.catch(() => {});
    });

    const link = await screen.findByRole('link', { name: 'Follow the task' });
    expect(link).toHaveAttribute('href', '/cos/tasks?task=task-newer-real&source=user');
    expect(screen.getByText(/Modeling agent running \(in_progress\)/)).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).direction).toBe('Keep my draft');
    remountedPanel.unmount();
  });

  it('reconciles another viewer from staging to idle or queued via scoped catalog:metahuman-build-changed events', async () => {
    listHumanoidAvatars.mockResolvedValue({ avatars: [
      { id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } },
    ] });
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: null, runId: 'run-other-browser', status: 'staging' });

    const view = await mountReady({ record: { id: 'cast-example', type: 'character' } });
    expect(await screen.findByText(/Preparing modeling workspace \(staging\)/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
    fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
    expect(screen.getByText(/currently being prepared for this Cast/)).toBeInTheDocument();

    const callsBeforeOtherEvent = getActiveCatalogMetaHumanBuild.mock.calls.length;
    // Unrelated Cast reservation event must be ignored (scoped by ingredientId).
    await act(async () => {
      socket.fire('catalog:metahuman-build-changed', { ingredientId: 'cast-other', runId: 'run-x', phase: 'released' });
    });
    expect(getActiveCatalogMetaHumanBuild).toHaveBeenCalledTimes(callsBeforeOtherEvent);

    // Scoped release event for this Cast reconciles to idle and re-enables queueing.
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce(null);
    await act(async () => {
      socket.fire('catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: 'run-other-browser', phase: 'released' });
    });
    await waitFor(() => expect(screen.queryByText(/Preparing modeling workspace \(staging\)/)).toBeNull());
    expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeEnabled();

    // Another browser acquires staging and then queues a real task; scoped events transition staging -> queued with task link.
    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: null, runId: 'run-second', status: 'staging' });
    await act(async () => {
      socket.fire('catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: 'run-second', phase: 'staging' });
    });
    expect(await screen.findByText(/Preparing modeling workspace \(staging\)/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull();

    getActiveCatalogMetaHumanBuild.mockResolvedValueOnce({ taskId: 'task-real-second', runId: 'run-second', status: 'pending' });
    await act(async () => {
      socket.fire('catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: 'run-second', phase: 'queued' });
    });
    expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-real-second&source=user');
    expect(screen.getByText(/Modeling agent queued \(pending\)/)).toBeInTheDocument();
    view.unmount();
  });
});
