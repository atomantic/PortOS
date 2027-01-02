import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RIG_MOUTH_TARGETS } from '../../../server/lib/voice/riggedAvatar.js';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { useGLTF } from '../lib/three/gltf.js';
import { isWebGLAvailable } from '../lib/webglSupport.js';

const mockApi = vi.hoisted(() => ({
  getHumanoidAvatarPresets: vi.fn(),
  listHumanoidAvatars: vi.fn(),
  createHumanoidAvatar: vi.fn(),
  importMetaHumanAvatar: vi.fn(),
  updateHumanoidAvatar: vi.fn(),
  instructHumanoidAvatar: vi.fn(),
  attachHumanoidAvatarToCast: vi.fn(),
  deleteHumanoidAvatar: vi.fn(),
  getMpfb2Status: vi.fn(),
  installMpfb2: vi.fn(),
  listCatalogIngredientsByIds: vi.fn(),
  listCatalogIngredients: vi.fn(async () => ({ items: [{ id: 'cast-elena', name: 'Elena' }] })),
}));

vi.mock('../lib/webglSupport.js', async original => ({ ...(await original()), isWebGLAvailable: vi.fn() }));
vi.mock('../lib/three/gltf.js', () => ({ useGLTF: Object.assign(vi.fn(), { clear: vi.fn() }) }));
vi.mock('../lib/three/canvas.jsx', () => ({ ThreeCanvas: () => null }));
vi.mock('../services/apiHumanoidAvatars.js', () => mockApi);
vi.mock('../services/apiCatalogTypes.js', () => ({ listCatalogTypes: vi.fn(async () => ({ types: [] })) }));
vi.mock('../services/apiCatalog.js', () => ({
  listCatalogIngredientsByIds: mockApi.listCatalogIngredientsByIds,
  listCatalogIngredients: mockApi.listCatalogIngredients,
}));
vi.mock('../components/media/GlbViewer', () => ({
  default: ({ src, modelKey }) => <div data-testid="mock-glb-viewer" data-model-key={modelKey ?? ''}>{src}</div>,
}));

import { fetchAvatarLibrary, patchAvatarChannel, saveAvatarChannels } from '../services/apiVoiceAvatar.js';

vi.mock('../services/apiVoiceAvatar.js', () => ({
  fetchAvatarLibrary: vi.fn(),
  patchAvatarChannel: vi.fn(),
  saveAvatarChannels: vi.fn(),
}));

import HumanoidAvatarEditor from './HumanoidAvatarEditor.jsx';

function mountEditor(path = '/3d/avatars') {
  return render(<MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/3d/avatars/:avatarId?" element={<HumanoidAvatarEditor />} />
    </Routes>
  </MemoryRouter>);
}

const LICENSE_NOTE = 'Created with MetaHuman (Epic). Use under the Unreal Engine EULA; not for AI training.';

const SAMPLE_AVATAR = {
  id: 'avatar-test1',
  modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=1',
  castMediaKey: null,
  build: { backend: 'procedural', license: 'MIT', skeleton: 'mixamo', boneCount: 17, morphCount: 19, byteLength: 64_000 },
  spec: {
    version: 1,
    name: 'Elena',
    style: 'stylized',
    castIngredientId: 'cast-elena',
    body: { heightCm: 180, build: 0.45, age: 44, shoulders: 0.48, waist: 0.42, hips: 0.56, limbLength: 0.58, presentation: 'feminine' },
    face: { jawWidth: 0.42, browDepth: 0.45, noseLength: 0.48, cheekbones: 0.72, eyeSize: 0.62, eyeColor: '#5a8ba8' },
    skin: { tone: '#d7a98c', roughness: 0.52 },
    hair: { style: 'short', color: '#cfd4dc', volume: 0.55 },
    outfit: { top: 'leather_jacket', topColor: '#1b1d22', bottom: 'jeans', bottomColor: '#1e2530', footwear: 'boots', footwearColor: '#141314' },
  },
};

const SAMPLE_METAHUMAN = {
  id: 'avatar-mh1',
  modelUrl: '/api/humanoid-avatars/avatar-mh1/model.glb?v=1',
  castMediaKey: null,
  build: {
    backend: 'metahuman',
    license: 'Unreal Engine EULA (MetaHuman)',
    licenseNotice: LICENSE_NOTE,
    skeleton: 'metahuman',
    boneCount: 17,
    mappedJointCount: 17,
    morphFormat: 'arkit',
    sourceMorphCount: 52,
    morphCount: 19,
    mappedMorphs: { jaw_drop: 'jawOpen', eyes_closed_l: 'eyeBlinkLeft' },
    voiceLipSyncReady: true,
    sourceFilename: 'nova.glb',
    sourceFormat: 'glb',
    byteLength: 420_000,
    warnings: [],
  },
  spec: {
    ...SAMPLE_AVATAR.spec,
    name: 'Nova MetaHuman',
    style: 'realistic',
    castIngredientId: 'cast-elena',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  isWebGLAvailable.mockReturnValue(false);
  fetchAvatarLibrary.mockResolvedValue({ active: 0, channels: [{ avatar: null, label: '' }] });
  mockApi.getHumanoidAvatarPresets.mockResolvedValue({
    defaultSpec: SAMPLE_AVATAR.spec,
    metahumanLicenseNotice: LICENSE_NOTE,
    presets: [{ id: 'p1', label: 'Silver Leather Lead', description: 'Stylized lead', spec: SAMPLE_AVATAR.spec }],
    options: { styles: ['realistic', 'stylized'], backends: ['auto', 'procedural', 'mpfb2', 'metahuman'] },
  });
  mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR] });
  mockApi.getMpfb2Status.mockResolvedValue({ ready: false, reason: 'mpfb2-not-installed', detail: 'MPFB2 v2.0.18 addon is not installed yet.' });
});

