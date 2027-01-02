import { useEffect } from 'react';
import { Plane, Vector3 } from 'three';
import { useSceneDrag } from '../../lib/three/sceneDrag.js';

const FLOOR = new Plane(new Vector3(0, 1, 0), 0);
const snap = (n) => Math.max(-1000, Math.min(1000, Math.round(n * 10) / 10));

/** Selects an anchor on press and moves it over the floor while the pointer drags it. */
export default function useGreyboxAnchorDrag(anchor, onMove, onSelect) {
  const { handlers, cancel } = useSceneDrag({
    begin: ({ ray }) => {
      onSelect?.(`anchors:${anchor.id}`);
      const hit = onMove && ray.intersectPlane(FLOOR, new Vector3());
      return hit ? { x: anchor.position[0] - hit.x, z: anchor.position[2] - hit.z } : null;
    },
    move: ({ ray }, offset) => {
      const hit = ray.intersectPlane(FLOOR, new Vector3());
      if (hit) onMove?.(anchor.id, [snap(hit.x + offset.x), anchor.position[1], snap(hit.z + offset.z)]);
    },
  });
  useEffect(() => { if (!onMove) cancel(); }, [onMove]);
  return handlers;
}
