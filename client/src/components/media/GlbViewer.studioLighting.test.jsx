// The studio lighting lab inside the GLB viewer, on the CPU-only scene host the
// GlbViewer tests use: opening it swaps the default lights for the setup's spot
// lights, presets rebuild the rig, and closing it restores the plain preview.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { gltf, host } = vi.hoisted(() => ({
  gltf: { pending: null },
  host: { canvases: null },
}));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  host.canvases = canvases;
  return { ThreeCanvas: (props) => <div data-testid="glb-canvas"><TestCanvas {...props} /></div> };
});
vi.mock('../../lib/three/assetLoader.js', async () => {
  const { Group } = await import('three');
  const model = { scene: new Group(), animations: [] };
  return {
    useLoadedAsset: (Loader) => {
      if (Loader?.name !== 'HDRLoader' && gltf.pending) throw gltf.pending;
      return model;
    },
    preloadAsset: () => {},
    clearAsset: vi.fn(),
  };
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
  gltf.pending = null;
  globalThis.localStorage.clear();
});

describe('GlbViewer studio lighting', () => {
  it('opens with Lights expanded and other accordions collapsed, and swaps the default lights for the preset rig', async () => {
    render(<GlbViewer src="/data/models3d/robot.glb" />);
    expect(screen.queryByTestId('studio-lighting-panel')).toBeNull();
    expect(scene().children.filter((child) => child.isDirectionalLight)).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const panel = await screen.findByTestId('studio-lighting-panel');

    const presetsToggle = within(panel).getByRole('button', { name: /^Presets/i });
    const lightsToggle = within(panel).getByRole('button', { name: /^Lights/i });
    const sceneToggle = within(panel).getByRole('button', { name: /^Scene/i });
    const savedToggle = within(panel).getByRole('button', { name: /^Saved setups/i });
    expect(lightsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(presetsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(sceneToggle).toHaveAttribute('aria-expanded', 'false');
    expect(savedToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(panel).getByTestId('studio-light-editor')).toBeInTheDocument();

    // Expand Presets accordion and switch preset.
    fireEvent.click(presetsToggle);
    expect(presetsToggle).toHaveAttribute('aria-expanded', 'true');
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

  it('shows learn notes, saves a setup, and requires inline confirmation before deleting lights or saved setups', async () => {
    render(<GlbViewer src="/data/models3d/robot.glb" />);
    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const panel = await screen.findByTestId('studio-lighting-panel');

    // Expand Presets and choose Rembrandt, then open Learn notes.
    fireEvent.click(within(panel).getByRole('button', { name: /^Presets/i }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Rembrandt' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Learn' }));
    expect(within(panel).getByTestId('studio-learn-note')).toHaveTextContent('triangle of light');

    // Verify US English Color labels in the light editor and Scene accordion.
    const lightEditor = within(panel).getByTestId('studio-light-editor');
    expect(within(lightEditor).getByText('Color')).toBeInTheDocument();
    expect(within(lightEditor).queryByText(/Colour/i)).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: /^Scene/i }));
    expect(within(panel).getByLabelText('Backdrop color')).toBeInTheDocument();

    // Guard light removal with InlineConfirmRow: cancel keeps light, confirm removes it.
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove Key' }));
    expect(within(panel).getByText('Remove Key?')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }));
    expect(within(panel).queryByText('Remove Key?')).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Remove Key' })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Remove Key' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove' }));
    expect(within(panel).queryByRole('button', { name: 'Remove Key' })).not.toBeInTheDocument();

    // Expand Saved setups, save a setup, verify help copy, and guard deletion with InlineConfirmRow.
    fireEvent.click(within(panel).getByRole('button', { name: /^Saved setups/i }));
    expect(within(panel).getByText(/viewer's right/)).toBeInTheDocument();
    expect(within(panel).queryByText(/viewer\\'s right/)).not.toBeInTheDocument();

    fireEvent.change(within(panel).getByLabelText('Save setup'), { target: { value: 'Moody hero' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Save' }));
    expect(within(panel).getByRole('button', { name: 'Moody hero' })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Delete saved setup Moody hero' }));
    expect(within(panel).getByText('Delete saved setup "Moody hero"?')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }));
    expect(within(panel).getByRole('button', { name: 'Moody hero' })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Delete saved setup Moody hero' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete' }));
    expect(within(panel).queryByRole('button', { name: 'Moody hero' })).not.toBeInTheDocument();
  });

  it('disables Export PNG and Compare while the mesh suspends and clears compare mode when switching to preview controls', async () => {
    gltf.pending = new Promise(() => {});
    const { rerender } = render(<GlbViewer src="/data/models3d/pending.glb" />);

    expect(screen.getByTestId('glb-loading-overlay')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const panel = await screen.findByTestId('studio-lighting-panel');
    expect(within(panel).getByRole('button', { name: 'Export PNG' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: 'Compare' })).toBeDisabled();

    // Resolve mesh load and verify controls enable.
    gltf.pending = null;
    rerender(<GlbViewer src="/data/models3d/ready.glb" />);
    await waitFor(() => expect(screen.queryByTestId('glb-loading-overlay')).not.toBeInTheDocument());
    expect(within(panel).getByRole('button', { name: 'Export PNG' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: 'Compare' })).toBeEnabled();

    // Start Compare, then switch to Preview display settings — Studio closes and compare resets.
    fireEvent.click(within(panel).getByRole('button', { name: 'Compare' }));
    expect(within(panel).getByTestId('studio-compare-note')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Preview display settings'));
    expect(screen.queryByTestId('studio-lighting-panel')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Mesh preview background')).toBeInTheDocument();

    // Re-opening Studio lighting should have compare disabled.
    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    const reopened = await screen.findByTestId('studio-lighting-panel');
    expect(within(reopened).queryByTestId('studio-compare-note')).not.toBeInTheDocument();
  });
});
