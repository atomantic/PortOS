// Scene-parity scripts for the GLB viewer (lights, image-based environment, a fitted model and its isolate, highlight and pose views) and the Three.js model preview (parts, materials, lights, selection, explode and audit modes).
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import GlbViewer from '../../components/media/GlbViewer';
import ThreejsModelPreview from '../../components/threejsModels/ThreejsModelPreview';
import { canvasProps } from './harness.js';

const settle = (canvas, from, frames = 20) => {
  for (let index = 1; index <= frames; index++) canvas.frame(from + index * 0.1);
};

export async function runGlbScenario({ canvases }) {
  let view;
  await act(async () => { view = render(<GlbViewer src="/models/example.glb" />); });
  const canvas = canvases.at(-1);
  settle(canvas, 0);
  const fitted = canvas.record();
  fireEvent.click(screen.getByLabelText('Preview display settings'));
  fireEvent.change(screen.getByLabelText('Ambient light'), { target: { value: '1.4' } });
  fireEvent.change(screen.getByLabelText('Key light'), { target: { value: '2.2' } });
  fireEvent.change(screen.getByLabelText('Fill light'), { target: { value: '0.8' } });
  fireEvent.change(screen.getByLabelText('Environment light'), { target: { value: '0' } });
  fireEvent.click(screen.getByLabelText('Show HDRI background'));
  canvas.frame(2.1);
  const adjusted = canvas.record();
  const pose = { nod: 0.5 };
  const highlight = ['Body'];
  await act(async () => { view.rerender(<GlbViewer src="/models/example.glb" isolateNode="Head" pose={pose} highlightNodes={highlight} />); });
  settle(canvas, 2.1);
  const inspected = canvas.record();
  view.unmount();
  return { canvas: canvasProps(canvas), fitted, adjusted, inspected };
}

const material = (overrides) => ({
  type: 'standard', color: '#8b5a2b', metalness: 0, roughness: 0.6, emissive: '#000000', emissiveIntensity: 0, opacity: 1,
  transparent: false, wireframe: false, clearcoat: 0, clearcoatRoughness: 0, ior: 1.5, transmission: 0, thickness: 0, sheen: 0,
  iridescence: 0, anisotropy: 0, ...overrides,
});
const part = (id, geometry, materialId, overrides = {}) => ({
  id, name: id, geometry, material: materialId, position: [0, 0, 0], rotationDegrees: [0, 0, 0], scale: [1, 1, 1],
  castShadow: true, receiveShadow: true, children: [], ...overrides,
});
// An invented lamp exercising every geometry, material and light type the preview draws.
const SPEC = {
  name: 'Example lamp',
  schemaVersion: 1,
  background: '#112233',
  camera: { position: [0, 1.5, 5], fov: 45, target: [0, 0.6, 0] },
  lights: [
    { type: 'ambient', color: '#ffffff', intensity: 0.3 },
    { type: 'hemisphere', color: '#ddeeff', groundColor: '#332211', intensity: 0.4, position: [0, 4, 0] },
    { type: 'point', color: '#ffeecc', intensity: 2, position: [1, 2, 1] },
    { type: 'spot', color: '#ffffff', intensity: 3, position: [-2, 3, 2], angleDegrees: 30, penumbra: 0.4 },
    { type: 'directional', color: '#ffffff', intensity: 1.5, position: [3, 5, 2] },
  ],
  materials: {
    body: material(),
    glass: material({ type: 'physical', color: '#ccddee', transmission: 0.8, ior: 1.4, thickness: 0.2, transparent: true, opacity: 0.6, side: 'double' }),
    glow: material({ type: 'basic', color: '#ffcc66' }),
  },
  parts: [
    part('base', { type: 'cylinder', radiusTop: 0.5, radiusBottom: 0.6, height: 0.2, radialSegments: 24 }, 'body', {
      children: [
        part('stem', { type: 'capsule', radius: 0.05, length: 1, capSegments: 4, radialSegments: 8 }, 'body', { position: [0, 0.6, 0] }),
        part('shade', { type: 'cone', radius: 0.5, height: 0.5, radialSegments: 16 }, 'glass', { position: [0, 1.3, 0], rotationDegrees: [180, 0, 0] }),
      ],
    }),
    part('bulb', { type: 'sphere', radius: 0.15, widthSegments: 12, heightSegments: 8 }, 'glow', { position: [0, 1.15, 0] }),
    part('ring', { type: 'torus', radius: 0.55, tube: 0.03, radialSegments: 8, tubularSegments: 24, arcDegrees: 360 }, 'body', { position: [0, 0.12, 0] }),
    part('knob', { type: 'box', width: 0.1, height: 0.1, depth: 0.1 }, 'body', { position: [0.55, 0.1, 0] }),
    part('vase', { type: 'lathe', points: [[0, 0], [0.2, 0.1], [0.15, 0.4], [0.05, 0.5]], segments: 12 }, 'glass', { position: [1.2, 0, 0] }),
  ],
};

export async function runModelPreviewScenario({ canvases }) {
  const tree = (entry) => <MemoryRouter initialEntries={[entry]}><ThreejsModelPreview spec={SPEC} /></MemoryRouter>;
  let view;
  await act(async () => { view = render(tree('/?part=knob')); });
  let canvas = canvases.at(-1);
  settle(canvas, 0);
  const selected = canvas.record();
  fireEvent.change(screen.getByLabelText('Explode'), { target: { value: '1' } });
  settle(canvas, 2);
  const exploded = canvas.record();
  view.unmount();
  const modes = {};
  for (const mode of ['wireframe', 'boundaries']) {
    await act(async () => { view = render(tree(`/?auditMode=${mode}&auditCamera=near`)); });
    canvas = canvases.at(-1);
    canvas.frame(0.1);
    modes[mode] = { canvas: canvasProps(canvas), ...canvas.record() };
    view.unmount();
  }
  return { canvas: canvasProps(canvases.at(-1) ?? canvas), selected, exploded, modes };
}
