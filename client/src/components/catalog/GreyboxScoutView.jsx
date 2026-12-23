import { useEffect, useRef } from 'react';

export const SCOUT_STEPS = [
  ['w', 'Forward', [0, 0, 0.35]], ['a', 'Left', [-0.35, 0, 0]], ['s', 'Back', [0, 0, -0.35]],
  ['d', 'Right', [0.35, 0, 0]], ['q', 'Down', [0, -0.35, 0]], ['e', 'Up', [0, 0.35, 0]],
];
const MOTION = new Map(SCOUT_STEPS.map(([key, , step]) => [key, step]));

// DOM-only controls and reticle: the capture renderer never sees this overlay.
export default function GreyboxScoutView({ apiRef, onExit }) {
  const view = useRef(null);
  const drag = useRef(null);
  useEffect(() => { view.current?.focus({ preventScroll: true }); }, []);

  return <button ref={view} type="button" aria-label="Scout camera view"
    className="absolute inset-0 h-full w-full appearance-none bg-transparent touch-none cursor-crosshair focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-port-accent"
    onKeyDown={(event) => {
      if (event.key === 'Escape' && onExit) {
        event.stopPropagation();
        onExit();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const step = MOTION.get(event.key.toLowerCase());
      if (!step) return;
      event.preventDefault();
      event.stopPropagation();
      apiRef.current?.moveScout(step);
    }}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }}
    onPointerMove={(event) => {
      const last = drag.current;
      if (last?.id !== event.pointerId) return;
      apiRef.current?.turnScout(event.clientX - last.x, event.clientY - last.y);
      drag.current = { id: last.id, x: event.clientX, y: event.clientY };
    }}
    onLostPointerCapture={() => { drag.current = null; }}>
    <span aria-hidden="true" className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-lg text-white [text-shadow:0_0_3px_black]">+</span>
  </button>;
}
