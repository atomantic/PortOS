// Raycasts a canvas's DOM pointer events against registered scene objects and delivers them nearest-first with bubbling, stopPropagation, hover, pointer capture and missed clicks.
//
// The semantics are the ones the scene components were written against (the
// react-three-fiber event model this host replaced):
// - Only registered objects are hit-tested, each recursively, so a handler on a
//   group answers for every mesh inside it. Hits sort by distance and each one
//   is delivered to every registered ancestor, nearest first, until a handler
//   calls `stopPropagation()`.
// - `onPointerOver` / `onPointerOut` track hover per delivered object. A hovered
//   object that stopped propagation keeps the objects behind it unhovered.
// - `onClick` / `onDoubleClick` / `onContextMenu` reach only objects the
//   preceding `pointerdown` also hit. A click that hits nothing, within 2px of
//   its press, calls every `onPointerMissed` handler and the canvas-level one.
//   A delivered press or click calls `onPointerMissed` on the registered
//   objects that press did not hit, before the handler runs.
// - `event.target.setPointerCapture(id)` keeps delivering that pointer to the
//   capturing object after the ray leaves it; only the capturing object may
//   stop propagation while the capture lasts.
import { Vector2 } from 'three';

// [DOM event, handler prop, passive]
const DOM_EVENTS = [
  ['pointerdown', 'onPointerDown', true],
  ['pointerup', 'onPointerUp', true],
  ['pointermove', 'onPointerMove', true],
  ['click', 'onClick', false],
  ['dblclick', 'onDoubleClick', false],
  ['contextmenu', 'onContextMenu', false],
  ['pointerleave', null, true],
  ['pointercancel', null, true],
  ['lostpointercapture', null, true],
];
const CLICK_HANDLERS = new Set(['onClick', 'onDoubleClick', 'onContextMenu']);
const MOVE_HANDLERS = ['onPointerMove', 'onPointerOver', 'onPointerOut'];
export const POINTER_HANDLERS = Object.freeze([
  'onPointerDown', 'onPointerUp', 'onPointerMove', 'onPointerOver', 'onPointerOut',
  'onClick', 'onDoubleClick', 'onContextMenu', 'onPointerMissed',
]);
const MISS_DISTANCE_PX = 2;
// Browsers expose these as enumerable prototype accessors, which the `for...in`
// copy below picks up; DOM shims define some as own non-enumerable getters.
const NATIVE_FIELDS = [
  'type', 'clientX', 'clientY', 'offsetX', 'offsetY', 'pageX', 'pageY', 'screenX', 'screenY',
  'button', 'buttons', 'pointerId', 'pointerType', 'isPrimary', 'altKey', 'ctrlKey', 'metaKey', 'shiftKey',
];

const hitKey = (hit) => `${(hit.eventObject || hit.object).uuid}/${hit.index}/${hit.instanceId}`;
const sameTarget = (a, b) => a.object === b.object && a.index === b.index && a.instanceId === b.instanceId;

function nativeFields(event) {
  const fields = {};
  for (const key in event) {
    const value = event[key];
    if (typeof value !== 'function') fields[key] = value;
  }
  for (const key of NATIVE_FIELDS) if (!(key in fields) && event[key] !== undefined) fields[key] = event[key];
  return fields;
}

/**
 * The pointer dispatcher for one scene root. `getState()` returns the root's
 * live `{ size, camera, raycaster }`; `getMissed()` the canvas-level
 * `onPointerMissed`. Handlers are registered as refs, so a component can pass a
 * fresh closure every render without re-registering.
 */