// Exercise the real GLB clone, rig binding and fit effects without a GPU.
function fittedScene(studio = false) {
  const scene = new Group();
  const geometry = new BoxGeometry(.22, .22, .22);
  geometry.morphAttributes.position = [...RIG_MOUTH_TARGETS, 'portos_neck_width', 'portos_hair_volume'].map(name => {
    const shape = geometry.attributes.position.clone();
    shape.name = name;
    return shape;
  });
  const face = new Mesh(geometry, new MeshStandardMaterial());
  scene.add(face);
  const coat = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ normalMap: new Texture() }));
  coat.material.userData.portosFabric = true;
  scene.add(coat);
  if (studio) {
    face.material.name = 'Head';
    face.material.map = new Texture();
    face.material.map.name = 'Head_Basecolor';
    for (const side of [-1, 1]) {
      const eye = new Mesh(new BoxGeometry(.028, .028, .028), new MeshStandardMaterial({ map: new Texture() }));
      eye.material.name = side === -1 ? 'EyeLeft' : 'EyeRight';
      eye.material.map.name = 'Eyes_Color';
      eye.position.x = side * .032;
      scene.add(eye);
    }
  }
  isWebGLAvailable.mockReturnValue(true);
  useGLTF.mockReturnValue({ scene });
  return { face, clone: vi.spyOn(face, 'clone') };
}

