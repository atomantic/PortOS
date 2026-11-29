import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Color, Group, Mesh, MeshStandardMaterial, PointLight } from 'three';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { SceneParent } from './sceneContext.jsx';
import { useObjectProps, useSceneAttachment, useSceneObject, useSceneProperty, useSceneResource } from './sceneObject.js';

const disposals = (...resources) => resources.map((resource) => vi.spyOn(resource, 'dispose'));

describe('useSceneObject', () => {
  it('attaches what it built, rebuilds when its deps change and disposes what each build made', async () => {
    const built = [];
    function Part({ size }) {
      useSceneObject(() => {
        const mesh = new Mesh(new BoxGeometry(size, size, size), new MeshStandardMaterial());
        mesh.add(new PointLight());
        built.push(mesh);
        return mesh;
      }, [size]);
      return null;
    }
    const fixture = await sceneFixture(<Part size={1} />);
    const [first] = built;
    const firstDisposals = disposals(first.geometry, first.material, first.children[0]);
    expect(fixture.state().scene.children).toEqual([first]);
    await fixture.render(<Part size={1} />);
    expect(built).toHaveLength(1);
    await fixture.render(<Part size={2} />);
    const second = built[1];
    expect(fixture.state().scene.children).toEqual([second]);
    for (const dispose of firstDisposals) expect(dispose).toHaveBeenCalledOnce();
    const secondDisposals = disposals(second.geometry, second.material);
    await fixture.unmount();
    expect(second.parent).toBe(null);
    for (const dispose of secondDisposals) expect(dispose).toHaveBeenCalledOnce();
  });

  it('attaches children to the nearest parent in render order, following a rebuilt parent', async () => {
    function Holder({ name, children }) {
      const group = useSceneObject(() => Object.assign(new Group(), { name }), [name]);
      return <SceneParent object={group}>{children}</SceneParent>;
    }
    function Leaf({ name }) {
      useSceneObject(() => Object.assign(new Mesh(new BoxGeometry(), new MeshStandardMaterial()), { name }), [name]);
      return null;
    }
    const tree = (holder) => <><Leaf name="first" /><Holder name={holder}><Leaf name="inner" /><Leaf name="inner-2" /></Holder><Leaf name="last" /></>;
    const fixture = await sceneFixture(tree('holder'));
    const names = () => fixture.state().scene.children.map((child) => `${child.name}[${child.children.map((inner) => inner.name)}]`);
    expect(names()).toEqual(['first[]', 'holder[inner,inner-2]', 'last[]']);
    const inner = fixture.state().scene.getObjectByName('inner');
    const innerDisposals = disposals(inner.geometry, inner.material);
    await fixture.render(tree('renamed'));
    expect(fixture.state().scene.getObjectByName('renamed').children.map((child) => child.name)).toEqual(['inner', 'inner-2']);
    expect(fixture.state().scene.getObjectByName('inner')).toBe(inner);
    for (const dispose of innerDisposals) expect(dispose).not.toHaveBeenCalled();
    await fixture.unmount();
  });

  it('leaves resources another hook owns, and objects it only attaches, undisposed', async () => {
    let geometry;
    let shared;
    function Owner({ show }) {
      geometry = useSceneResource(() => new BoxGeometry(), []);
      return show ? <Sharer geometry={geometry} /> : null;
    }
    function Sharer({ geometry: sharedGeometry }) {
      useSceneObject(() => new Mesh(sharedGeometry, new MeshStandardMaterial()), [sharedGeometry]);
      return null;
    }
    function Attached() {
      const [object] = useState(() => new Mesh(new BoxGeometry(), new MeshStandardMaterial()));
      shared = object;
      useSceneAttachment(object);
      return null;
    }
    const fixture = await sceneFixture(<><Owner show /><Attached /></>);
    const [geometryDispose] = disposals(geometry);
    const attachedDisposals = disposals(shared.geometry, shared.material);
    await fixture.render(<><Owner show={false} /></>);
    expect(geometryDispose).not.toHaveBeenCalled();
    expect(shared.parent).toBe(null);
    for (const dispose of attachedDisposals) expect(dispose).not.toHaveBeenCalled();
    await fixture.unmount();
    expect(geometryDispose).toHaveBeenCalledOnce();
  });
});

describe('scene properties', () => {
  it('sets a scene property while mounted and restores the value it replaced', async () => {
    function Background({ color }) {
      const [value] = useState(() => new Color(color));
      useSceneProperty('background', value);
      return null;
    }
    const fixture = await sceneFixture(null);
    const scene = fixture.state().scene;
    scene.background = 'previous';
    await fixture.render(<Background color="#123456" />);
    expect(scene.background.getHexString()).toBe('123456');
    await fixture.render(null);
    expect(scene.background).toBe('previous');
    await fixture.unmount();
  });

  it('writes changed props onto objects and materials, leaving values moved since alone', async () => {
    let mesh;
    function Node({ position, color, opacity }) {
      mesh = useSceneObject(() => new Mesh(new BoxGeometry(), new MeshStandardMaterial()), []);
      useObjectProps(mesh, { position, scale: 2, visible: true });
      useObjectProps(mesh.material, { color, opacity, transparent: opacity < 1 });
      return null;
    }
    const fixture = await sceneFixture(<Node position={[1, 2, 3]} color="#ff0000" opacity={1} />);
    expect(mesh.position.toArray()).toEqual([1, 2, 3]);
    expect(mesh.scale.toArray()).toEqual([2, 2, 2]);
    expect(mesh.material.color.getHexString()).toBe('ff0000');
    mesh.position.x = 9;
    await fixture.render(<Node position={[1, 2, 3]} color="#00ff00" opacity={0.5} />);
    expect(mesh.position.x).toBe(9);
    expect(mesh.material).toMatchObject({ opacity: 0.5, transparent: true });
    expect(mesh.material.color.getHexString()).toBe('00ff00');
    await fixture.render(<Node position={[4, 5, 6]} color="#00ff00" opacity={0.5} />);
    expect(mesh.position.toArray()).toEqual([4, 5, 6]);
    await fixture.unmount();
  });
});
