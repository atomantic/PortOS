import { createRef } from 'react';
import { Box3, BoxGeometry, DirectionalLight, Group, Mesh, MeshBasicMaterial, Quaternion, Vector3 } from 'three';
import { expect, it, vi } from 'vitest';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { withProps } from './assignProps.js';
import { SceneParent } from './sceneContext.jsx';
import { useObjectProps, useSceneObject, useSceneResource } from './sceneObject.js';
import { Billboard, Edges, Grid, Light, SceneBackground, SceneGroup } from './primitives.jsx';

function Rotated({ children }) {
  const group = useSceneObject(() => withProps(new Group(), { rotation: [0, 1, 0] }), []);
  return <SceneParent object={group}>{children}</SceneParent>;
}
function Label() {
  useSceneObject(() => withProps(new Group(), { name: 'label' }), []);
  return null;
}

it('keeps labels facing the camera through a rotated parent', async () => {
  const ref = createRef();
  const fixture = await sceneFixture(<Rotated><Billboard ref={ref} position={[1, 2, 3]}><Label /></Billboard></Rotated>);
  const scene = fixture.state().scene;
  expect(ref.current.position.toArray()).toEqual([1, 2, 3]);
  fixture.camera.rotation.set(.4, .2, .3);
  fixture.frame(1);
  expect(scene.getObjectByName('label').getWorldQuaternion(new Quaternion()).angleTo(fixture.camera.quaternion)).toBeCloseTo(0);
  await fixture.unmount();
  expect(scene.children).toHaveLength(0);
});

// A mesh whose geometry is replaced in place when its width changes.
function Part({ width }) {
  const geometry = useSceneResource(() => new BoxGeometry(width, 1, 1), [width]);
  const mesh = useSceneObject(() => withProps(new Mesh(geometry), { name: 'part' }), []);
  useObjectProps(mesh, { geometry });
  return <SceneParent object={mesh}><Edges geometry={geometry} color="white" threshold={20} userData={{ helper: true }} /></SceneParent>;
}
const outlineWidth = (line) => new Box3().setFromBufferAttribute(line.geometry.attributes.position).getSize(new Vector3()).x;

it('outlines a mesh, follows a geometry replaced in place and releases each outline', async () => {
  const fixture = await sceneFixture(<Part width={1} />);
  const line = fixture.state().scene.getObjectByName('part').children[0];
  expect(line.geometry.type).toBe('EdgesGeometry');
  expect(line.geometry.attributes.position.count).toBe(24);
  expect(line.userData.helper).toBe(true);
  expect(line.material.color.getHexString()).toBe('ffffff');
  const first = vi.spyOn(line.geometry, 'dispose');
  await fixture.render(<Part width={2} />);
  expect(first).toHaveBeenCalledOnce();
  expect(outlineWidth(line)).toBeCloseTo(2);
  const last = vi.spyOn(line.geometry, 'dispose');
  await fixture.unmount();
  expect(last).toHaveBeenCalledOnce();
});

it('outlines the enclosing mesh by default and draws a fading grid', async () => {
  function Box() {
    const mesh = useSceneObject(() => withProps(new Mesh(new BoxGeometry(3, 1, 1)), { name: 'box' }), []);
    return <SceneParent object={mesh}><Edges /></SceneParent>;
  }
  const fixture = await sceneFixture(<><Box /><Grid args={[200, 200]} cellSize={1} sectionSize={5} cellColor="red" sectionColor="blue" infiniteGrid fadeDistance={80} /></>);
  const scene = fixture.state().scene;
  expect(outlineWidth(scene.getObjectByName('box').children[0])).toBeCloseTo(3);
  const grid = scene.children.find((child) => child.material?.type === 'ShaderMaterial');
  expect(grid.frustumCulled).toBe(false);
  expect(grid.geometry.parameters).toMatchObject({ width: 2, height: 2 });
  const { uniforms } = grid.material;
  expect([uniforms.cellSize.value, uniforms.sectionSize.value, uniforms.fadeDistance.value, uniforms.infiniteGrid.value]).toEqual([1, 5, 80, true]);
  expect([uniforms.cellColor.value.getHexString(), uniforms.sectionColor.value.getHexString()]).toEqual(['ff0000', '0000ff']);
  await fixture.unmount();
});

function Box() {
  useSceneObject(() => new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()), []);
  return null;
}

it('places a group, delivers pointer events on its subtree, and sets lights and the background while mounted', async () => {
  const ref = createRef();
  const onClick = vi.fn();
  const view = (intensity, color) => (
    <>
      <SceneBackground color={color} />
      <Light type={DirectionalLight} position={[1, 2, 3]} intensity={intensity} />
      <SceneGroup ref={ref} name="part" position={[0, 0, 1]} onClick={onClick}><Box /></SceneGroup>
    </>
  );
  const fixture = await sceneFixture(view(1.5, '#336699'));
  const { scene } = fixture.state();
  expect(ref.current).toBe(scene.getObjectByName('part'));
  expect(ref.current.position.toArray()).toEqual([0, 0, 1]);
  expect(ref.current.children[0].isMesh).toBe(true);
  const light = scene.children.find((child) => child.isDirectionalLight);
  expect([light.position.toArray(), light.intensity]).toEqual([[1, 2, 3], 1.5]);
  expect(scene.background.getHexString()).toBe('336699');

  // A click on the box reaches the group's handler.
  fixture.frame(0);
  fixture.pointer('pointerdown', { x: 200, y: 100 });
  fixture.pointer('click', { x: 200, y: 100 });
  expect(onClick).toHaveBeenCalledOnce();
  expect(onClick.mock.calls[0][0].eventObject).toBe(ref.current);

  await fixture.render(view(0.5, '#ffffff'));
  expect(scene.children.find((child) => child.isDirectionalLight)).toBe(light);
  expect(light.intensity).toBe(0.5);
  expect(scene.background.getHexString()).toBe('ffffff');

  await fixture.render(null);
  expect(scene.background).toBeNull();
  expect(scene.children).toHaveLength(0);
  await fixture.unmount();
});
