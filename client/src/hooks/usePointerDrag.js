/**
 * Free pointer drag of one element inside its parent: a value while dragging, one `onDrop` on release, Escape cancels.
 *
 * Use when: an element has a position of its own (a time, a place in a picture). For reordering, use `lib/dnd`.
 */

import { useEffect, useRef, useState } from 'react';

// Less than this is a click.
const START_PX = 4;

/**
 * The distance is measured against `frameOf(element)`, which must not move with the drag: it stays right when the frame
 * scrolls under the pointer. The element
 * needs `touch-none` where `canStart` accepts a touch.
 * @param {object} options
 * @param {(move: { dx: number, dy: number, frame: DOMRect }) => any} options.resolve - the value at this distance
 * @param {(value: any) => void} options.onDrop
 * @param {(event: PointerEvent) => boolean} [options.canStart]
 * @param {(element: Element) => Element} [options.frameOf] - the parent element by default
 * @returns {{ value: any, handlers: object }} `value` is null while nothing is dragged; spread `handlers` on the element
 */
export default function usePointerDrag({ resolve, onDrop, canStart = () => true, frameOf = (element) => element.parentElement }) {
  const [value, setValue] = useState(null);
  const drag = useRef(null);
  // The browser sends a click after a drag as well.
  const dropped = useRef(false);

  const end = (commit) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    window.removeEventListener('keydown', current.onKeyDown, true);
    setValue(null);
    if (commit && current.value !== null) onDrop(current.value);
  };
  useEffect(() => () => {
    if (drag.current) window.removeEventListener('keydown', drag.current.onKeyDown, true);
  }, []);

  const place = (event) => {
    const frame = frameOf(event.currentTarget).getBoundingClientRect();
    return { x: event.clientX - frame.left, y: event.clientY - frame.top, frame };
  };
  const handlers = {
    onPointerDown: (event) => {
      dropped.current = false;
      if (event.button > 0 || drag.current || !canStart(event)) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const onKeyDown = (key) => {
        if (key.key !== 'Escape') return;
        key.stopPropagation();
        end(false);
      };
      window.addEventListener('keydown', onKeyDown, true);
      drag.current = { id: event.pointerId, from: place(event), value: null, onKeyDown };
    },
    onPointerMove: (event) => {
      const current = drag.current;
      if (current?.id !== event.pointerId) return;
      const { x, y, frame } = place(event);
      const dx = x - current.from.x;
      const dy = y - current.from.y;
      if (!dropped.current && Math.hypot(dx, dy) < START_PX) return;
      dropped.current = true;
      current.value = resolve({ dx, dy, frame });
      setValue(current.value);
    },
    onPointerUp: (event) => { if (drag.current?.id === event.pointerId) end(true); },
    onLostPointerCapture: () => end(false),
    onClickCapture: (event) => {
      // `detail` 0 is the keyboard.
      if (!dropped.current || event.detail === 0) return;
      dropped.current = false;
      event.stopPropagation();
    },
  };
  return { value, handlers };
}
