import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ThreejsModels from './ThreejsModels';

vi.mock('../services/apiThreejsModels.js', () => ({
  getThreejsProductSheet: vi.fn(async () => ({ sheet: null })),
  createThreejsModel: vi.fn(),
  getThreejsModel: vi.fn(),
  listThreejsModelFamilies: vi.fn(),
  listThreejsModelSummaries: vi.fn(),
}));

const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider }));

vi.mock('../components/imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect }) => open ? (
    <button
      type="button"
      onClick={() => onSelect({ filename: 'alternate-beacon.png', previewUrl: '/data/images/alternate-beacon.png' })}
    >
      Pick alternate beacon
    </button>
  ) : null,
}));

import { createThreejsModel, listThreejsModelFamilies, listThreejsModelSummaries } from '../services/apiThreejsModels.js';

function LocationProbe() {
  return <output aria-label="Current query">{useLocation().search}</output>;
}

const FAMILY_OPTIONS = [
  { id: 'general', label: 'General (no checklist)', description: 'One general-purpose prompt.' },
  { id: 'vehicle', label: 'Vehicle', description: 'Cars, ships, aircraft.' },
];

describe('ThreejsModels', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'vision-api', providerName: 'Vision API', model: 'vision-pro', effort: '' }));
    getActiveProvider.mockResolvedValue({ id: 'vision-api', name: 'Vision API' });
    listThreejsModelSummaries.mockResolvedValue([]);
    listThreejsModelFamilies.mockResolvedValue(FAMILY_OPTIONS);
  });

  it('starts a model from a gallery deep link with the fixed global default model and navigates to its workspace', async () => {
    createThreejsModel.mockResolvedValue({ id: 'threejs-example', status: 'generating' });
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <Routes>
          <Route path="/3d/threejs" element={<ThreejsModels />} />
          <Route path="/3d/threejs/:id" element={<div>Model workspace opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: /Default model: Vision API · vision-pro/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Model name')).toHaveValue('Example Robot');
    fireEvent.change(screen.getByLabelText(/Modeling direction/), {
      target: { value: 'Keep the antenna articulated.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate model' }));

    await waitFor(() => expect(createThreejsModel).toHaveBeenCalledWith({
      name: 'Example Robot',
      filename: 'example-robot.png',
      prompt: 'Keep the antenna articulated.',
      providerId: 'vision-api',
      model: 'vision-pro',
      family: 'general',
      referenceImages: [],
    }, { silent: true }));
    expect(await screen.findByText('Model workspace opened')).toBeInTheDocument();
  });

  it('omits providerId and model in Auto mode', async () => {
    localStorage.removeItem('portos.defaultModel.browserPick');
    createThreejsModel.mockResolvedValue({ id: 'threejs-example', status: 'generating' });
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <Routes>
          <Route path="/3d/threejs" element={<ThreejsModels />} />
          <Route path="/3d/threejs/:id" element={<div>Model workspace opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate model' }));

    await waitFor(() => expect(createThreejsModel).toHaveBeenCalledWith({
      name: 'Example Robot',
      filename: 'example-robot.png',
      prompt: '',
      family: 'general',
      referenceImages: [],
    }, { silent: true }));
  });

  it('sends the chosen subject family and shows what it narrows to', async () => {
    createThreejsModel.mockResolvedValue({ id: 'threejs-example', status: 'generating' });
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <Routes>
          <Route path="/3d/threejs" element={<ThreejsModels />} />
          <Route path="/3d/threejs/:id" element={<div>Model workspace opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const picker = await screen.findByLabelText(/Subject family/);
    fireEvent.change(picker, { target: { value: 'vehicle' } });
    expect(screen.getByText('Cars, ships, aircraft.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate model' }));

    await waitFor(() => expect(createThreejsModel).toHaveBeenCalledWith(
      expect.objectContaining({ family: 'vehicle' }),
      { silent: true },
    ));
  });

  it('offers a call to action that opens the image picker when no models exist', async () => {
    render(
      <MemoryRouter initialEntries={['/3d/threejs']}>
        <ThreejsModels />
      </MemoryRouter>
    );
    expect(await screen.findByText('No procedural models yet')).toBeInTheDocument();
    const cta = screen.getByRole('button', { name: 'Choose a source image' });
    fireEvent.click(cta);
    // The picker only renders while open, so its appearance proves the action
    // is wired — a conversion that dropped it would leave a dead-end block.
    expect(await screen.findByRole('button', { name: 'Pick alternate beacon' })).toBeInTheDocument();
  });

  it('shows neither the select nor an error while the taxonomy read is in flight', async () => {
    listThreejsModelFamilies.mockReturnValue(new Promise(() => {}));
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <ThreejsModels />
      </MemoryRouter>,
    );
    // Let the model-list read settle inside act so its state update is not orphaned.
    await act(async () => {});
    expect(screen.queryByLabelText(/Subject family/)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed to load/i)).not.toBeInTheDocument();
  });

  it('shows a failure with Retry instead of an empty select, and Retry restores the select', async () => {
    listThreejsModelFamilies
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(FAMILY_OPTIONS);
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <ThreejsModels />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Subject families failed to load/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Subject family/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByLabelText(/Subject family/)).toBeInTheDocument();
    expect(screen.queryByText(/failed to load/)).not.toBeInTheDocument();
    expect(listThreejsModelFamilies).toHaveBeenCalledTimes(2);
  });

  it('still creates the model with the general family when the taxonomy read failed', async () => {
    // Creation must still work — it simply gets the general-purpose prompt.
    listThreejsModelFamilies.mockRejectedValue(new Error('offline'));
    createThreejsModel.mockResolvedValue({ id: 'threejs-example', status: 'generating' });
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <Routes>
          <Route path="/3d/threejs" element={<ThreejsModels />} />
          <Route path="/3d/threejs/:id" element={<div>Model workspace opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Subject families failed to load/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate model' }));
    await waitFor(() => expect(createThreejsModel).toHaveBeenCalledWith(
      expect.objectContaining({ family: 'general' }),
      { silent: true },
    ));
  });

  it('keeps a newly picked gallery image in the shareable URL', async () => {
    render(
      <MemoryRouter initialEntries={['/3d/threejs?image=example-robot.png']}>
        <Routes>
          <Route path="/3d/threejs" element={<><ThreejsModels /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Change image/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick alternate beacon' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Current query')).toHaveTextContent('?image=alternate-beacon.png');
      expect(screen.getByLabelText('Model name')).toHaveValue('Alternate Beacon');
    });
  });
});

describe('ThreejsModels failed list read', () => {
  it('shows a Retry instead of the empty copy, and recovers on Retry', async () => {
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'vision-api', name: 'Vision API' });
    listThreejsModelFamilies.mockResolvedValue(FAMILY_OPTIONS);
    listThreejsModelSummaries.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue([
      { id: 'threejs-example', name: 'Example Robot', status: 'ready', createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    render(<MemoryRouter initialEntries={['/3d/threejs']}><ThreejsModels /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load model workspaces');
    expect(screen.queryByText('No procedural models yet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Robot')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
