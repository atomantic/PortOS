import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
vi.mock('../../services/apiCatalog', () => ({ generateCatalogSurfaceMap: vi.fn(), generateCatalogView: vi.fn(), updateCatalogIngredientMediaLibrary: vi.fn() }));
vi.mock('../../hooks/useModelInputPreview', () => ({ useModelInputPreview: () => ({ preview: { sentPrompt: 'example' }, error: null }) }));
vi.mock('../../hooks/useImageRenderSettings', () => {
  const Icon = () => null;
  return { default: () => ({
    backends: [{ id: 'codex', label: 'Codex', icon: Icon }, { id: 'gemini', label: 'Gemini', icon: Icon }], imageCfg: { mode: 'codex' },
  }) };
});
vi.mock('../media/GlbViewer', () => ({ default: ({ src }) => <div data-testid="glb">{src}</div> }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
import Catalog3dPanel from './Catalog3dPanel';
import { generateCatalogSurfaceMap, generateCatalogView, updateCatalogIngredientMediaLibrary } from '../../services/apiCatalog';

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
  generateCatalogSurfaceMap.mockResolvedValue({ jobId: 'job' });
  generateCatalogView.mockResolvedValue({ jobId: 'job' });
  updateCatalogIngredientMediaLibrary.mockResolvedValue({});
});

describe('Catalog3dPanel', () => {
  it('shows the size, each view, every candidate with its check, and out-of-date maps', async () => {
    await mountReady();
    expect(screen.getByText('about 2 m tall')).toBeTruthy();
    expect(screen.getByText('No side view yet.')).toBeTruthy();
    expect(screen.getByText('Depth map · 2')).toBeTruthy();
    expect(screen.getAllByText('Format OK')).toHaveLength(2);
    expect(screen.getAllByText('The depth map is nearly flat.').length).toBeGreaterThan(0);
    expect(screen.getByText('Out of date')).toBeTruthy();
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

  it('asks for camera height and field of view on an environment view', async () => {
    await mountReady({ record: { id: 'place', type: 'place', payload: {} } });
    expect(screen.getByText('No real-world size yet. Add its measured size on the Profile tab.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Camera height (m)'), { target: { value: '1.7' } });
    fireEvent.blur(screen.getByLabelText('Camera height (m)'));
    await waitFor(() => expect(updateCatalogIngredientMediaLibrary).toHaveBeenCalledWith('place', { mediaKey: 'front.png', kind: 'reference', view: { slot: 'front', cameraHeightM: 1.7 } }));
  });
});
