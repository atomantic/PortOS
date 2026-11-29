import { createRef } from 'react';
import { Group, Quaternion } from 'three';
import { expect, it } from 'vitest';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { withProps } from './assignProps.js';
import { SceneParent } from './sceneContext.jsx';
import { useSceneObject } from './sceneObject.js';
import { Billboard } from './primitives.jsx';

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
