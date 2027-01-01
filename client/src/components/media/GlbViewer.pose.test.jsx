// Exercises pose mode through the viewer with real skinned bones and the CPU-only scene host.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  Bone, BufferGeometry, Float32BufferAttribute, Group, MeshStandardMaterial, Skeleton, SkinnedMesh, Uint16BufferAttribute, Vector3,
} from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHumanoidArmatureSpec } from '../../../../server/lib/rigging/skeletonMapping.js';
import GlbViewer from './GlbViewer.jsx';
import { findGlbHumanoidRig } from './glbHumanoidPose.js';

const { host } = vi.hoisted(() => ({ host: { canvases: null, asset: null } }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  host.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});
vi.mock('../../lib/three/assetLoader.js', () => ({
  useLoadedAsset: (_loader, url) => url.endsWith('.hdr') ? {} : host.asset,
  preloadAsset: () => {},
  clearAsset: () => {},
}));
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal(),
  PMREMGenerator: vi.fn(function PMREMGenerator() {
    return { fromEquirectangular: (texture) => ({ texture, dispose() {} }), dispose() {} };
  }),
}));

function humanoidFixture(skeletonHint) {
  const { bones: spec } = buildHumanoidArmatureSpec({ skeletonHint });
  const scene = new Group();
  const joints = new Map();
  for (const { name, parent, head } of spec) {
    const bone = new Bone();
    // GLTFLoader strips the Mixamo colon from .name and retains the original name.
    bone.name = name.replace(':', '');
    bone.userData.name = name;
    const relativeTo = parent ? joints.get(parent) : null;
    bone.position.fromArray(head);
    if (relativeTo) bone.position.sub(relativeTo.getWorldPosition(new Vector3()));
    (relativeTo ?? scene).add(bone);
    joints.set(name, bone);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geometry.setAttribute('skinIndex', new Uint16BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 4));
  geometry.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
  const mesh = new SkinnedMesh(geometry, new MeshStandardMaterial());
  scene.add(mesh);
  scene.updateWorldMatrix(true, true);
  mesh.bind(new Skeleton([...joints.values()]));
  return { scene, animations: [] };
}

const viewer = () => host.canvases.at(-1);
const handles = () => viewer().state().scene.children.find((node) => node.userData.glbPoseHandles);
const boneFor = (scene, joint) => findGlbHumanoidRig(scene).joints.get(joint).bone;
const position = (bone) => bone.getWorldPosition(new Vector3());
const poseButton = () => screen.getByRole('button', { name: 'Pose mode' });

