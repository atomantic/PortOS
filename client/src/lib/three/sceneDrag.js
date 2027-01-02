// Drag of a scene object that always ends: the pointer stays captured outside the object, the camera controls stand still meanwhile, and a lost pointer, a second finger or leaving the window cancels it.
import { useEffect, useRef } from 'react';
import { useThree } from './sceneContext.jsx';

/**
 * Pointer handlers for an object that can be dragged, and `cancel()`. `begin(event)` answers a press on the object with what the
 * drag needs to know of it (`grab`), or with null when this press starts no drag. `move(event, grab)` follows the pointer.
 * `end(kept, grab)` runs once for every drag: `kept` is true when the pointer was released and false when the drag was cancelled.
 */
export function useSceneDrag({ begin, move, end }) {
  const controls = useThree((state) => state.controls);
  const gl = useThree((state) => state.gl);
  const surface = useThree((state) => state.surface) ?? gl.domElement;
  const drag = useRef(null);
  const ended = useRef(end);
  ended.current = end;
  const finish = (kept) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.controls) active.controls[active.held] = active.was;
    if (active.target.hasPointerCapture(active.pointerId)) active.target.releasePointerCapture(active.pointerId);
    ended.current?.(kept, active.grab);
  };
  const cancel = () => finish(false);
  useEffect(() => {
    surface.addEventListener('pointercancel', cancel);
    surface.addEventListener('lostpointercapture', cancel);
    // In the capture phase, so the controls are free again when they hear of the second finger.
    surface.addEventListener('pointerdown', cancel, true);
    window.addEventListener('blur', cancel);
    return () => {
      surface.removeEventListener('pointercancel', cancel);
      surface.removeEventListener('lostpointercapture', cancel);
      surface.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('blur', cancel);
      cancel();
    };
  }, [surface]);

  const handlers = {
    onPointerDown: (event) => {
      if (event.button !== 0 || event.nativeEvent?.isPrimary === false || drag.current) return;
      event.stopPropagation();
      const grab = begin(event);
      if (!grab) return;
      // The controls keep track of a finger and only do not turn the view, so that a second finger zooms with it.
      const held = event.pointerType === 'touch' ? 'enableRotate' : 'enabled';
      drag.current = { grab, controls, held, was: controls?.[held], target: event.target, pointerId: event.pointerId };
      if (controls) controls[held] = false;
      event.target.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event) => {
      if (drag.current?.pointerId !== event.pointerId) return;
      event.stopPropagation();
      move(event, drag.current.grab);
    },
    onPointerUp: (event) => {
      if (drag.current?.pointerId !== event.pointerId) return;
      event.stopPropagation();
      finish(true);
    },
  };
  return { handlers, cancel };
}