export function createPointerEvents(getState, getMissed) {
  const entries = [];
  const byObject = new Map();
  const hovered = new Map();
  const captures = new Map();
  const pointer = new Vector2();
  let pressAt = [0, 0];
  let pressed = [];
  let element = null;

  function release(held, owner, pointerId) {
    const capture = held.get(owner);
    if (!capture) return;
    held.delete(owner);
    if (held.size) return;
    captures.delete(pointerId);
    if (capture.element?.hasPointerCapture?.(pointerId)) capture.element.releasePointerCapture(pointerId);
  }

  function register(object, handlers) {
    const entry = { object, handlers };
    entries.push(entry);
    byObject.set(object, entry);
    return () => {
      const index = entries.indexOf(entry);
      if (index !== -1) entries.splice(index, 1);
      if (byObject.get(object) === entry) byObject.delete(object);
      pressed = pressed.filter((item) => item !== object);
      // A removed object leaves hover silently, as it left the scene rather than the pointer leaving it.
      for (const [key, hit] of hovered) if (hit.eventObject === object || hit.object === object) hovered.delete(key);
      for (const [pointerId, held] of captures) release(held, object, pointerId);
    };
  }

  function intersect(event, candidates) {
    const { size, camera, raycaster } = getState();
    pointer.set((event.offsetX / size.width) * 2 - 1, -(event.offsetY / size.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hits = [];
    for (const { object } of candidates) {
      for (const hit of raycaster.intersectObject(object, true)) hits.push(hit);
    }
    hits.sort((a, b) => a.distance - b.distance);
    const seen = new Set();
    const deliveries = [];
    for (const hit of hits) {
      const key = hitKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      for (let node = hit.object; node; node = node.parent) {
        if (byObject.has(node)) deliveries.push({ ...hit, eventObject: node });
      }
    }
    const held = captures.get(event.pointerId);
    if (held) {
      for (const [owner, { hit }] of held) {
        if (!deliveries.some((delivery) => delivery.eventObject === owner)) deliveries.push(hit);
      }
    }
    return deliveries;
  }

  function unhover(current) {
    for (const [key, hit] of hovered) {
      if (current.some((item) => sameTarget(item, hit))) continue;
      hovered.delete(key);
      byObject.get(hit.eventObject)?.handlers.current.onPointerOut?.({ ...hit, intersections: current });
    }
  }

  function missed(event, missedEntries) {
    for (const entry of missedEntries) entry.handlers.current.onPointerMissed?.(event);
  }

  function captureApi(hit, event) {
    return {
      setPointerCapture(pointerId) {
        let held = captures.get(pointerId);
        if (!held) captures.set(pointerId, held = new Map());
        held.set(hit.eventObject, { hit, element: event.target });
        event.target.setPointerCapture(pointerId);
      },
      hasPointerCapture: (pointerId) => captures.get(pointerId)?.has(hit.eventObject) ?? false,
      releasePointerCapture(pointerId) {
        const held = captures.get(pointerId);
        if (held) release(held, hit.eventObject, pointerId);
      },
    };
  }

  function deliver(deliveries, event, visit) {
    if (!deliveries.length) return;
    const { raycaster } = getState();
    const fields = nativeFields(event);
    const local = { stopped: false };
    for (let index = 0; index < deliveries.length; index++) {
      const hit = deliveries[index];
      const target = captureApi(hit, event);
      const threeEvent = {
        ...hit,
        ...fields,
        intersections: deliveries,
        stopped: local.stopped,
        ray: raycaster.ray,
        target,
        currentTarget: target,
        nativeEvent: event,
        stopPropagation() {
          const held = captures.get(event.pointerId);
          if (held && !held.has(hit.eventObject)) return;
          threeEvent.stopped = local.stopped = true;
          // Only a hovered object may unhover the ones behind it.
          if ([...hovered.values()].some((item) => item.eventObject === hit.eventObject)) unhover(deliveries.slice(0, index + 1));
        },
      };
      visit(threeEvent, hit);
      if (local.stopped) break;
    }
  }

  function handle(type, name, event) {
    if (type === 'pointerleave' || type === 'pointercancel') {
      unhover([]);
      return;
    }
    if (type === 'lostpointercapture') {
      // Lost capture arrives before pointerup; give pointerup the first chance to release it.
      if (captures.has(event.pointerId)) {
        requestAnimationFrame(() => {
          if (!captures.has(event.pointerId)) return;
          captures.delete(event.pointerId);
          unhover([]);
        });
      }
      return;
    }
    const isMove = name === 'onPointerMove';
    const isClick = CLICK_HANDLERS.has(name);
    const candidates = isMove ? entries.filter((entry) => MOVE_HANDLERS.some((key) => entry.handlers.current[key])) : entries;
    const deliveries = intersect(event, candidates);
    const dragged = isClick && Math.round(Math.hypot(event.offsetX - pressAt[0], event.offsetY - pressAt[1])) > MISS_DISTANCE_PX;
    if (name === 'onPointerDown') {
      pressAt = [event.offsetX, event.offsetY];
      pressed = deliveries.map((hit) => hit.eventObject);
    }
    if (isClick && !deliveries.length && !dragged) {
      missed(event, [...entries]);
      getMissed()?.(event);
    }
    if (isMove) unhover(deliveries);
    deliver(deliveries, event, (threeEvent, hit) => {
      const handlers = byObject.get(hit.eventObject)?.handlers.current;
      if (!handlers) return;
      if (isMove) {
        if (handlers.onPointerOver || handlers.onPointerOut) {
          const key = hitKey(hit);
          const known = hovered.get(key);
          if (!known) {
            hovered.set(key, threeEvent);
            handlers.onPointerOver?.(threeEvent);
          } else if (known.stopped) {
            threeEvent.stopPropagation();
          }
        }
        handlers.onPointerMove?.(threeEvent);
        return;
      }
      const handler = handlers[name];
      const wasPressed = pressed.includes(hit.eventObject);
      if (handler ? !isClick || wasPressed : isClick && wasPressed) {
        missed(event, entries.filter((entry) => !pressed.includes(entry.object)));
        handler?.(threeEvent);
      }
    });
  }

  const listeners = DOM_EVENTS.map(([type, name, passive]) => [type, (event) => handle(type, name, event), { passive }]);

  function disconnect() {
    if (!element) return;
    for (const [type, listener] of listeners) element.removeEventListener(type, listener);
    element = null;
  }

  return {
    register,
    /** Listens on `target`, the element wrapping the canvas; returns the function that stops listening. */
    connect(target) {
      disconnect();
      element = target;
      for (const [type, listener, options] of listeners) target.addEventListener(type, listener, options);
      return disconnect;
    },
    disconnect,
  };
}
