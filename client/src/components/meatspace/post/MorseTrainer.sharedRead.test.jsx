import { it, expect, vi, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import MorseTrainer from './MorseTrainer';

afterEach(() => vi.unstubAllGlobals());

it('reads Morse progress once for the trainer and its progress panel', async () => {
  const urls = [];
  vi.stubGlobal('fetch', vi.fn((url) => {
    urls.push(url);
    return new Promise(() => {});
  }));
  render(<MemoryRouter><MorseTrainer /></MemoryRouter>);
  const reads = () => urls.filter((url) => url.startsWith('/api/meatspace/post/morse/progress'));
  await waitFor(() => expect(reads().length).toBeGreaterThan(0));
  expect(reads()).toEqual(['/api/meatspace/post/morse/progress?days=30']);
});
