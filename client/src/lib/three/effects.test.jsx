import { expect, it } from 'vitest';
import { IcosahedronGeometry, Mesh } from 'three';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { Float, Sparkles, Stars, useDistortMaterial } from './effects.jsx';
import { useSceneObject } from './sceneObject.js';

let distorted;
function DistortedMesh({ distort }) {
  const material = useDistortMaterial({ speed: 2, distort, color: '#ff0000', transparent: true });
  distorted = useSceneObject(() => new Mesh(new IcosahedronGeometry(1, 1), material), [material]);
  return null;
}

it('advances floating avatars, displacement and both point fields with the scene clock', async () => {
  const fixture = await sceneFixture(<>
    <Float speed={1} floatIntensity={1} rotationIntensity={1}><DistortedMesh distort={.3} /></Float>
    <Sparkles count={12} scale={3} size={2} speed={2} color="red" />
    <Stars count={20} speed={1} radius={100} depth={50} factor={4} saturation={0} fade />
  </>);
  const [group, sparkles, stars] = fixture.state().scene.children;
  expect(group.children[0]).toBe(distorted);
  const shader = { uniforms: {}, vertexShader: '#include <begin_vertex>' };
  distorted.material.onBeforeCompile(shader);
  fixture.frame(1);
  const start = group.position.y;
  fixture.frame(2);
  expect(group.position.y).not.toBe(start);
  expect(shader.vertexShader).toContain('displacement(position');
  expect(shader.uniforms.distortion.value).toBe(.3);
  expect(shader.uniforms.phase.value).toBeCloseTo(.4);
  expect(distorted.material).toMatchObject({ type: 'MeshPhysicalMaterial', transparent: true });
  expect(distorted.material.color.getHexString()).toBe('ff0000');
  expect(sparkles.geometry.attributes.position.count).toBe(12);
  expect(sparkles.material.uniforms.time.value).toBe(4);
  for (const attr of ['position', 'size', 'color']) expect(stars.geometry.attributes[attr].count).toBe(20);
  expect(stars.material.uniforms.time.value).toBe(2);
  await fixture.unmount();
});

it('keeps a sparkle field and its uniforms in place across prop changes', async () => {
  const fixture = await sceneFixture(<Sparkles count={12} scale={3} size={2} speed={1} color="red" />);
  const [sparkles] = fixture.state().scene.children;
  const tint = sparkles.material.uniforms.tint;
  await fixture.render(<Sparkles count={30} scale={3} size={4} speed={1} color="blue" />);
  expect(fixture.state().scene.children).toEqual([sparkles]);
  expect(sparkles.geometry.attributes.position.count).toBe(30);
  expect(sparkles.material.uniforms.tint).toBe(tint);
  expect(tint.value.getHexString()).toBe('0000ff');
  expect(sparkles.material.uniforms.size.value).toBe(4);
  await fixture.unmount();
});