beforeEach(() => globalThis.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('GlbViewer humanoid pose mode', () => {
  it('selects a Mixamo bone on the model, mirrors its rotation, and restores the rest pose', () => {
    host.asset = humanoidFixture('mixamo');
    const onSceneLoaded = vi.fn();
    render(<GlbViewer src="/avatar.glb" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    const scene = onSceneLoaded.mock.lastCall[0];

    const marker = handles().getObjectByName('leftLowerArm');
    viewer().tap(viewer().project(marker.position.toArray()));
    expect(screen.getByLabelText('Joint')).toHaveValue('leftLowerArm');

    fireEvent.click(screen.getByLabelText('Mirror left and right'));
    fireEvent.change(screen.getByLabelText('Rotate Z'), { target: { value: '45' } });
    const left = boneFor(scene, 'leftLowerArm');
    const right = boneFor(scene, 'rightLowerArm');
    expect(left.quaternion.z).toBeCloseTo(Math.sin(Math.PI / 8));
    expect(right.quaternion.z).toBeCloseTo(-left.quaternion.z);
    expect(boneFor(host.asset.scene, 'leftLowerArm').quaternion.z).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Reset joint' }));
    expect(left.quaternion.z).toBe(0);
    expect(right.quaternion.z).toBe(0);
  });

  it('drags a CC3 wrist and ankle through two-bone IK without stretching either segment', () => {
    host.asset = humanoidFixture('cc3');
    const onSceneLoaded = vi.fn();
    render(<GlbViewer src="/cc3.glb" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    const scene = onSceneLoaded.mock.lastCall[0];

    function dragAndCheck([upper, lower, tip], target) {
      const bones = [upper, lower, tip].map((joint) => boneFor(scene, joint));
      const [start, bend, end] = bones.map(position);
      const marker = handles().getObjectByName(tip);
      expect(marker.position.distanceTo(end)).toBeLessThan(1e-6);
      viewer().pointer('pointerdown', viewer().project(end.toArray()));
      const controls = viewer().state().controls;
      expect(controls.enabled).toBe(false);
      const coordinates = viewer().project(target);
      viewer().pointer('pointermove', coordinates);
      viewer().pointer('pointerup', coordinates);
      expect(controls.enabled).toBe(true);

      const [posedStart, posedBend, posedEnd] = bones.map(position);
      expect(posedBend.distanceTo(posedStart)).toBeCloseTo(bend.distanceTo(start), 6);
      expect(posedEnd.distanceTo(posedBend)).toBeCloseTo(end.distanceTo(bend), 6);
      expect(posedEnd.distanceTo(new Vector3(...target))).toBeLessThan(0.015);
    }

    dragAndCheck(['leftUpperArm', 'leftLowerArm', 'leftHand'], [0.73, 0.71, 0.5]);
    dragAndCheck(['leftUpperLeg', 'leftLowerLeg', 'leftFoot'], [0.69, 0.13, 0.5]);

    fireEvent.click(screen.getByRole('button', { name: 'Reset pose' }));
    expect(position(boneFor(scene, 'leftHand')).distanceTo(new Vector3(0.82, 0.82, 0.5))).toBeLessThan(1e-6);
    expect(position(boneFor(scene, 'leftFoot')).distanceTo(new Vector3(0.57, 0.03, 0.5))).toBeLessThan(1e-6);
  });

  it('persists named poses by model and includes the posed model, without handles, in a lit PNG', async () => {
    host.asset = humanoidFixture('mixamo');
    const onSceneLoaded = vi.fn();
    const view = render(<GlbViewer src="/avatar.glb?v=1" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    fireEvent.change(screen.getByLabelText('Rotate X'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'Portrait' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));

    view.rerender(<GlbViewer src="/other.glb" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    expect(screen.queryByRole('button', { name: 'Load pose Portrait' })).toBeNull();
    view.rerender(<GlbViewer src="/avatar.glb?v=2" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    fireEvent.click(screen.getByRole('button', { name: 'Load pose Portrait' }));
    expect(screen.getByLabelText('Rotate X')).toHaveValue('30');

    fireEvent.click(screen.getByRole('button', { name: 'Studio lighting' }));
    await screen.findByTestId('studio-lighting-panel');
    expect(screen.getByRole('tablist', { name: 'Inspector panel' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Pose controls' })).toBeNull();
    await waitFor(() => expect(viewer().state().scene.children.filter((object) => object.isSpotLight)).toHaveLength(3));
    const renderer = viewer().state().gl;
    const renderSpy = vi.spyOn(renderer, 'render').mockImplementation(() => {
      expect(handles().visible).toBe(false);
      expect(boneFor(onSceneLoaded.mock.lastCall[0], 'hips').quaternion.x).toBeCloseTo(Math.sin(Math.PI / 12));
    });
    const context = { fillRect: vi.fn(), drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,cG9zZQ==');
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      expect(this.download).toMatch(/-lighting-.*\.png$/);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));
    expect(renderSpy).toHaveBeenCalledOnce();
    expect(context.drawImage).toHaveBeenCalledWith(renderer.domElement, 0, 0);
    expect(download).toHaveBeenCalledOnce();
    expect(handles().visible).toBe(true);

    // Switch back to Pose tab while Studio Lighting stays active on the canvas, then confirm Delete.
    fireEvent.click(screen.getByRole('tab', { name: 'Pose' }));
    expect(screen.queryByTestId('studio-lighting-panel')).toBeNull();
    expect(viewer().state().scene.children.filter((object) => object.isSpotLight)).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Delete pose Portrait' }));
    expect(screen.getByText('Delete saved pose "Portrait"?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    view.unmount();

    render(<GlbViewer src="/avatar.glb?v=3" onSceneLoaded={onSceneLoaded} />);
    fireEvent.click(poseButton());
    expect(screen.queryByRole('button', { name: 'Load pose Portrait' })).toBeNull();
  });

  it('requires inline confirmation before deleting or overwriting a saved pose preset and dismisses on Escape', () => {
    host.asset = humanoidFixture('mixamo');
    render(<GlbViewer src="/avatar.glb" />);
    fireEvent.click(poseButton());

    fireEvent.change(screen.getByLabelText('Rotate X'), { target: { value: '25' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'Hero' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    expect(screen.getByRole('button', { name: 'Load pose Hero' })).toBeInTheDocument();

    // Overwrite guard: saving same trimmed name opens InlineConfirmRow.
    fireEvent.change(screen.getByLabelText('Rotate X'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: '  Hero  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    const overwriteGroup = screen.getByRole('group', { name: 'Overwrite saved pose "Hero"?' });
    expect(overwriteGroup).toBeInTheDocument();

    // Escape dismisses without overwriting.
    fireEvent.keyDown(overwriteGroup, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Overwrite saved pose "Hero"?' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load pose Hero' }));
    expect(screen.getByLabelText('Rotate X')).toHaveValue('25');

    // Confirm overwrite updates the saved preset.
    fireEvent.change(screen.getByLabelText('Rotate X'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'Hero' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
    expect(screen.queryByRole('group', { name: 'Overwrite saved pose "Hero"?' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reset pose' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load pose Hero' }));
    expect(screen.getByLabelText('Rotate X')).toHaveValue('60');

    // Delete guard: Cancel and Escape keep the preset; confirming Delete removes it.
    fireEvent.click(screen.getByRole('button', { name: 'Delete pose Hero' }));
    expect(screen.getByRole('group', { name: 'Delete saved pose "Hero"?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Load pose Hero' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete pose Hero' }));
    fireEvent.keyDown(screen.getByRole('group', { name: 'Delete saved pose "Hero"?' }), { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Load pose Hero' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete pose Hero' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('button', { name: 'Load pose Hero' })).toBeNull();
  });

  it('undoes manual edits, Reset joint, Reset pose, and Load with a bounded history stack', () => {
    host.asset = humanoidFixture('mixamo');
    render(<GlbViewer src="/avatar.glb" />);
    fireEvent.click(poseButton());

    const undoButton = () => screen.getByRole('button', { name: 'Undo' });
    const rotateX = () => screen.getByLabelText('Rotate X');
    expect(undoButton()).toBeDisabled();

    // Manual edit -> Undo restores 0°.
    fireEvent.change(rotateX(), { target: { value: '30' } });
    expect(undoButton()).toBeEnabled();
    fireEvent.click(undoButton());
    expect(rotateX()).toHaveValue('0');
    expect(undoButton()).toBeDisabled();

    // Save a preset at 40°, then edit to 15°, Load preset, and Undo Load -> restores 15°.
    fireEvent.change(rotateX(), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'Tilt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    fireEvent.change(rotateX(), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load pose Tilt' }));
    expect(rotateX()).toHaveValue('40');
    fireEvent.click(undoButton());
    expect(rotateX()).toHaveValue('15');

    // Reset joint -> Undo restores 15°.
    fireEvent.click(screen.getByRole('button', { name: 'Reset joint' }));
    expect(rotateX()).toHaveValue('0');
    fireEvent.click(undoButton());
    expect(rotateX()).toHaveValue('15');

    // Reset pose -> Undo restores 15°.
    fireEvent.click(screen.getByRole('button', { name: 'Reset pose' }));
    expect(rotateX()).toHaveValue('0');
    fireEvent.click(undoButton());
    expect(rotateX()).toHaveValue('15');

    // Bounded depth: 30 edits cap undo history at 25 steps.
    for (let deg = 1; deg <= 30; deg += 1) {
      fireEvent.change(rotateX(), { target: { value: String(deg) } });
    }
    let steps = 0;
    while (!undoButton().disabled && steps < 40) {
      fireEvent.click(undoButton());
      steps += 1;
    }
    expect(steps).toBe(25);
    expect(rotateX()).toHaveValue('5');
  });

  it('styles storage and export errors with text-port-error and role="alert"', () => {
    host.asset = humanoidFixture('mixamo');
    render(<GlbViewer src="/avatar.glb" />);
    fireEvent.click(poseButton());

    vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'Blocked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    const storageAlert = screen.getByText('This browser could not save your pose presets.');
    expect(storageAlert).toHaveAttribute('role', 'alert');
    expect(storageAlert).toHaveClass('text-port-error');

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));
    const exportAlert = screen.getByText('The image could not be exported. Try again once the model has loaded.');
    expect(exportAlert).toHaveAttribute('role', 'alert');
    expect(exportAlert).toHaveClass('text-port-error');
  });

  it('side-docks Pose Mode at @2xl in fill layout without capping the canvas at h-[58%]', () => {
    host.asset = humanoidFixture('mixamo');
    const { container } = render(<GlbViewer src="/avatar.glb" fill />);
    fireEvent.click(poseButton());

    const layoutGrid = container.firstChild.firstChild;
    expect(layoutGrid.className).toContain('@2xl:grid');
    expect(layoutGrid.className).toContain('@2xl:grid-cols-[minmax(0,1fr)_clamp(18rem,40%,26rem)]');
    expect(screen.getByTestId('glb-preview-surface').className).not.toContain('h-[58%]');
  });

  it('preserves active pose state and saved presets across draft blob URL swaps when modelKey is provided', () => {
    host.asset = humanoidFixture('mixamo');
    const view = render(<GlbViewer src="blob:http://localhost/draft-1" modelKey="/api/humanoid-avatars/a1/model.glb?v=1" />);
    fireEvent.click(poseButton());

    fireEvent.change(screen.getByLabelText('Rotate X'), { target: { value: '35' } });
    fireEvent.change(screen.getByLabelText('Pose name'), { target: { value: 'DraftPose' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pose' }));
    expect(screen.getByRole('button', { name: 'Load pose DraftPose' })).toBeInTheDocument();

    // Swap src to a new draft blob URL, then to the rebuilt saved URL with the same stable modelKey.
    view.rerender(<GlbViewer src="blob:http://localhost/draft-2" modelKey="/api/humanoid-avatars/a1/model.glb?v=1" />);
    expect(screen.getByLabelText('Rotate X')).toHaveValue('35');
    expect(screen.getByRole('button', { name: 'Load pose DraftPose' })).toBeInTheDocument();

    view.rerender(<GlbViewer src="/api/humanoid-avatars/a1/model.glb?v=2" modelKey="/api/humanoid-avatars/a1/model.glb?v=2" />);
    expect(screen.getByLabelText('Rotate X')).toHaveValue('35');
    expect(screen.getByRole('button', { name: 'Load pose DraftPose' })).toBeInTheDocument();
  });
});
