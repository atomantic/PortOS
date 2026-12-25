import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import LightboxPromptSection from './LightboxPromptSection.jsx';

const A = { key: 'image:a.png', prompt: 'saved a' };
const B = { key: 'image:b.png', prompt: 'saved b' };
const field = () => screen.getByLabelText('Prompt');

it('keeps an edited prompt through Next, Previous and closing, until it is saved', async () => {
  const save = vi.fn().mockResolvedValue({});
  const { rerender, unmount } = render(<LightboxPromptSection item={A} onPromptChange={save} />);
  fireEvent.change(field(), { target: { value: 'rewritten a' } });
  expect(screen.getByText('Not saved')).toBeInTheDocument();

  rerender(<LightboxPromptSection item={B} onPromptChange={save} />);
  expect(field()).toHaveValue('saved b');
  expect(screen.queryByText('Not saved')).toBeNull();
  rerender(<LightboxPromptSection item={A} onPromptChange={save} />);
  expect(field()).toHaveValue('rewritten a');

  unmount();
  const reopened = render(<LightboxPromptSection item={A} onPromptChange={save} />);
  expect(field()).toHaveValue('rewritten a');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save prompt' })); });
  expect(save).toHaveBeenCalledExactlyOnceWith(A, 'rewritten a');
  reopened.unmount();

  // Saved, so the server's text counts again.
  render(<LightboxPromptSection item={{ ...A, prompt: 'changed elsewhere' }} onPromptChange={save} />);
  expect(field()).toHaveValue('changed elsewhere');
});

it('keeps an uploaded video title visible across compact hydration, editable prompt, and read-only copy', () => {
  const upload = { key: 'video:up-1', prompt: '(no prompt)', title: 'beach_wave.mp4' };
  const copy = vi.fn();
  const { rerender } = render(<LightboxPromptSection item={{ ...upload, compact: true }} copy={copy} />);
  expect(screen.getByText('beach_wave.mp4')).toBeInTheDocument();
  expect(screen.queryByText('(no prompt)')).toBeNull();

  // Once hydrated with onPromptChange, the title stays visible and the prompt editor stays empty.
  rerender(<LightboxPromptSection item={upload} onPromptChange={vi.fn()} copy={copy} />);
  expect(screen.getByText('beach_wave.mp4')).toBeInTheDocument();
  expect(field()).toHaveValue('');
  fireEvent.click(screen.getByRole('button', { name: 'Copy title' }));
  expect(copy).toHaveBeenCalledWith('beach_wave.mp4', 'Title');

  // Read-only mode shows and copies the title instead of the "(no prompt)" sentinel.
  copy.mockClear();
  rerender(<LightboxPromptSection item={upload} copy={copy} />);
  expect(screen.getByText('beach_wave.mp4')).toBeInTheDocument();
  expect(screen.queryByText('(no prompt)')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Copy title' }));
  expect(copy).toHaveBeenCalledWith('beach_wave.mp4', 'Title');
});
