import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import AnnotationCanvas from './AnnotationCanvas';

it('draws with the main button only, so opening the context menu leaves no dot', () => {
  const onStrokesChange = vi.fn();
  render(<AnnotationCanvas strokes={[]} tool={{ mode: 'draw', color: '#000000', size: 4 }} onStrokesChange={onStrokesChange} />);
  const canvas = screen.getByRole('img');
  const press = (button) => {
    fireEvent.pointerDown(canvas, { pointerId: 1, button });
    fireEvent.pointerUp(canvas, { pointerId: 1, button });
  };
  press(2);
  expect(onStrokesChange).not.toHaveBeenCalled();
  press(0);
  expect(onStrokesChange).toHaveBeenCalledOnce();
});
