import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DndContext, DragOverlay, KeyboardSensor, MouseSensor, PointerSensor, TouchSensor, closestCenter, useDraggable, useDroppable, useSensor, useSensors } from './index.js';
import { createFreeDroppableKeyboardCoordinates } from '../dndKeyboardCoordinates.js';

function Items({ disabled, targetDisabled }) {
  const drag = useDraggable({ id: 'source', data: { title: 'Source' }, disabled });
  const target = useDroppable({ id: 'target', data: { title: 'Destination' }, disabled: targetDisabled });
  return <>
    <button ref={drag.setNodeRef} {...drag.attributes} {...drag.listeners}>Lift</button>
    <div ref={target.setNodeRef}>Target</div>
    <DragOverlay>{drag.isDragging && 'Preview'}</DragOverlay>
  </>;
}

function Board({ sensor, disabled, targetDisabled, ...callbacks }) {
  const sensors = useSensors(useSensor(sensor, { activationConstraint: sensor === TouchSensor ? { delay: 250, tolerance: 5 } : { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: createFreeDroppableKeyboardCoordinates() }));
  return <DndContext sensors={sensors} accessibility={{ screenReaderInstructions: { draggable: 'Lift with Space' } }} collisionDetection={closestCenter} {...callbacks}>
    <Items disabled={disabled} targetDisabled={targetDisabled} />
  </DndContext>;
}

afterEach(() => vi.useRealTimers());

describe('drag input and lifecycle', () => {
  it.each([['pointer', PointerSensor], ['mouse', MouseSensor]])('requires movement for a %s drag and positions the preview in a portal', (kind, sensor) => {
    const start = vi.fn(), end = vi.fn();
    const { container } = render(<Board sensor={sensor} onDragStart={start} onDragEnd={end} />);
    const handle = screen.getByRole('button');
    const dispatch = (suffix, target, x) => fireEvent[kind + suffix](target, { button: 0, clientX: x, clientY: 10, pointerId: 1, isPrimary: true });
    dispatch('Down', handle, 10);
    dispatch('Move', document, 16);
    dispatch('Up', document, 16);
    expect(start).not.toHaveBeenCalled();
    dispatch('Down', handle, 10);
    dispatch('Move', document, 25);
    expect(start).toHaveBeenCalledTimes(1);
    expect(container.contains(screen.getByText('Preview'))).toBe(false);
    expect(screen.getByText('Preview').style.transform).toContain('15px');
    dispatch('Up', document, 25);
    expect(end.mock.calls[0][0]).toMatchObject({ active: { id: 'source', data: { current: { title: 'Source' } } }, over: { id: 'target', data: { current: { title: 'Destination' } } } });
    expect(screen.queryByText('Preview')).toBeNull();
  });

  it('lets a touch swipe scroll, activates a stationary long press, and cancels on interruption', () => {
    vi.useFakeTimers();
    const start = vi.fn(), cancel = vi.fn();
    render(<Board sensor={TouchSensor} onDragStart={start} onDragCancel={cancel} />);
    const touch = x => ({ identifier: 1, clientX: x, clientY: 0 });
    const handle = screen.getByRole('button');
    fireEvent.touchStart(handle, { touches: [touch(0)] });
    fireEvent.touchMove(document, { touches: [touch(9)] });
    act(() => vi.advanceTimersByTime(250));
    expect(start).not.toHaveBeenCalled();
    fireEvent.touchStart(handle, { touches: [touch(0)] });
    fireEvent.touchMove(document, { touches: [touch(3)] });
    act(() => vi.advanceTimersByTime(250));
    expect(start).toHaveBeenCalledTimes(1);
    fireEvent.touchCancel(document, { changedTouches: [touch(3)] });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('excludes disabled targets, including one disabled between the last move and release', () => {
    const end = vi.fn();
    const { rerender } = render(<Board sensor={PointerSensor} onDragEnd={end} />);
    const handle = screen.getByRole('button');
    const key = code => fireEvent.keyDown(handle, { code });
    key('Space');
    rerender(<Board sensor={PointerSensor} targetDisabled onDragEnd={end} />);
    key('Enter');
    key('Space');
    key('Enter');
    expect(end.mock.calls.map(([detail]) => detail.over)).toEqual([null, null]);
  });

  it('disarms a pending long press when the board unmounts', () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const { unmount } = render(<Board sensor={TouchSensor} onDragStart={start} />);
    fireEvent.touchStart(screen.getByRole('button'), { touches: [{ identifier: 1, clientX: 0, clientY: 0 }] });
    unmount();
    act(() => vi.advanceTimersByTime(260));
    expect(start).not.toHaveBeenCalled();
  });

  it('supports pickup, immediate keyboard steps, drop, cancel and disabled handles', () => {
    const end = vi.fn(), cancel = vi.fn();
    const { rerender } = render(<Board sensor={PointerSensor} onDragEnd={end} onDragCancel={cancel} />);
    const handle = screen.getByRole('button');
    expect(handle).toHaveAccessibleDescription('Lift with Space');
    const key = code => fireEvent.keyDown(handle, { code, key: code === 'Space' ? ' ' : code });
    key('Space');
    key('ArrowDown');
    expect(screen.getByRole('status')).toHaveTextContent(/target/);
    key('Enter');
    expect(end.mock.calls[0][0].over.id).toBe('target');
    key('Enter');
    key('Escape');
    expect(cancel).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(/cancel/i);
    rerender(<Board sensor={PointerSensor} disabled onDragEnd={end} />);
    key('Space');
    expect(screen.queryByText('Preview')).toBeNull();
  });
});

// jsdom has no layout: give an element a box, a content size and a scroll position that clamps like a browser's.
function layout(element, { left = 0, top = 0, width, height, scrollWidth = width, scrollHeight = height }) {
  const position = { scrollLeft: 0, scrollTop: 0 };
  const size = { scrollWidth, scrollHeight, clientWidth: width, clientHeight: height };
  element.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height });
  for (const name of Object.keys(size)) Object.defineProperty(element, name, { configurable: true, get: () => size[name] });
  for (const [name, total, shown] of [['scrollLeft', 'scrollWidth', 'clientWidth'], ['scrollTop', 'scrollHeight', 'clientHeight']]) {
    Object.defineProperty(element, name, { configurable: true, get: () => position[name],
      set: value => { position[name] = Math.min(Math.max(value, 0), size[total] - size[shown]); } });
  }
  return { size, position };
}

