import { expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import CodeAnimationTransport from './CodeAnimationTransport.jsx';

const preview = { ready: true, sessionId: 'session', seek: () => {}, captureFrame: () => null };

it('reports soundtrack load errors and clears the notice when a replacement loads', () => {
  const { container, rerender } = render(<CodeAnimationTransport preview={preview} duration={5} audioUrl="/api/uploads/broken.wav" />);
  fireEvent.error(container.querySelector('audio'));
  expect(screen.getByRole('alert').textContent).toBe('Soundtrack could not be loaded');
  rerender(<CodeAnimationTransport preview={preview} duration={5} audioUrl="/api/uploads/replacement.wav" />);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.error(container.querySelector('audio'));
  fireEvent.canPlay(container.querySelector('audio'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the Mute button name and reports the state through aria-pressed', () => {
  localStorage.clear();
  render(<CodeAnimationTransport preview={preview} duration={5} audioUrl="/api/uploads/example.wav" />);
  const mute = screen.getByRole('button', { name: 'Mute' });
  expect(mute).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(mute);
  expect(screen.getByRole('button', { name: 'Mute' })).toHaveAttribute('aria-pressed', 'true');
});
