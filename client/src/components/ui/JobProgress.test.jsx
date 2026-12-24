import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import JobProgress, { stageWords } from './JobProgress.jsx';

it.each([
  ['Downloading… 45% (12.3MB)', 'Downloading…'],
  ['Downloading model.safetensors: 1.2 GB / 4.8 GB', 'Downloading model.safetensors'],
  ['Rendering frame 12 of 240', 'Rendering frame'],
  ['Encoding 12/240 (5%)', 'Encoding'],
  ['Separating vocals', 'Separating vocals'],
  ['Upscaling to 4K with x264', 'Upscaling to 4K with x264'],
])('keeps the words of "%s"', (message, words) => {
  expect(stageWords(message)).toBe(words);
});

it('shows a message with numbers as written and announces only its stage', () => {
  const { rerender } = render(<JobProgress label="Downloading 45%" onCancel={() => {}} />);
  const region = screen.getByRole('status');
  expect(region).toHaveTextContent(/^Downloading$/);
  expect(screen.getByText('Downloading 45%')).toBeVisible();
  expect(region).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('progressbar')).toBeNull();
  rerender(<JobProgress label="Downloading" percent={46.4} barLabel="Model download" />);
  expect(screen.getByRole('progressbar', { name: 'Model download' })).toHaveAttribute('aria-valuenow', '46');
  expect(screen.getByText('46%')).toBeVisible();
});
