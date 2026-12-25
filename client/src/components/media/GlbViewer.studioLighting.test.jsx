// The studio lighting lab inside the GLB viewer, on the CPU-only scene host the
// GlbViewer tests use: opening it swaps the default lights for the setup's spot
// lights, presets rebuild the rig, and closing it restores the plain preview.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { host } = vi.hoisted(() => ({ host: { canvases: null } }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  host.canvases = canvases;
  return { ThreeCanvas: (props) => <div data-testid="glb-canvas"><TestCanvas {...props} /></div> };
});
vi.mock('../../lib/three/assetLoader.js', async () => {
  const { Group } = await import('three');
  const model = { scene: new Group(), animations: [] };
  return { useLoadedAsset: () => model, preloadAsset: () => {}, clearAsset: vi.fn() };
});
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal(),
  PMREMGenerator: vi.fn(function PMREMGenerator() {
    return { fromEquirectangular: (texture) => ({ texture, dispose() {} }), dispose() {} };
  }),
}));
vi.mock('../../lib/three/controls.jsx', () => ({ OrbitControls: () => null }));

import GlbViewer from './GlbViewer';

const scene = () => host.canvases.at(-1).state().scene;
const spots = () => {
  const found = [];
  scene().traverse((object) => { if (object.isSpotLight) found.push(object); });
  return found;
};

beforeEach(() => {
  globalThis.localStorage.clear();
});

describe('GlbViewer studio lighting', () => {
  it('opens the lighting panel and replaces the default lights with the preset rig', async () => {
    render(<GlbViewer src="/data/models3d/robot.glb" />);
    expect(screen.queryByTestId('studio-lighting-panel')).toBeNull();
    expect(scene().children.filter((child) => child.isDirectionalLight)).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const panel = await screen.findByTestId('studio-lighting-panel');
    expect(within(panel).getByRole('button', { name: 'Studio default' })).toHaveAttribute('aria-pressed', 'true');
    expect(scene().children.filter((child) => child.isDirectionalLight)).toHaveLength(0);
    // The rig is its own lazy chunk, so it can land after the panel.
    await waitFor(() => expect(spots()).toHaveLength(3));

    fireEvent.click(within(panel).getByRole('button', { name: 'Split' }));
    await waitFor(() => expect(spots()).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    expect(screen.queryByTestId('studio-lighting-panel')).toBeNull();
    expect(scene().children.filter((child) => child.isDirectionalLight)).toHaveLength(2);
  });

  it('shows learn notes and saves a setup for this model', async () => {
    render(<GlbViewer src="/data/models3d/robot.glb" />);
    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const panel = await screen.findByTestId('studio-lighting-panel');
    fireEvent.click(within(panel).getByRole('button', { name: 'Rembrandt' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Learn' }));
    expect(within(panel).getByTestId('studio-learn-note')).toHaveTextContent('triangle of light');

    fireEvent.change(within(panel).getByLabelText('Save setup'), { target: { value: 'Moody hero' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Save' }));
    expect(within(panel).getByRole('button', { name: 'Moody hero' })).toBeInTheDocument();
  });
});
