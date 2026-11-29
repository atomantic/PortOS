// Scene-parity scripts for the catalog and music-video views: a greybox place in its editor viewer (selection, anchor drag, labels), a world map and two previz frames.
import { act, render } from '@testing-library/react';
import { createRef } from 'react';
import GreyboxSceneViewer from '../../components/catalog/GreyboxSceneViewer.jsx';
import WorldViewer from '../../components/catalog/WorldViewer.jsx';
import PrevizCanvas from '../../components/musicVideo/PrevizCanvas.jsx';
import { canvasProps } from './harness.js';

// Invented layout data.
const SCENE = {
  version: 1,
  source: 'spec',
  zones: [{ id: 'z1', color: '#aa5533' }],
  parts: [
    { id: 'floor', type: 'box', size: [20, 0.1, 14], position: [0, -0.05, 0], rotationDegrees: [0, 0, 0] },
    { id: 'pillar', type: 'cylinder', radius: 0.5, height: 3, position: [5, 1.5, -2], rotationDegrees: [0, 0, 0], zone: 'z1' },
    { id: 'wall', type: 'plane', size: [4, 3], position: [-5, 1.5, -3], rotationDegrees: [0, 30, 0] },
    { id: 'counter', type: 'extrude', outline: [[0, 0], [2, 0], [2, 1], [0, 1]], height: 1, position: [1, 0, 3], rotationDegrees: [0, 0, 0] },
  ],
  landmarks: [
    { id: 'door', label: 'Example door', position: [-3, 0, 4], note: '' },
    { id: 'window', label: 'Example window', position: [4, 2, -4], note: '' },
  ],
  anchors: [
    { id: 'figure', label: 'Example figure', kind: 'figure', position: [0, 0, 0], facingDegrees: 45, heightMeters: 1.7 },
    { id: 'prop', label: 'Example prop', kind: 'prop', position: [3, 0, 1], facingDegrees: 0, heightMeters: 1 },
  ],
  shots: [{ id: 'wide', label: 'Wide', position: [0, 6, 16], target: [0, 1, 0], focalLengthMm: 28, aspect: '16:9', figures: [{ anchorId: 'figure' }] }],
};

function ensurePointerCapture() {
  const proto = HTMLCanvasElement.prototype;
  const held = new WeakMap();
  proto.setPointerCapture ??= function setPointerCapture(id) { held.set(this, id); };
  proto.hasPointerCapture ??= function hasPointerCapture(id) { return held.get(this) === id; };
  proto.releasePointerCapture ??= function releasePointerCapture() { held.delete(this); };
}

// A label's overlay root is released in a microtask after its scene unmounts, so
// unmounting inside an async act lets that release finish within the act scope.
const unmount = (view) => act(async () => { view.unmount(); });

// Each overlay label's text and screen placement.
const labelsIn = (root) => [...root.querySelectorAll('div[style*="translate3d"], div[style*="display: none"]')]
  .map((element) => ({ text: element.textContent, transform: element.style.transform, display: element.style.display }))
  .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

export async function runGreyboxScenario({ canvases }) {
  ensurePointerCapture();
  const log = [];
  const api = createRef();
  const props = {
    Model: () => null, clearModel: () => {}, scene: SCENE, shotView: SCENE.shots[0], activeShot: SCENE.shots[0], aspect: '16:9', focalLengthMm: 28,
    onSelect: (id) => log.push(['select', id]), onMoveAnchor: (id, position) => log.push(['move', id, position]), onReady: () => log.push(['ready']),
  };
  let view;
  await act(async () => { view = render(<GreyboxSceneViewer ref={api} {...props} selected="parts:pillar" />); });
  const canvas = canvases.at(-1);
  canvas.frame(0.5);
  const selectedPart = { ...canvas.record(), labels: labelsIn(view.container) };
  const at = (position) => canvas.project(position);
  canvas.pointer('pointerdown', at([5, 1.5, -1.5]));
  canvas.pointer('pointerup', at([5, 1.5, -1.5]));
  canvas.pointer('pointerdown', at([-3, 0.1, 4]));
  canvas.pointer('pointerup', at([-3, 0.1, 4]));
  const body = at([0, 0.85, 0]);
  canvas.pointer('pointerdown', body);
  canvas.pointer('pointermove', { x: body.x + 40, y: body.y + 10 });
  canvas.pointer('pointerup', { x: body.x + 40, y: body.y + 10 });
  canvas.pointer('pointermove', { x: body.x + 80, y: body.y });
  await act(async () => { view.rerender(<GreyboxSceneViewer ref={api} {...props} selected="anchors:figure" />); });
  canvas.frame(1);
  const selectedAnchor = { ...canvas.record(), labels: labelsIn(view.container) };
  const viewState = api.current.getView();
  await unmount(view);
  return { canvas: canvasProps(canvas), selectedPart, selectedAnchor, events: log, view: viewState };
}

