// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Color, Euler, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { assignProps, withProps } from './assignProps.js';

describe('assignProps', () => {
  it('writes arrays into vectors and eulers, numbers into scales and color values into colors', () => {
    const mesh = new Mesh();
    const material = new MeshStandardMaterial();
    expect(assignProps(mesh, { position: [1, 2, 3], rotation: [0.1, 0.2, 0.3], scale: 2, name: 'part', visible: false })).toBe(true);
    expect(mesh.position.toArray()).toEqual([1, 2, 3]);
    expect(mesh.rotation).toBeInstanceOf(Euler);
    expect(mesh.rotation.y).toBeCloseTo(0.2);
    expect(mesh.scale.toArray()).toEqual([2, 2, 2]);
    expect(mesh).toMatchObject({ name: 'part', visible: false });
    assignProps(material, { color: '#ff0000', emissive: 0x00ff00, opacity: 0.5 });
    expect(material.color.getHexString()).toBe('ff0000');
    expect(material.emissive.getHexString()).toBe('00ff00');
    const target = new Vector3(4, 5, 6);
    assignProps(mesh, { position: target });
    expect(mesh.position).not.toBe(target);
    expect(mesh.position.toArray()).toEqual([4, 5, 6]);
    assignProps(material, { color: new Color('#0000ff') });
    expect(material.color.getHexString()).toBe('0000ff');
  });

  it('skips undefined values and values unchanged since the previous write', () => {
    const mesh = withProps(new Mesh(), { position: [1, 2, 3] });
    mesh.position.x = 9;
    expect(assignProps(mesh, { position: [1, 2, 3], visible: undefined }, { position: [1, 2, 3] })).toBe(false);
    expect(mesh.position.x).toBe(9);
    expect(mesh.visible).toBe(true);
    expect(assignProps(mesh, { position: [1, 2, 4] }, { position: [1, 2, 3] })).toBe(true);
    expect(mesh.position.toArray()).toEqual([1, 2, 4]);
  });
});
