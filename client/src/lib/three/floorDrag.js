// Where someone stands while the pointer drags them over the floor: their feet follow the pointer on the screen, whatever part of them was grabbed.
import { Plane, Ray, Vector3 } from 'three';

// The floor near the horizon is this far away or farther: a pixel there is many meters, so a drag stops before it.
const REACH_M = 60;
const centimeters = (n) => Math.round(n * 100) / 100;

/**
 * Starts a drag of someone who stands at `feet` ([x, y, z]) with the pointer on `ray`, as `camera` sees them. Returns
 * `(ray) => [x, y, z]`: where they stand for a later pointer ray, at the same height, or null where that ray meets no floor within
 * reach. Returns null when the feet are behind the camera.
 *
 * The distance between pointer and feet is kept on the screen and not on the floor. In a view from eye level the floor behind a
 * grabbed head is far away or nowhere, and the person would jump or not move at all.
 */
export function floorDrag(camera, feet, ray) {
  const stand = new Vector3(...feet);
  if (stand.clone().applyMatrix4(camera.matrixWorldInverse).z >= 0) return null;
  const onScreen = (point) => point.project(camera);
  const pointer = (at) => onScreen(at.at(1, new Vector3()));
  const reach = Math.max(REACH_M, camera.position.distanceTo(stand) * 3);
  const offset = onScreen(stand.clone()).sub(pointer(ray));
  const floor = new Plane(new Vector3(0, 1, 0), -feet[1]);
  return (next) => {
    const aim = pointer(next).add(offset).setZ(0.5).unproject(camera);
    const hit = new Ray(camera.position, aim.sub(camera.position).normalize()).intersectPlane(floor, new Vector3());
    return hit && hit.distanceTo(camera.position) <= reach ? [centimeters(hit.x), feet[1], centimeters(hit.z)] : null;
  };
}
