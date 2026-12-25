import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockApi = vi.hoisted(() => ({
  getHumanoidAvatarPresets: vi.fn(),
  listHumanoidAvatars: vi.fn(),
  createHumanoidAvatar: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.getHumanoidAvatarPresets.mockResolvedValue({
    defaultSpec: SAMPLE_AVATAR.spec,
    presets: [{ id: 'p1', label: 'Silver Leather Lead', description: 'Stylized lead', spec: SAMPLE_AVATAR.spec }],
    options: { styles: ['realistic', 'stylized'] },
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
});
