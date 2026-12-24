import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useMaskShapes } from './useMaskShapes.js';

function setup(options) {
  const canvas = document.createElement('canvas');
  canvas.width = 100;
  canvas.height = 80;
  canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 50, height: 40 });
  canvas.setPointerCapture = vi.fn();
  const { result, rerender } = renderHook((overrides) => useMaskShapes({
    canvasRef: { current: canvas },
    dims: { w: 100, h: 80 },
    tool: 'brush',
    brushSize: 12,
    ...overrides,
  }), { initialProps: options });

  const pointer = (handler, clientX, clientY, pointerId = 1) =>
    act(() => result.current.pointerHandlers[handler]({
      clientX, clientY, pointerId, preventDefault: vi.fn(),
    }));

  return { result, rerender, pointer, canvas };
}

describe('useMaskShapes', () => {
  it('commits one brush stroke with scaled, clamped points from the captured pointer only', () => {
    const { result, pointer, canvas } = setup();
    pointer('onPointerDown', 20, 30);
    pointer('onPointerDown', 30, 40, 2);
    pointer('onPointerMove', 30, 40, 2);
    pointer('onPointerUp', 30, 40, 2);
    expect(result.current.shapes).toEqual([]);
    expect(canvas.setPointerCapture.mock.calls).toEqual([[1]]);
    pointer('onPointerMove', 0, 100);
    pointer('onPointerUp', 0, 100);

    expect(result.current.shapes).toEqual([
      { type: 'brush', size: 12, points: [{ x: 20, y: 20 }, { x: 0, y: 80 }] },
    ]);
    expect(result.current.inProgress).toBeNull();
  });

  it('paints nothing with the right mouse button', () => {
    const { result } = setup();
    const event = { clientX: 20, clientY: 30, pointerId: 1, button: 2, preventDefault: vi.fn() };
    act(() => result.current.pointerHandlers.onPointerDown(event));
    act(() => result.current.pointerHandlers.onPointerUp(event));
    expect(result.current.shapes).toEqual([]);
  });

  it('commits one rectangle on cancellation and paints a white box on a black natural-size canvas', () => {
    const { result, rerender, pointer } = setup({ tool: 'rect' });
    pointer('onPointerDown', 25, 35);
    pointer('onPointerMove', 15, 25);
    pointer('onPointerCancel', 15, 25);
    expect(result.current.shapes).toEqual([{ type: 'rect', x0: 30, y0: 30, x1: 10, y1: 10 }]);

    const fills = [];
    const context = {
      fillRect(...rect) {
        fills.push({ color: this.fillStyle, rect });
      },
    };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
    try {
      const mask = result.current.renderMask();
      expect([mask.width, mask.height]).toEqual([100, 80]);
      expect(fills).toEqual([
        { color: '#000000', rect: [0, 0, 100, 80] },
        { color: '#ffffff', rect: [10, 10, 20, 20] },
      ]);
      rerender({ dims: null });
      expect(result.current.renderMask()).toBeNull();
    } finally {
      getContext.mockRestore();
    }
  });

  it('undoes the latest shape and clears committed shapes', () => {
    const { result, pointer } = setup();
    expect(result.current.renderMask()).toBeNull();
    pointer('onPointerDown', 20, 30);
    pointer('onPointerUp', 20, 30);
    pointer('onPointerDown', 25, 35);
    pointer('onPointerUp', 25, 35);
    act(() => result.current.undo());

    expect(result.current.shapes).toEqual([{ type: 'brush', size: 12, points: [{ x: 20, y: 20 }] }]);
    act(() => result.current.clear());
    expect(result.current.renderMask()).toBeNull();
  });

  it('lets a point tool consume pointer-down without capturing a pointer or starting a shape', () => {
    const onPointAt = vi.fn().mockReturnValue(true);
    const { result, canvas, pointer } = setup({ onPointAt });
    pointer('onPointerDown', 20, 30);
    pointer('onPointerMove', 30, 40);
    pointer('onPointerUp', 30, 40);

    expect(onPointAt).toHaveBeenCalledWith(20, 20);
    expect(canvas.setPointerCapture).not.toHaveBeenCalled();
    expect(result.current.inProgress).toBeNull();
    expect(result.current.shapes).toEqual([]);
  });
});