describe('edge scrolling', () => {
  const frames = new Map();
  let nextFrame = 0;
  beforeEach(() => {
    frames.clear();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => frames.delete(id));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ['scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight', 'scrollLeft', 'scrollTop']) delete document.documentElement[name];
  });

  // Run frames until none is pending, delivering the scroll events a browser would.
  const run = (limit = 200) => {
    for (let count = 0; frames.size && count < limit; count++) {
      const [[id, callback]] = frames;
      frames.delete(id);
      act(() => { callback(); fireEvent.scroll(document); });
    }
  };

  function Scrolling({ overflow = 'auto', ...props }) {
    return <div data-testid="scroller" style={{ overflowX: overflow, overflowY: overflow }}><Items {...props} /></div>;
  }

  function setup({ overflow, box, page, ...callbacks } = {}) {
    function Harness() {
      const sensors = useSensors(useSensor(MouseSensor), useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }), useSensor(KeyboardSensor));
      return <DndContext sensors={sensors} {...callbacks}><Scrolling overflow={overflow} /></DndContext>;
    }
    const view = render(<Harness />);
    const scroller = screen.getByTestId('scroller');
    const inner = layout(scroller, { width: 400, height: 300, scrollWidth: 700, scrollHeight: 500, ...box });
    const outer = layout(document.documentElement, { width: 1000, height: 800, ...page });
    const handle = screen.getByRole('button');
    const move = (x, y) => fireEvent.mouseMove(document, { clientX: x, clientY: y });
    const lift = (x = 200, y = 150) => { fireEvent.mouseDown(handle, { button: 0, clientX: x, clientY: y }); };
    return { ...view, handle, inner: inner.position, size: inner.size, outer: outer.position, lift, move };
  }

  it('scrolls nothing for a drag that stays away from the edges', () => {
    const { inner, lift, move } = setup();
    lift();
    move(352, 150);
    move(48, 252);
    run();
    expect(inner).toEqual({ scrollLeft: 0, scrollTop: 0 });
    expect(frames.size).toBe(0);
  });

  it('scrolls each axis to the end of the content and back, faster nearer the edge', () => {
    const { inner, lift, move } = setup();
    lift();
    move(360, 150);
    run(1);
    expect(inner).toEqual({ scrollLeft: 3, scrollTop: 0 });
    move(399, 299);
    run();
    expect(inner).toEqual({ scrollLeft: 300, scrollTop: 200 });
    expect(frames.size).toBe(0);
    move(1, 1);
    run();
    expect(inner).toEqual({ scrollLeft: 0, scrollTop: 0 });
    expect(frames.size).toBe(0);
  });

  it('updates the drop target and keeps the preview under the pointer as content scrolls by', () => {
    const end = vi.fn();
    const underPointer = ({ pointerCoordinates: { x }, droppableRects }) => {
      const rect = droppableRects.get('target');
      return x >= rect.left && x <= rect.right ? [{ id: 'target' }] : [];
    };
    const { inner, lift, move } = setup({ onDragEnd: end, collisionDetection: underPointer });
    screen.getByText('Target').getBoundingClientRect = () => {
      const left = 600 - inner.scrollLeft;
      return { left, top: 140, width: 20, height: 20, right: left + 20, bottom: 160 };
    };
    lift();
    move(390, 150);
    const preview = screen.getByText('Preview').style.transform;
    // 18 frames of 12px bring the target, at 600 on pickup, under the pointer at 390.
    run(18);
    expect(screen.getByText('Preview').style.transform).toBe(preview);
    fireEvent.mouseUp(document);
    expect(end.mock.calls[0][0].over?.id).toBe('target');
  });

  it.each([
    ['drop', () => fireEvent.mouseUp(document)],
    ['Escape', () => fireEvent.keyDown(document, { code: 'Escape' })],
    ['window blur', () => fireEvent.blur(window)],
    ['unmount', ({ unmount }) => unmount()],
  ])('leaves no frame scheduled after %s', (_, stop) => {
    const view = setup();
    view.lift();
    view.move(399, 150);
    run(2);
    stop(view);
    expect(frames.size).toBe(0);
  });

  it('stops when the pointer leaves the edge zone, and not for a keyboard drag', () => {
    const { handle, inner, lift, move } = setup();
    fireEvent.keyDown(handle, { code: 'Space' });
    expect(frames.size).toBe(0);
    fireEvent.keyDown(handle, { code: 'Escape' });
    lift();
    move(399, 150);
    run(2);
    move(200, 150);
    run();
    expect(inner.scrollLeft).toBe(30);
    expect(frames.size).toBe(0);
  });

  it('scrolls during a long-press touch drag', () => {
    vi.useFakeTimers();
    const { handle, inner } = setup();
    const touch = x => ({ touches: [{ identifier: 1, clientX: x, clientY: 150 }] });
    fireEvent.touchStart(handle, touch(399));
    expect(frames.size).toBe(0);
    act(() => vi.advanceTimersByTime(250));
    run(2);
    fireEvent.touchEnd(document);
    expect(inner.scrollLeft).toBe(30);
  });

  it('keeps the limit measured on pickup and treats a fraction of a pixel as the end', () => {
    const view = setup();
    view.lift();
    view.size.scrollWidth = 5000;
    view.move(399, 150);
    run();
    expect(view.inner.scrollLeft).toBe(300);
    view.inner.scrollLeft = 299.5;
    view.move(399, 150);
    run(3);
    expect(view.inner.scrollLeft).toBe(299.5);
    expect(frames.size).toBe(0);
  });

  it('uses the visible part of an oversized box, then moves outward once the innermost ends', () => {
    const { inner, outer, lift, move } = setup({
      box: { width: 400, height: 1000, scrollWidth: 400, scrollHeight: 1015 }, page: { width: 400, height: 800, scrollHeight: 900 },
    });
    lift();
    move(200, 799);
    run(1);
    expect([inner.scrollTop, outer.scrollTop]).toEqual([15, 0]);
    run();
    expect([inner.scrollTop, outer.scrollTop]).toEqual([15, 100]);
  });

  it('does not scroll an overflow-hidden ancestor', () => {
    const { inner, lift, move } = setup({ overflow: 'hidden' });
    lift();
    move(399, 299);
    run();
    expect(inner).toEqual({ scrollLeft: 0, scrollTop: 0 });
  });
});
