// What makes a person in the orbit view pickable: a body-sized area to press, the drag over the floor and the ring of the selected one.
import { useEffect } from 'react';
import { MathUtils, Object3D, Vector3 } from 'three';
import { floorDrag } from '../../lib/three/floorDrag.js';
import { SceneGroup } from '../../lib/three/primitives.jsx';
import { useThree } from '../../lib/three/sceneContext.jsx';
import { useSceneDrag } from '../../lib/three/sceneDrag.js';
import { useSceneObject } from '../../lib/three/sceneObject.js';
import { SelectionRing } from '../catalog/GreyboxSceneViewer.jsx';
import { previzPoseBody } from '../../../../server/lib/musicVideo/previzFigure.js';

// Less than this is a click. A finger rolls farther than a mouse while it taps.
const START_PX = 4;
const TOUCH_START_PX = 10;
// A press counts this close to the middle of the body, and at least this close on the screen: someone far away is only a few pixels wide.
const REACH_M = 0.35;
const REACH_PX = 14;

// Takes the press in place of the figure's parts: an avatar's skin is slow to test, and an eyeline reaches across the set.
function PressArea({ pose }) {
  const { body, lift, tilt = 0 } = previzPoseBody(pose);
  const height = useThree((state) => state.size.height);
  useSceneObject(() => {
    const area = new Object3D();
    const ends = tilt ? [new Vector3(0, lift, 0), new Vector3(-Math.sin(tilt) * body, lift + Math.cos(tilt) * body, 0)] : [new Vector3(), new Vector3(0, lift + body, 0)];
    area.raycast = ({ ray, camera }, hits) => {
      const point = new Vector3();
      const gap = Math.sqrt(ray.distanceSqToSegment(...ends.map((end) => end.clone().applyMatrix4(area.matrixWorld)), point));
      const distance = point.distanceTo(ray.origin);
      const pixel = (2 * distance * Math.tan(MathUtils.degToRad(camera.fov / 2))) / height;
      // The front of the body, so that the floor just before their feet does not take the press.
      if (gap <= Math.max(REACH_M, REACH_PX * pixel)) hits.push({ distance: distance - REACH_M, point, object: area });
    };
    return area;
  }, [body, lift, tilt, height]);
  return null;
}

/**
 * Inside an actor's group. `onHold(position)` moves the figure while it is dragged, and null puts it back on its mark.
 * `onGrab(id)` is asked once the pointer moved far enough to be a drag: false keeps the person where they are. `onMove(id, position)`
 * hands over the new place once, when the drag ends. `onSelect(id)` is a press without a drag. Escape, a lost pointer, a second
 * finger and a playhead that moves (`timeSec`) end a drag without a move.
 */
export default function PrevizActorHandle({ actor, timeSec, selected, onHold, onGrab, onMove, onSelect }) {
  const camera = useThree((state) => state.camera);
  const canvas = useThree((state) => state.gl.domElement);
  const cursor = (name) => { canvas.style.cursor = name; };
  const { handlers, cancel } = useSceneDrag({
    begin: (event) => {
      const grab = {
        from: [event.clientX, event.clientY],
        slack: event.pointerType === 'touch' ? TOUCH_START_PX : START_PX,
        place: floorDrag(camera, actor.position, event.ray),
        onKeyDown: (key) => {
          if (key.key !== 'Escape') return;
          key.stopPropagation();
          cancel();
        },
      };
      window.addEventListener('keydown', grab.onKeyDown, true);
      cursor('grabbing');
      return grab;
    },
    move: (event, grab) => {
      if (!grab.dragged) {
        if (Math.hypot(event.clientX - grab.from[0], event.clientY - grab.from[1]) < grab.slack) return;
        grab.dragged = true;
        grab.refused = !grab.place || !onGrab(actor.subjectId);
      }
      const at = grab.refused ? null : grab.place(event.ray);
      if (!at) return;
      grab.at = at;
      onHold(at);
    },
    end: (kept, grab) => {
      window.removeEventListener('keydown', grab.onKeyDown, true);
      cursor(kept ? 'grab' : '');
      onHold(null);
      if (!kept) return;
      if (!grab.dragged) onSelect(actor.subjectId);
      else if (grab.at?.some((n, i) => n !== actor.position[i])) onMove(actor.subjectId, grab.at);
    },
  });
  useEffect(() => cancel, [timeSec]);
  useEffect(() => () => cursor(''), []);
  return (
    <SceneGroup {...handlers} onPointerOver={() => cursor('grab')} onPointerOut={() => cursor('')}>
      <PressArea pose={actor.pose} />
      {selected && <SelectionRing />}
    </SceneGroup>
  );
}