const WORLD = {
  version: 1,
  seed: 3,
  setting: 'outdoor',
  sets: [
    { id: 'set-a', ingredientId: 'place-a', position: [100, 0], rotationDegrees: 30 },
    { id: 'set-b', ingredientId: 'place-missing', position: [-60, 40], rotationDegrees: 0 },
  ],
  paths: [
    { id: 'main', kind: 'road', sides: 'buildings', width: 9, points: [[0, 0], [200, 0]] },
    { id: 'edge', kind: 'track', sides: 'fence', width: 4, points: [[200, 0], [200, -120]] },
  ],
};
const PLACES = { 'place-a': { ingredient: { name: 'Example place', payload: { greybox: SCENE } }, media: [] } };

export async function runWorldScenario({ canvases }) {
  let view;
  await act(async () => { view = render(<WorldViewer world={WORLD} places={PLACES} clockMinutes={21 * 60} />); });
  const canvas = canvases.at(-1);
  canvas.frame(0.5);
  const night = { ...canvas.record(), labels: labelsIn(view.container) };
  await act(async () => { view.rerender(<WorldViewer world={{ ...WORLD, setting: 'indoor' }} places={PLACES} clockMinutes={12 * 60} />); });
  canvas.frame(1);
  const indoorNoon = canvas.record();
  await unmount(view);
  return { canvas: canvasProps(canvas), night, indoorNoon };
}

const actor = (subjectId, pose, position, extra = {}) => ({
  subjectId, name: `Example ${subjectId}`, color: '#3366cc', pose, position, facingDegrees: 20, visible: true, ...extra,
});
const FRAME = {
  greybox: { ...SCENE, parts: SCENE.parts.map((part) => (part.id === 'pillar' ? { ...part, light: 'lamp' } : part.id === 'wall' ? { ...part, light: 'headlight' } : part)) },
  camera: { position: [0, 4, 12], target: [0, 1, 0], focalLengthMm: 35, aspect: '16:9' },
  clockMinutes: 22 * 60,
  actors: [
    actor('stand', 'stand', [0, 0, 0]),
    actor('run', 'run', [2, 0, 1]),
    actor('sit', 'sit', [-2, 0, 1]),
    actor('ride', 'ride', [4, 0, -1], { vehicleColor: '#cc3333' }),
    actor('hidden', 'walk', [1, 0, -2], { visible: false }),
  ],
  props: [
    { subjectId: 'car', name: 'Example car', color: '#888888', shape: 'car', position: [-6, 0, -1], facingDegrees: 90 },
    { subjectId: 'bike', name: 'Example bike', color: '#448844', shape: 'bike', position: [6, 0, 2], facingDegrees: 0 },
    { subjectId: 'box', name: 'Example box', color: '#aa8844', shape: 'box', position: [1, 0, 5], facingDegrees: 0 },
  ],
};

export async function runPrevizScenario({ canvases }) {
  const labelPortal = { current: document.createElement('div') };
  let view;
  await act(async () => { view = render(<PrevizCanvas frame={FRAME} labelPortal={labelPortal} />); });
  let canvas = canvases.at(-1);
  canvas.frame(0.5);
  const setAtNight = { canvas: canvasProps(canvas), ...canvas.record(), labels: labelsIn(labelPortal.current) };
  await act(async () => { view.rerender(<PrevizCanvas frame={{ ...FRAME, clockMinutes: null }} labelPortal={labelPortal} />); });
  canvas.frame(1);
  const setByDay = canvas.record();
  const worldFrame = { ...FRAME, world: WORLD, worldPlaces: PLACES, clockMinutes: 9 * 60, camera: { ...FRAME.camera, position: [50, 30, 80] } };
  await act(async () => { view.rerender(<PrevizCanvas frame={worldFrame} labelPortal={labelPortal} />); });
  canvas = canvases.at(-1);
  canvas.frame(1.5);
  const world = { canvas: canvasProps(canvas), ...canvas.record() };
  await unmount(view);
  return { setAtNight, setByDay, world };
}