describe('HumanoidAvatarEditor', () => {
  it('rehearses only supported fit controls on the preview clone and saves them without requiring DCC materials', async () => {
    const { face, clone } = fittedScene();
    const avatar = { ...SAMPLE_METAHUMAN, build: { ...SAMPLE_METAHUMAN.build, portraitCamera: { height: .4, target: [0, 0, 0] } } };
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [avatar] });
    mockApi.updateHumanoidAvatar.mockImplementationOnce(async (_, { spec }) => ({ avatar: { ...avatar, spec } }));
    mountEditor();
    const neck = await screen.findByLabelText('Neck width');
    expect(screen.queryByLabelText('Studio portrait')).toBeNull();
    expect(screen.queryByLabelText('Lapel width')).toBeNull();
    expect(screen.getByLabelText('Portrait zoom')).toHaveValue('100');
    fireEvent.change(screen.getByLabelText('Inspect angle'), { target: { value: '20' } });
    expect(screen.getByText('Calls use the front view')).toBeInTheDocument();
    fireEvent.change(neck, { target: { value: '-0.35' } });
    fireEvent.change(screen.getByLabelText('Hair volume'), { target: { value: '0.2' } });
    fireEvent.change(screen.getByLabelText('Fabric weave'), { target: { value: '0.75' } });
    const preview = clone.mock.results.at(-1).value;
    const index = face.morphTargetDictionary.portos_neck_width;
    expect(preview.morphTargetInfluences[index]).toBe(-.35);
    expect(face.morphTargetInfluences[index]).toBe(0);
    expect(screen.getByRole('button', { name: 'Use in Voice Call' })).toBeDisabled();
    expect(mockApi.updateHumanoidAvatar).not.toHaveBeenCalled();
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull());
    expect(mockApi.updateHumanoidAvatar.mock.calls[0][1].spec.portraitLook.fit).toEqual({
      neckWidth: -.35, hairVolume: .2, weave: .75,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reset fit' }));
    expect(preview.morphTargetInfluences[index]).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    expect(preview.morphTargetInfluences[index]).toBe(-.35);
    expect(save).toBeDisabled();
    expect(patchAvatarChannel).not.toHaveBeenCalled();
  });

  it('keeps studio and fit resets independent, including an explicit fit clear before editing the iris', async () => {
    fittedScene(true);
    const avatar = { ...SAMPLE_METAHUMAN, spec: {
      ...SAMPLE_METAHUMAN.spec, portraitLook: { iris: 'green', fit: { neckWidth: .2 } },
    } };
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [avatar] });
    mockApi.updateHumanoidAvatar.mockResolvedValueOnce({ avatar: SAMPLE_METAHUMAN });
    mountEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Reset look' }));
    expect(screen.getByLabelText('Neck width')).toHaveValue('0.2');
    expect(screen.getByLabelText('Iris color')).toHaveValue('hazel');
    fireEvent.click(screen.getByRole('button', { name: 'Reset fit' }));
    fireEvent.change(screen.getByLabelText('Iris color'), { target: { value: 'blue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull());
    expect(mockApi.updateHumanoidAvatar.mock.calls[0][1].spec.portraitLook).toMatchObject({ iris: 'blue', fit: {} });
  });

  it('previews a starter in an empty library and creates it locally only on request', async () => {
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [] });
    mockApi.createHumanoidAvatar.mockResolvedValueOnce({ avatar: SAMPLE_AVATAR });
    mountEditor();
    await screen.findByRole('region', { name: 'Starter portraits' });
    expect(screen.getByText(/import a MetaHuman GLB or FBX/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Import MetaHuman' }));
    expect(screen.getByLabelText('Upload MetaHuman file')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close MetaHuman import' }));
    fireEvent.click(screen.getByRole('button', { name: 'Smile' }));
    expect(mockApi.createHumanoidAvatar).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create avatar' }));
    expect(mockApi.createHumanoidAvatar).toHaveBeenCalledWith(
      { spec: SAMPLE_AVATAR.spec, backend: 'procedural' },
      expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
    );
    expect(await screen.findByLabelText('Select avatar')).toHaveValue(SAMPLE_AVATAR.id);
  });

  it('keeps a stale link unselected until the library opens the first voice-ready MetaHuman', async () => {
    const partial = {
      ...SAMPLE_METAHUMAN, id: 'avatar-partial', modelUrl: '/api/humanoid-avatars/avatar-partial/model.glb',
      build: { ...SAMPLE_METAHUMAN.build, lipSyncStatus: 'partial' },
    };
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR, partial, SAMPLE_METAHUMAN] });
    mountEditor('/3d/avatars/missing?channel=1');
    const library = await screen.findByRole('link', { name: 'Show the library' });
    expect(library).toHaveAttribute('href', '/3d/avatars?channel=1');
    const selector = screen.getByLabelText('Select avatar');
    expect(selector).toHaveValue('');
    expect(screen.queryByRole('region', { name: 'Starter portraits' })).toBeNull();
    fireEvent.click(library);
    await screen.findByTestId('metahuman-details-card');
    expect(selector).toHaveValue(SAMPLE_METAHUMAN.id);
    expect(Array.from(selector.options, option => option.textContent)).toEqual([
      'Elena (Stylized)', 'Nova MetaHuman (MetaHuman · Cast only)', 'Nova MetaHuman (MetaHuman · Voice ready)',
    ]);
    expect(mockApi.createHumanoidAvatar).not.toHaveBeenCalled();
    expect(patchAvatarChannel).not.toHaveBeenCalled();
  });

  it('regenerates a legacy procedural model lacking voice-ready morphs and hides the button when up to date', async () => {
    const legacy = {
      ...SAMPLE_AVATAR,
      build: { ...SAMPLE_AVATAR.build, voiceLipSyncReady: false, lipSyncStatus: 'none' },
    };
    const rebuilt = { ...SAMPLE_AVATAR, modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=2' };
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [legacy] });
    mockApi.updateHumanoidAvatar.mockResolvedValueOnce({ avatar: rebuilt });
    mountEditor();
    const button = await screen.findByRole('button', { name: 'Rebuild saved face' });
    expect(mockApi.updateHumanoidAvatar).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText(rebuilt.modelUrl)).toBeInTheDocument();
    expect(mockApi.updateHumanoidAvatar).toHaveBeenCalledWith(
      SAMPLE_AVATAR.id,
      { rebuild: true },
      expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
    );
    // Once rebuilt with full voice-ready face morphs, the legacy migration button stays hidden.
    expect(screen.queryByRole('button', { name: 'Rebuild saved face' })).toBeNull();
  });

  it('loads a channel link, saves its crop without changing agent settings and makes activation explicit', async () => {
    const camera = { height: .42, target: [0, 1.6, 0] };
    const other = { ...SAMPLE_METAHUMAN, build: { ...SAMPLE_METAHUMAN.build, portraitCamera: camera } };
    const library = { active: 0, channels: [
      { avatar: null, label: 'Lead' },
      { avatar: 'still.png', label: 'Scout', agent: { name: 'Ray', voiceId: 'piper:test' } },
    ] };
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR, other] });
    fetchAvatarLibrary.mockResolvedValue(library);
    patchAvatarChannel.mockImplementation(async (index, patch) => ({
      ...library, channels: library.channels.map((item, i) => index === i ? { ...item, ...patch } : item),
    }));
    saveAvatarChannels.mockImplementation(async patch => ({ ...await patchAvatarChannel.mock.results[0].value, ...patch }));
    mountEditor('/3d/avatars/avatar-mh1?channel=2');

    expect(await screen.findByLabelText('Voice channel')).toHaveValue('1');
    expect(screen.getByText('3D view unavailable')).toBeInTheDocument();
    expect(screen.getByText(/Ray · test/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Tune agent' })).toHaveAttribute('href', '/voice/call?tune=2');
    fireEvent.change(screen.getByLabelText('Portrait zoom'), { target: { value: '150' } });
    fireEvent.change(screen.getByLabelText('Portrait vertical'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use in Voice Call' }));
    expect(await screen.findByText('Assigned to CH2')).toBeInTheDocument();
    expect(patchAvatarChannel).toHaveBeenCalledWith(1, {
      renderer: 'rigged', rig: { humanoidAvatarId: other.id, sourceAvatar: 'still.png',
        camera: { height: .28, target: [0, 1.6 + .042, 0] } },
    }, { silent: true });
    expect(saveAvatarChannels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Put CH2 on air' }));
    expect(await screen.findByRole('link', { name: 'Open Voice Call' })).toHaveAttribute('href', '/voice/call');
    expect(saveAvatarChannels).toHaveBeenCalledWith({ active: 1 }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Reset framing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save framing' }));
    await waitFor(() => expect(patchAvatarChannel).toHaveBeenLastCalledWith(1, {
      renderer: 'rigged', rig: { humanoidAvatarId: other.id, sourceAvatar: 'still.png' },
    }, { silent: true }));
  });

  it('can retry an invalid response without writing a seed model, and never assigns a partial import', async () => {
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({}).mockResolvedValueOnce({ avatars: [
      { ...SAMPLE_METAHUMAN, build: { ...SAMPLE_METAHUMAN.build, voiceLipSyncReady: false, lipSyncStatus: 'partial' } },
    ] });
    mountEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Voice Call needs an export/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use in Voice Call' })).toBeNull();
    expect(mockApi.createHumanoidAvatar).not.toHaveBeenCalled();
  });

  it('guards unsaved edits, protects imported geometry and confirms deletion with affected channels', async () => {
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR, SAMPLE_METAHUMAN] });
    fetchAvatarLibrary.mockResolvedValue({ active: 0, channels: [{ rig: { humanoidAvatarId: SAMPLE_METAHUMAN.id } }] });
    mockApi.deleteHumanoidAvatar.mockResolvedValue({ deleted: true });
    mountEditor('/3d/avatars/avatar-test1');
    fireEvent.change(await screen.findByLabelText(/Height/), { target: { value: '192' } });
    fireEvent.change(screen.getByLabelText('Select avatar'), { target: { value: SAMPLE_METAHUMAN.id } });
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText(/Height/)).toHaveValue('192');
    fireEvent.change(screen.getByLabelText('Select avatar'), { target: { value: SAMPLE_METAHUMAN.id } });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await screen.findByTestId('metahuman-details-card');
    fireEvent.click(screen.getByRole('button', { name: 'Delete avatar' }));
    await screen.findByText(/CH1 will use the still portrait/);
    expect(mockApi.deleteHumanoidAvatar).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByLabelText(/Height/);
    expect(mockApi.deleteHumanoidAvatar).toHaveBeenCalledWith(
      SAMPLE_METAHUMAN.id,
      expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
    );
    expect(mockApi.updateHumanoidAvatar).not.toHaveBeenCalled();
  });

  it('uses the saved rig on the selected voice channel without uploading a portrait', async () => {
    const library = {
      active: 0,
      channels: [{ label: 'Lead', avatar: null }, { label: 'Scout', avatar: 'fallback.png' }],
    };
    fetchAvatarLibrary.mockResolvedValue(library);
    patchAvatarChannel.mockResolvedValue(library);
    mountEditor();

    const channel = await screen.findByRole('combobox', { name: 'Voice channel' });
    fireEvent.change(channel, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use in Voice Call' }));
    await waitFor(() => expect(patchAvatarChannel).toHaveBeenCalledWith(1, {
      renderer: 'rigged',
      rig: { humanoidAvatarId: SAMPLE_AVATAR.id, sourceAvatar: 'fallback.png' },
    }, { silent: true }));
    expect(mockApi.attachHumanoidAvatarToCast).not.toHaveBeenCalled();
  });

  it('loads avatars, renders GlbViewer, and applies natural-language agent instructions', async () => {
    mockApi.instructHumanoidAvatar.mockResolvedValue({
      avatar: { ...SAMPLE_AVATAR, modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=2' },
      instructionResult: { summary: 'Applied 2 customizations: top: hoodie, top color: red.' },
    });

    mountEditor();
    const viewerEl = await screen.findByTestId('mock-glb-viewer');
    expect(viewerEl).toHaveTextContent('avatar-test1/model.glb?v=1');
    expect(viewerEl).toHaveAttribute('data-model-key', '/api/humanoid-avatars/avatar-test1/model.glb?v=1');

    const input = screen.getByPlaceholderText(/tall woman in her 40s/i);
    fireEvent.change(input, { target: { value: 'switch to a red hoodie' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => {
      expect(mockApi.instructHumanoidAvatar).toHaveBeenCalledWith(
        'avatar-test1',
        { spec: SAMPLE_AVATAR.spec, instructions: 'switch to a red hoodie', backend: 'procedural' },
        expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
      );
    });
    expect(await screen.findByTestId('instruction-feedback')).toHaveTextContent('top: hoodie');
  });

  it('saves unsaved edits before attaching to Cast, and picking a Cast target alone does not dirty the build', async () => {
    const edited = { ...SAMPLE_AVATAR, spec: { ...SAMPLE_AVATAR.spec, body: { ...SAMPLE_AVATAR.spec.body, heightCm: 195 } } };
    mockApi.updateHumanoidAvatar.mockResolvedValue({ avatar: { ...edited, modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=2' } });
    mockApi.attachHumanoidAvatarToCast.mockResolvedValue({
      avatar: { ...edited, spec: { ...edited.spec, castIngredientId: 'cast-elena' }, castMediaKey: 'media-1' },
    });

    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    // Choosing a Cast target alone leaves the build clean.
    fireEvent.change(screen.getByLabelText('Cast catalog entry'), { target: { value: 'cast-elena' } });
    expect(screen.getByRole('button', { name: '3D Model Up to Date' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach to Cast' })).toBeEnabled();

    // Edit a proportion, then attach before saving.
    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '195' } });
    expect(screen.getByRole('button', { name: 'Rebuild 3D Model' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Attach to Cast' }));

    await waitFor(() => expect(mockApi.attachHumanoidAvatarToCast).toHaveBeenCalled());
    expect(mockApi.updateHumanoidAvatar).toHaveBeenCalledTimes(1);
    const savedSpec = mockApi.updateHumanoidAvatar.mock.calls[0][1].spec;
    expect(savedSpec.body.heightCm).toBe(195);
    expect(mockApi.updateHumanoidAvatar.mock.invocationCallOrder[0])
      .toBeLessThan(mockApi.attachHumanoidAvatarToCast.mock.invocationCallOrder[0]);
    expect(mockApi.attachHumanoidAvatarToCast).toHaveBeenCalledWith(
      'avatar-test1',
      { castIngredientId: 'cast-elena' },
      expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '3D Model Up to Date' })).toBeDisabled());
    expect(screen.getByLabelText(/Height/i)).toHaveValue('195');
  });

  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((r, j) => { resolve = r; reject = j; });
    return { promise, resolve, reject };
  };

  it('preserves a second crop made while the first channel update is in flight', async () => {
    const avatar = { ...SAMPLE_AVATAR, build: { ...SAMPLE_AVATAR.build, portraitCamera: { height: .45, target: [0, 1.5, 0] } } };
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [avatar] });
    const pending = deferred();
    patchAvatarChannel.mockReturnValueOnce(pending.promise);
    mountEditor('/3d/avatars/avatar-test1?channel=1');
    const slider = await screen.findByLabelText('Portrait zoom');
    fireEvent.change(slider, { target: { value: '125' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Use in Voice Call' }));
    fireEvent.change(slider, { target: { value: '135' } });
    pending.resolve({ active: 0, channels: [patchAvatarChannel.mock.calls[0][1]] });
    expect(await screen.findByRole('button', { name: 'Save framing' })).toBeEnabled();
    expect(slider).toHaveValue('135');
  });

  it('searches the full character library when the Cast list fills a page', async () => {
    const entry = { id: 'guest', name: 'Studio guest', type: 'character', payload: {} };
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i ? `cast-${i}` : 'cast-elena', name: `Cast ${i}`, type: 'character' }));
    mockApi.listCatalogIngredients.mockResolvedValueOnce({ items }).mockResolvedValueOnce({ items: [entry] });
    mockApi.listCatalogIngredientsByIds.mockResolvedValueOnce([entry]);
    mountEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Search all Cast' }));
    fireEvent.click(await screen.findByText('Studio guest'));
    expect(mockApi.listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'character', limit: 50 }));
    expect(await screen.findByRole('option', { name: 'Studio guest' })).toHaveValue('guest');
    expect(screen.getByLabelText('Cast catalog entry')).toHaveValue('guest');
    expect(screen.getByRole('button', { name: 'Attach to Cast' })).toBeEnabled();
    expect(mockApi.attachHumanoidAvatarToCast).not.toHaveBeenCalled();
  });

  it('recovers a saved character outside the Cast page and refuses a missing link', async () => {
    const older = { ...SAMPLE_AVATAR, spec: { ...SAMPLE_AVATAR.spec, castIngredientId: 'older' } };
    const missing = { ...SAMPLE_AVATAR, id: 'missing-target', spec: { ...SAMPLE_AVATAR.spec, castIngredientId: 'gone' } };
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [older, missing] });
    mockApi.listCatalogIngredientsByIds.mockResolvedValueOnce([{ id: 'older', name: 'Archive guest', type: 'character' }])
      .mockResolvedValueOnce([]);
    mockApi.attachHumanoidAvatarToCast.mockResolvedValueOnce({ avatar: { ...older, castMediaKey: 'current-model' } });
    mountEditor();
    expect(await screen.findByRole('option', { name: 'Archive guest' })).toHaveValue('older');
    expect(mockApi.listCatalogIngredientsByIds).toHaveBeenCalledWith(['older'], expect.objectContaining({ silent: true }));
    expect(screen.getByLabelText('Cast catalog entry')).toHaveValue('older');
    fireEvent.click(screen.getByRole('button', { name: 'Attach to Cast' }));
    await screen.findByText('Attached');
    expect(mockApi.attachHumanoidAvatarToCast).toHaveBeenCalledWith(
      older.id,
      { castIngredientId: 'older' },
      expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
    );
    fireEvent.change(screen.getByLabelText('Select avatar'), { target: { value: missing.id } });
    await screen.findByRole('option', { name: 'Character unavailable' });
    expect(screen.getByRole('button', { name: 'Attach to Cast' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Cast catalog entry'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled();
  });

  it('sends unsaved draft edits along with an agent instruction', async () => {
    mockApi.instructHumanoidAvatar.mockImplementation(async (_id, payload) => ({
      avatar: { ...SAMPLE_AVATAR, spec: payload.spec, modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=3' },
      instructionResult: { summary: 'Applied 1 customization: top: hoodie.' },
    }));
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '195' } });
    fireEvent.change(screen.getByPlaceholderText(/tall woman in her 40s/i), { target: { value: 'put on a hoodie' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await screen.findByTestId('instruction-feedback');
    const payload = mockApi.instructHumanoidAvatar.mock.calls[0][1];
    expect(payload.instructions).toBe('put on a hoodie');
    expect(payload.spec.body.heightCm).toBe(195);
    expect(mockApi.updateHumanoidAvatar).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Height/i)).toHaveValue('195');
  });

  it('disables the avatar selector while a request is pending and ignores a late response for another avatar', async () => {
    const other = { ...SAMPLE_AVATAR, id: 'avatar-test2', spec: { ...SAMPLE_AVATAR.spec, name: 'Marcus', body: { ...SAMPLE_AVATAR.spec.body, heightCm: 170 } } };
    mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR, other] });
    const pending = deferred();
    mockApi.updateHumanoidAvatar.mockReturnValue(pending.promise);
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '195' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild 3D Model' }));
    await waitFor(() => expect(mockApi.updateHumanoidAvatar).toHaveBeenCalledTimes(1));

    const selector = screen.getByLabelText('Select avatar');
    expect(selector).toBeDisabled();
    expect(screen.getByLabelText(/Height/i)).toBeDisabled();

    // Even if the selection changes underneath, the late response must not replace the other avatar's draft.
    fireEvent.change(selector, { target: { value: 'avatar-test2' } });
    expect(screen.getByLabelText(/Height/i)).toHaveValue('195');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText(/Height/i)).toHaveValue('170');
    pending.resolve({ avatar: { ...SAMPLE_AVATAR, spec: { ...SAMPLE_AVATAR.spec, body: { ...SAMPLE_AVATAR.spec.body, heightCm: 195 } } } });

    await waitFor(() => expect(screen.getByLabelText('Select avatar')).toBeEnabled());
    expect(screen.getByLabelText('Select avatar')).toHaveValue('avatar-test2');
    expect(screen.getByLabelText(/Height/i)).toHaveValue('170');
  });

  it('keeps edits made while Save & Build is waiting on the API', async () => {
    const pending = deferred();
    mockApi.updateHumanoidAvatar.mockReturnValue(pending.promise);
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '195' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild 3D Model' }));
    await waitFor(() => expect(mockApi.updateHumanoidAvatar).toHaveBeenCalledTimes(1));

    // Newer edit while the save is in flight.
    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '150' } });
    pending.resolve({ avatar: { ...SAMPLE_AVATAR, spec: { ...SAMPLE_AVATAR.spec, body: { ...SAMPLE_AVATAR.spec.body, heightCm: 195 } } } });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Rebuild 3D Model' })).toBeEnabled());
    expect(screen.getByLabelText(/Height/i)).toHaveValue('150');
  });

  it('keeps edits and a new Cast choice made while attach is waiting on the API', async () => {
    const pending = deferred();
    mockApi.attachHumanoidAvatarToCast.mockReturnValue(pending.promise);
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText('Cast catalog entry'), { target: { value: 'cast-elena' } });
    fireEvent.click(screen.getByRole('button', { name: 'Attach to Cast' }));
    await waitFor(() => expect(mockApi.attachHumanoidAvatarToCast).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '160' } });
    pending.resolve({
      avatar: { ...SAMPLE_AVATAR, spec: { ...SAMPLE_AVATAR.spec, castIngredientId: 'cast-elena' }, castMediaKey: 'media-1' },
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Rebuild 3D Model' })).toBeEnabled());
    expect(screen.getByLabelText(/Height/i)).toHaveValue('160');
    expect(screen.getByLabelText('Cast catalog entry')).toHaveValue('cast-elena');
  });

  it('opens the MetaHuman import panel with the Epic license note and imports a MetaHuman avatar', async () => {
    mockApi.importMetaHumanAvatar.mockResolvedValue({
      avatar: SAMPLE_METAHUMAN,
      importReport: { sourceFormat: 'glb', skeleton: 'metahuman', voiceLipSyncReady: true },
    });

    mountEditor();
    expect(await screen.findByTestId('mock-glb-viewer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toggle-metahuman-import'));
    const panel = await screen.findByTestId('metahuman-import-panel');
    expect(panel).toHaveTextContent(LICENSE_NOTE);

    fireEvent.change(screen.getByLabelText('MetaHuman local file path'), {
      target: { value: '/fixtures/exports/nova.glb' },
    });
    fireEvent.change(screen.getByLabelText('MetaHuman avatar name'), {
      target: { value: 'Nova MetaHuman' },
    });

    const submitButtons = screen.getAllByRole('button', { name: /Import MetaHuman/i });
    fireEvent.click(submitButtons[submitButtons.length - 1]);

    await waitFor(() => {
      expect(mockApi.importMetaHumanAvatar).toHaveBeenCalledWith(
        { name: 'Nova MetaHuman', sourcePath: '/fixtures/exports/nova.glb' },
        expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
      );
    });

    const detailsCard = await screen.findByTestId('metahuman-details-card');
    const mhDiagnostics = screen.getByTestId('metahuman-engine-diagnostics');
    expect(mhDiagnostics).not.toHaveAttribute('open');
    expect(detailsCard).toHaveTextContent(LICENSE_NOTE);
    expect(detailsCard).toHaveTextContent(/Voice lip sync & visemes wired/i);
    expect(screen.getByRole('tab', { name: 'Call preview' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: '3D model' }));
    expect(await screen.findByTestId('mock-glb-viewer')).toHaveTextContent('avatar-mh1/model.glb?v=1');
    expect(screen.getByRole('button', { name: 'Attach to Cast' })).toBeInTheDocument();
  });

  it('syncs the backend selector when switching between two saved avatars and preserves per-avatar backend on edit', async () => {
    const avatarProc = {
      id: 'avatar-proc',
      spec: {
        name: 'Procedural Realistic',
        style: 'realistic',
        castIngredientId: null,
        body: { heightCm: 172, build: 0.5, age: 30, shoulders: 0.5, waist: 0.5, hips: 0.5, limbLength: 0.5, presentation: 'neutral' },
        face: { jawWidth: 0.5, browDepth: 0.5, noseLength: 0.5, cheekbones: 0.5, eyeSize: 0.5, eyeColor: '#4b6b8a' },
        skin: { tone: '#d8a98a', roughness: 0.58 },
        hair: { style: 'short', color: '#2c221e', volume: 0.5 },
        outfit: { top: 'jacket', topColor: '#262930', bottom: 'jeans', bottomColor: '#2a3b52', footwear: 'boots', footwearColor: '#1f1d1c' },
      },
      build: { backend: 'procedural', requestedBackend: 'procedural', license: 'MIT', skeleton: 'mixamo', boneCount: 17, morphCount: 19, byteLength: 32000 },
      modelUrl: '/api/humanoid-avatars/avatar-proc/model.glb?v=1',
    };
    const avatarMhr = {
      ...avatarProc,
      id: 'avatar-mhr',
      spec: { ...avatarProc.spec, name: 'MHR Realistic' },
      build: { ...avatarProc.build, backend: 'mhr', requestedBackend: 'mhr' },
      modelUrl: '/api/humanoid-avatars/avatar-mhr/model.glb?v=1',
    };

    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [avatarProc, avatarMhr] });
    mockApi.instructHumanoidAvatar.mockResolvedValueOnce({
      avatar: avatarProc,
      instructionResult: { summary: 'Applied hoodie' },
    });

    mountEditor();

    const backendSelect = await screen.findByLabelText('Body backend');
    expect(backendSelect.value).toBe('procedural');

    const avatarSelect = screen.getByLabelText('Select avatar');
    fireEvent.change(avatarSelect, { target: { value: 'avatar-mhr' } });
    expect(backendSelect.value).toBe('mhr');

    fireEvent.change(avatarSelect, { target: { value: 'avatar-proc' } });
    expect(backendSelect.value).toBe('procedural');

    const input = screen.getByLabelText('Instruct agent to customize avatar');
    fireEvent.change(input, { target: { value: 'wear a hoodie' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(() => {
      expect(mockApi.instructHumanoidAvatar).toHaveBeenCalledWith(
        'avatar-proc',
        { spec: avatarProc.spec, instructions: 'wear a hoodie', backend: 'procedural' },
        expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
      );
    });
  });

  it('reconciles realistic fallback style labels and shows plain-language fallback guidance with raw details in Engine & diagnostics', async () => {
    const fallbackAvatar = {
      id: 'avatar-fb',
      spec: {
        name: 'Indie Vocalist',
        style: 'realistic',
        castIngredientId: null,
        body: { heightCm: 168, build: 0.4, age: 27, shoulders: 0.44, waist: 0.44, hips: 0.54, limbLength: 0.52, presentation: 'feminine' },
        face: { jawWidth: 0.44, browDepth: 0.4, noseLength: 0.46, cheekbones: 0.6, eyeSize: 0.56, eyeColor: '#4c7a56' },
        skin: { tone: '#e2b99b', roughness: 0.58 },
        hair: { style: 'long', color: '#7a3320', volume: 0.65 },
        outfit: { top: 'hoodie', topColor: '#6f2232', bottom: 'jeans', bottomColor: '#293d5c', footwear: 'sneakers', footwearColor: '#dcd9d2' },
      },
      build: {
        backend: 'procedural',
        requestedBackend: 'auto',
        fallbackFrom: 'mhr',
        fallbackReason: 'MHR assets not cached locally',
        license: 'MIT',
        skeleton: 'mixamo',
        boneCount: 17,
        morphCount: 19,
        byteLength: 32000,
      },
      modelUrl: '/api/humanoid-avatars/avatar-fb/model.glb?v=1',
    };
    mockApi.listHumanoidAvatars.mockResolvedValueOnce({ avatars: [fallbackAvatar] });
    mountEditor();
    const notice = await screen.findByTestId('backend-fallback-notice');
    expect(notice.textContent).toContain('Realistic body assets are not downloaded yet');
    expect(notice.textContent).not.toMatch(/\bMHR\b|\bprocedural\b|\bbpy\b/i);
    expect(screen.getByRole('button', { name: 'Download realistic assets & rebuild' })).toBeInTheDocument();

    const selector = screen.getByLabelText('Select avatar');
    expect(selector.options[0].textContent).toBe('Indie Vocalist (Realistic · Stylized fallback)');
    expect(screen.getByRole('button', { name: 'realistic' })).toHaveAttribute('aria-pressed', 'true');

    const engineDisclosure = screen.getByTestId('engine-diagnostics-disclosure');
    expect(engineDisclosure).not.toHaveAttribute('open');
    expect(screen.getByTestId('fallback-technical-details')).toHaveTextContent('MHR assets not cached locally');
    expect(screen.getByTestId('preview-technical-details')).not.toHaveAttribute('open');
  });

  it('exposes the MPFB2 backend option inside Engine & diagnostics with plain-language guidance and triggers on-demand install', async () => {
    mockApi.installMpfb2.mockResolvedValue({
      installed: true,
      status: { ready: true, reason: null, detail: 'MPFB2 v2.0.18 ready with Blender 5.2.3.' },
    });
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    const engineDisclosure = screen.getByTestId('engine-diagnostics-disclosure');
    expect(engineDisclosure).not.toHaveAttribute('open');

    const backendSelect = screen.getByLabelText('Body backend');
    fireEvent.change(backendSelect, { target: { value: 'mpfb2' } });

    const banner = await screen.findByTestId('mpfb2-status-banner');
    expect(banner.textContent).toContain('MakeHuman realistic body assets are not installed yet');
    const techDetails = screen.getByTestId('mpfb2-technical-details');
    expect(techDetails).not.toHaveAttribute('open');
    expect(techDetails.textContent).toContain('MPFB2 v2.0.18 addon is not installed yet');

    fireEvent.click(screen.getByRole('button', { name: 'Install MakeHuman assets' }));
    await waitFor(() => {
      expect(mockApi.installMpfb2).toHaveBeenCalledWith(
        { includeStarterPacks: true },
        expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
      );
    });
    expect((await screen.findByTestId('mpfb2-status-banner')).textContent).toContain('MakeHuman realistic body support is ready.');
  });

  it('shows a staged status banner during rebuild, keeps preview tabs interactive, and cancels without losing unsaved edits', async () => {
    const pending = deferred();
    let capturedSignal = null;
    mockApi.updateHumanoidAvatar.mockImplementationOnce((_id, _payload, options) => {
      capturedSignal = options?.signal ?? null;
      return pending.promise;
    });
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText(/Height/i), { target: { value: '194' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild 3D Model' }));

    const statusBanner = await screen.findByTestId('build-status-banner');
    expect(statusBanner).toHaveTextContent('Building 3D model: applying appearance updates');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal.aborted).toBe(false);

    // Non-mutating preview view tabs stay interactive while the rebuild is in flight.
    const callPreviewTab = screen.getByRole('tab', { name: 'Call preview' });
    expect(callPreviewTab).not.toBeDisabled();
    fireEvent.click(callPreviewTab);
    expect(callPreviewTab).toHaveAttribute('aria-selected', 'true');

    // Cancel aborts the request, clears the banner, restores editing controls, and keeps unsaved edits.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(capturedSignal.aborted).toBe(true);
    expect(screen.queryByTestId('build-status-banner')).toBeNull();
    expect(screen.getByLabelText(/Height/i)).toBeEnabled();
    expect(screen.getByLabelText(/Height/i)).toHaveValue('194');
    expect(screen.getByRole('button', { name: 'Rebuild 3D Model' })).toBeEnabled();

    // Even if the cancelled promise resolves later, it must not clobber the draft.
    pending.resolve({ avatar: SAMPLE_AVATAR });
    await waitFor(() => expect(screen.getByLabelText(/Height/i)).toHaveValue('194'));
  });

  it('shows an inline Retry action in the status banner when a rebuild fails and blocks concurrent mutations during MPFB2 install', async () => {
    const installPending = deferred();
    mockApi.installMpfb2.mockReturnValueOnce(installPending.promise);
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText('Body backend'), { target: { value: 'mpfb2' } });
    await screen.findByTestId('mpfb2-status-banner');
    fireEvent.click(screen.getByRole('button', { name: 'Install MakeHuman assets' }));

    expect(await screen.findByTestId('build-status-banner')).toHaveTextContent('Installing MakeHuman assets…');
    expect(screen.getByRole('button', { name: 'Rebuild 3D Model' })).toBeDisabled();

    installPending.reject(new Error('Network interrupted'));
    const errorBanner = await screen.findByRole('alert');
    expect(errorBanner).toHaveTextContent('Network interrupted');

    mockApi.installMpfb2.mockResolvedValueOnce({
      installed: true,
      status: { ready: true, reason: null, detail: 'MPFB2 ready.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mockApi.installMpfb2).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('build-status-banner')).toBeNull());
  });

  it('reconciles MPFB2 readiness status after cancelling an in-flight install', async () => {
    const installPending = deferred();
    let capturedSignal = null;
    mockApi.installMpfb2.mockImplementationOnce((_payload, options) => {
      capturedSignal = options?.signal ?? null;
      return installPending.promise;
    });
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText('Body backend'), { target: { value: 'mpfb2' } });
    await screen.findByTestId('mpfb2-status-banner');
    const initialStatusCalls = mockApi.getMpfb2Status.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'Install MakeHuman assets' }));
    expect(await screen.findByTestId('build-status-banner')).toHaveTextContent('Installing MakeHuman assets…');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.queryByTestId('build-status-banner')).toBeNull();
    await waitFor(() => expect(mockApi.getMpfb2Status).toHaveBeenCalledTimes(initialStatusCalls + 1));
  });

  it('handles HOST_CONTROL_FORBIDDEN (403) gracefully when checking MPFB2 status remotely', async () => {
    mockApi.getMpfb2Status.mockRejectedValueOnce(Object.assign(
      new Error('Host control requires an operator session.'),
      { status: 403, code: 'HOST_CONTROL_FORBIDDEN' },
    ));
    mountEditor();
    await screen.findByTestId('mock-glb-viewer');

    fireEvent.change(screen.getByLabelText('Body backend'), { target: { value: 'mpfb2' } });
    const banner = await screen.findByTestId('mpfb2-status-banner');
    expect(banner).toHaveTextContent(/Host control is required/i);
    expect(mockApi.getMpfb2Status).toHaveBeenCalledWith({ silent: true, hostControlOptional: true });
    expect(screen.queryByRole('button', { name: /Install MakeHuman assets/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
  });
});
