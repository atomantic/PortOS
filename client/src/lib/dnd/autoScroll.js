// Scroll the scrollable ancestors of a dragged element while the pointer is held near one of their edges.

const EDGE_PX = 48;
const MAX_STEP_PX = 15;
const X = { overflow: 'overflowX', point: 'x', start: 'left', end: 'right', position: 'scrollLeft', size: 'scrollWidth', client: 'clientWidth' };
const Y = { overflow: 'overflowY', point: 'y', start: 'top', end: 'bottom', position: 'scrollTop', size: 'scrollHeight', client: 'clientHeight' };

/** Innermost first, ending with the document unless a fixed ancestor detaches the element from it. */
function scrollers(node) {
  const doc = node.ownerDocument;
  const view = doc.defaultView;
  const page = doc.scrollingElement ?? doc.documentElement;
  const root = view.getComputedStyle(doc.documentElement);
  // A visible root hands the body's overflow to the viewport, leaving the body itself unscrollable.
  const propagated = [root.overflowX, root.overflowY].every(value => !value || value === 'visible');
  // Limits are fixed at pickup: the dragged element's own transform extends the scrollable area, so a live limit never ends.
  const entry = (element, allows, isPage) => ({ element, isPage, axes: [X, Y].filter(allows)
    .map(axis => ({ ...axis, limit: element[axis.size] - element[axis.client] })) });
  const found = [];
  for (let element = node.parentElement; element && element !== doc.documentElement; element = element.parentElement) {
    const style = view.getComputedStyle(element);
    if (element !== doc.body || !propagated) {
      found.push(entry(element, axis => style[axis.overflow] === 'auto' || style[axis.overflow] === 'scroll', false));
    }
    if (style.position === 'fixed') return found.filter(({ axes }) => axes.length);
  }
  const viewport = propagated ? view.getComputedStyle(doc.body) : root;
  found.push(entry(page, axis => viewport[axis.overflow] !== 'hidden' && viewport[axis.overflow] !== 'clip', true));
  return found.filter(({ axes }) => axes.length);
}

/** Each scroller with the part of its box that is on screen: a clipped-away edge could never be reached. */
function visibleBoxes(found, doc) {
  const page = doc.scrollingElement ?? doc.documentElement;
  const viewport = { left: 0, top: 0, right: page.clientWidth, bottom: page.clientHeight };
  let clip = viewport;
  return found.toReversed().map(scroller => {
    if (scroller.isPage) return { ...scroller, box: viewport };
    const rect = scroller.element.getBoundingClientRect();
    clip = { left: Math.max(rect.left, clip.left), top: Math.max(rect.top, clip.top),
      right: Math.min(rect.right, clip.right), bottom: Math.min(rect.bottom, clip.bottom) };
    return { ...scroller, box: clip };
  }).reverse();
}

/** Scroll one axis of the innermost scroller that has the pointer in an edge zone and room to move that way. */
function scrollAxis(boxes, along, across, pointer) {
  for (const { element, axes, box } of boxes) {
    const axis = axes.find(candidate => candidate.point === along.point);
    if (!axis || box[along.end] <= box[along.start]) continue;
    if (pointer[across.point] < box[across.start] || pointer[across.point] > box[across.end]) continue;
    const toStart = pointer[along.point] - box[along.start];
    const toEnd = box[along.end] - pointer[along.point];
    const distance = Math.min(toStart, toEnd);
    if (distance >= EDGE_PX || distance < -EDGE_PX) continue;
    const forward = toEnd <= toStart;
    const position = element[axis.position];
    const room = forward ? Math.min(axis.limit, element[axis.size] - element[axis.client]) - position : position;
    // Scroll positions can be fractional while sizes are whole, so less than a pixel forward is the end.
    if (forward ? room < 1 : room <= 0) continue;
    const step = Math.min(room, Math.ceil(MAX_STEP_PX * (EDGE_PX - Math.max(distance, 0)) / EDGE_PX));
    element[axis.position] = position + (forward ? step : -step);
    return true;
  }
  return false;
}

export function createAutoScroll(node) {
  const doc = node.ownerDocument;
  const view = doc.defaultView;
  const found = scrollers(node);
  let pointer;
  let frame = null;
  const tick = () => {
    frame = null;
    const boxes = visibleBoxes(found, doc);
    const horizontal = scrollAxis(boxes, X, Y, pointer);
    const vertical = scrollAxis(boxes, Y, X, pointer);
    if (horizontal || vertical) frame = view.requestAnimationFrame(tick);
  };
  return {
    move(point) {
      pointer = point;
      if (frame === null && found.length) frame = view.requestAnimationFrame(tick);
    },
    stop() {
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
    },
  };
}
