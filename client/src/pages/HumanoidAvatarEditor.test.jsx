import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockApi = vi.hoisted(() => ({
  getHumanoidAvatarPresets: vi.fn(),
  listHumanoidAvatars: vi.fn(),
  createHumanoidAvatar: vi.fn(),
  importMetaHumanAvatar: vi.fn(),
  updateHumanoidAvatar: vi.fn(),
  instructHumanoidAvatar: vi.fn(),
  attachHumanoidAvatarToCast: vi.fn(),
  deleteHumanoidAvatar: vi.fn(),
}));

vi.mock('../services/apiHumanoidAvatars.js', () => mockApi);
vi.mock('../services/apiCatalog.js', () => ({
  listCatalogIngredients: vi.fn(async () => ({ items: [{ id: 'cast-elena', name: 'Elena' }] })),
}));
vi.mock('../components/media/GlbViewer', () => ({
  default: ({ src }) => <div data-testid="mock-glb-viewer">{src}</div>,
}));

import HumanoidAvatarEditor from './HumanoidAvatarEditor.jsx';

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
  mockApi.getHumanoidAvatarPresets.mockResolvedValue({
    defaultSpec: SAMPLE_AVATAR.spec,
    metahumanLicenseNotice: LICENSE_NOTE,
    presets: [{ id: 'p1', label: 'Silver Leather Lead', description: 'Stylized lead', spec: SAMPLE_AVATAR.spec }],
    options: { styles: ['realistic', 'stylized'], backends: ['auto', 'procedural', 'mpfb2', 'metahuman'] },
  });
  mockApi.listHumanoidAvatars.mockResolvedValue({ avatars: [SAMPLE_AVATAR] });
});

describe('HumanoidAvatarEditor', () => {
  it('loads avatars, renders GlbViewer, and applies natural-language agent instructions', async () => {
    mockApi.instructHumanoidAvatar.mockResolvedValue({
      avatar: { ...SAMPLE_AVATAR, modelUrl: '/api/humanoid-avatars/avatar-test1/model.glb?v=2' },
      instructionResult: { summary: 'Applied 2 customizations: top: hoodie, top color: red.' },
    });

    render(<HumanoidAvatarEditor />);
    expect(await screen.findByTestId('mock-glb-viewer')).toHaveTextContent('avatar-test1/model.glb?v=1');

    const input = screen.getByPlaceholderText(/tall woman in her 40s/i);
    fireEvent.change(input, { target: { value: 'switch to a red hoodie' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => {
      expect(mockApi.instructHumanoidAvatar).toHaveBeenCalledWith('avatar-test1', { instructions: 'switch to a red hoodie' }, { silent: true });
    });
    expect(await screen.findByTestId('instruction-feedback')).toHaveTextContent('top: hoodie');
  });

  it('opens the MetaHuman import panel with the Epic license note and imports a MetaHuman avatar', async () => {
    mockApi.importMetaHumanAvatar.mockResolvedValue({
      avatar: SAMPLE_METAHUMAN,
      importReport: { sourceFormat: 'glb', skeleton: 'metahuman', voiceLipSyncReady: true },
    });

    render(<HumanoidAvatarEditor />);
    expect(await screen.findByTestId('mock-glb-viewer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toggle-metahuman-import'));
    const panel = await screen.findByTestId('metahuman-import-panel');
    expect(panel).toHaveTextContent(LICENSE_NOTE);

    fireEvent.change(screen.getByLabelText('MetaHuman local file path'), {
      target: { value: '/Users/adam/MetaHumans/nova.glb' },
    });
    fireEvent.change(screen.getByLabelText('MetaHuman avatar name'), {
      target: { value: 'Nova MetaHuman' },
    });

    const submitButtons = screen.getAllByRole('button', { name: /Import MetaHuman/i });
    fireEvent.click(submitButtons[submitButtons.length - 1]);

    await waitFor(() => {
      expect(mockApi.importMetaHumanAvatar).toHaveBeenCalledWith(
        { name: 'Nova MetaHuman', sourcePath: '/Users/adam/MetaHumans/nova.glb' },
        { silent: true },
      );
    });

    const detailsCard = await screen.findByTestId('metahuman-details-card');
    expect(detailsCard).toHaveTextContent(LICENSE_NOTE);
    expect(detailsCard).toHaveTextContent(/Voice lip sync & visemes wired/i);
    expect(screen.getByTestId('mock-glb-viewer')).toHaveTextContent('avatar-mh1/model.glb?v=1');
    expect(screen.getByRole('button', { name: 'Attach to Cast' })).toBeInTheDocument();
  });
});
