import { PerspectiveCamera, Raycaster, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { floorDrag } from './floorDrag.js';

function eyeLevel(height = 1.6) {
  const camera = new PerspectiveCamera(40, 16 / 9, 0.1, 1000);
  camera.position.set(0, height, 5);
  camera.lookAt(0, 1, 0);
  camera.updateMatrixWorld();
  const see = (point) => new Vector3(...point).project(camera);
  const ray = (x, y) => {
    const caster = new Raycaster();
    caster.setFromCamera({ x, y }, camera);
    return caster.ray;
  };
  return { camera, see, ray };
}

describe('floorDrag', () => {
  it('moves the feet as far as the pointer moved, also when a head is grabbed from eye level', () => {
    const { camera, see, ray } = eyeLevel();
    const [head, feet, there] = [see([0, 1.65, 0]), see([0, 0, 0]), see([1.5, 0, -2])];
    const place = floorDrag(camera, [0, 0, 0], ray(head.x, head.y));
    expect(place(ray(head.x, head.y))).toEqual([0, 0, 0]);
    expect(place(ray(head.x + there.x - feet.x, head.y + there.y - feet.y))).toEqual([1.5, 0, -2]);
  });

  it('keeps the height of someone on a stage', () => {
    const { camera, see, ray } = eyeLevel(4);
    const [feet, there] = [see([0, 1.2, 0]), see([-1, 1.2, 1])];
    expect(floorDrag(camera, [0, 1.2, 0], ray(feet.x, feet.y))(ray(there.x, there.y))).toEqual([-1, 1.2, 1]);
  });

  it('gives no place for a pointer at the horizon or the sky, and starts no drag of feet behind the camera', () => {
    const { camera, see, ray } = eyeLevel();
    const feet = see([0, 0, 0]);
    const place = floorDrag(camera, [0, 0, 0], ray(feet.x, feet.y));
    expect(place(ray(0, see([0, 0, -100]).y))).toBeNull();
    expect(place(ray(0, 1))).toBeNull();
    expect(floorDrag(camera, [0, 0, 9], ray(0, 0))).toBeNull();
  });
});
