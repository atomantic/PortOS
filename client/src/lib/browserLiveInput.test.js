import { describe, expect, it, vi } from 'vitest';
import { createInputQueue, picturePoint, textInput } from './browserLiveInput.js';

describe('picturePoint', () => {
  const page = { width: 1280, height: 800, top: 0 };
  const at = (clientX, clientY, box, options, shown = page) => picturePoint({ clientX, clientY }, box, shown, options);

  it.each([
    ['phone width', { left: 8, top: 120, width: 320, height: 200 }, [168, 220]],
    ['desktop width', { left: 200, top: 100, width: 1280, height: 800 }, [840, 500]],
    ['bars at the sides', { left: 0, top: 0, width: 1000, height: 400 }, [500, 200]],
    ['bars above and below', { left: 0, top: 0, width: 640, height: 900 }, [320, 450]],
  ])('finds the middle and the corner of the picture at %s', (_label, box, middle) => {
    expect(at(...middle, box)).toEqual({ x: 640, y: 400 });
    const scale = Math.min(box.width / 1280, box.height / 800);
    const corner = at(middle[0] - 640 * scale, middle[1] - 400 * scale, box);
    expect(corner.x).toBeCloseTo(0);
    expect(corner.y).toBeCloseTo(0);
  });

  it('takes no press in the bars, but keeps a drag that leaves the picture at its edge', () => {
    const box = { left: 0, top: 0, width: 1000, height: 400 };
    expect(at(100, 200, box)).toBeNull();
    expect(at(100, 900, box, { clamp: true })).toEqual({ x: 0, y: 799 });
  });

  it('leaves out browser chrome above the page, and a picture without a size', () => {
    const shown = { width: 400, height: 800, top: 50 };
    const box = { left: 0, top: 0, width: 400, height: 800 };
    expect(at(10, 60, box, {}, shown)).toEqual({ x: 10, y: 10 });
    expect(at(10, 20, box, {}, shown)).toBeNull();
    expect(at(10, 20, { left: 0, top: 0, width: 0, height: 0 })).toBeNull();
  });
});

describe('createInputQueue', () => {
  const move = (x) => ({ type: 'move', x });
  const sent = (emit) => emit.mock.calls.map(([{ seq, events }]) => [seq, events]);

  it('keeps one batch on its way and merges moves and scrolls meanwhile, but no press or release', () => {
    const emit = vi.fn();
    const queue = createInputQueue(emit);
    queue.push([move(1)]);
    queue.push([move(2), move(3), { type: 'down' }, move(4), move(5), { type: 'up' }]);
    queue.push([{ type: 'wheel', dx: 0, dy: 10, modifiers: 0 }, { type: 'wheel', dx: 1, dy: 20, modifiers: 0 }]);
    queue.push([{ type: 'keydown', code: 'KeyA' }, { type: 'keydown', code: 'KeyA' }, { type: 'keyup', code: 'KeyA' }]);
    expect(sent(emit)).toEqual([[1, [move(1)]]]);
    queue.done(7);
    expect(emit).toHaveBeenCalledTimes(1);
    queue.done(1);
    expect(sent(emit)[1]).toEqual([2, [
      move(3), { type: 'down' }, move(5), { type: 'up' }, { type: 'wheel', dx: 1, dy: 30, modifiers: 0 },
      { type: 'keydown', code: 'KeyA' }, { type: 'keyup', code: 'KeyA' },
    ]]);
  });

  it('drops waiting moves first when the connection falls behind, and splits what remains', () => {
    const emit = vi.fn();
    const queue = createInputQueue(emit);
    queue.push([move(0)]);
    for (let i = 0; i < 50; i += 1) queue.push([move(i), { type: 'down', i }, { type: 'up', i }]);
    for (let seq = 1; seq <= 4; seq += 1) queue.done(seq);
    const batches = sent(emit).slice(1).map(([, events]) => events);
    expect(batches.every((events) => events.length <= 64)).toBe(true);
    expect(batches.flat().filter(({ type }) => type !== 'move').map(({ type, i }) => `${type}${i}`))
      .toEqual(Array.from({ length: 50 }, (_, i) => [`down${i}`, `up${i}`]).flat());
  });
});

it('splits long text without breaking a character', () => {
  const text = 'a' + '😀'.repeat(12_000);
  const parts = textInput(text).map((event) => event.text);
  expect(parts.join('')).toBe(text);
  expect(parts.every((part) => part.length <= 10_000 && part.isWellFormed())).toBe(true);
  expect(textInput('')).toEqual([]);
});
