import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({ getMemoryItems: vi.fn(), createMemoryItem: vi.fn(), updateMemoryItem: vi.fn() }));
const { features } = vi.hoisted(() => ({ features: { current: [] } }));
vi.mock('../../../hooks/useInstanceFeatures.js', () => ({ useInstanceFeatures: () => ({ features: features.current }) }));

import { createMemoryItem, getMemoryItems, updateMemoryItem } from '../../../services/apiMeatspace.js';
import MemorizeLyrics from './MemorizeLyrics.jsx';

const LYRICS = '[verse]\nPaper boats go home\nRain on the slate\n\n[chorus]\nHold the rope';
const saved = (lines = ['Paper boats go home', 'Rain on the slate', 'Hold the rope']) => ({
  id: 'item-1', trackId: 'track-1', content: { lines: lines.map(text => ({ text })), chunks: [{ id: 'chunk-1' }, { id: 'chunk-2' }] },
});
const page = (lyrics) => (
  <MemoryRouter initialEntries={['/music/generate/lyrics?trackId=track-1']}>
    <MemorizeLyrics trackId="track-1" title="Example song" lyrics={lyrics} />
  </MemoryRouter>
);
const practiceLink = () => screen.findByRole('link', { name: 'Practice these lyrics' });

beforeEach(() => {
  vi.resetAllMocks();
  features.current = [{ id: 'post', enabled: true }];
  getMemoryItems.mockResolvedValue([]);
});

describe('MemorizeLyrics', () => {
  it('adds the sung lines once, then opens the item', async () => {
    createMemoryItem.mockResolvedValue(saved());
    render(page(LYRICS));
    fireEvent.click(await screen.findByRole('button', { name: 'Memorize these lyrics' }));
    expect(await practiceLink()).toHaveAttribute('href', '/post/memory/item-1');
    expect(createMemoryItem).toHaveBeenCalledWith({
      type: 'song', trackId: 'track-1', title: 'Example song',
      lines: ['', 'Paper boats go home', 'Rain on the slate', '', 'Hold the rope'],
    }, { silent: true });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Added to Brain Training in 2 sections.');
    expect(screen.getByRole('status')).toHaveFocus();
  });

  it('offers an update only while the sung words differ', async () => {
    getMemoryItems.mockResolvedValue([{ id: 'other', content: {} }, saved()]);
    updateMemoryItem.mockResolvedValue(saved(['Paper boats go home', 'Snow on the slate', 'Hold the rope']));
    const { rerender } = render(page(`${LYRICS}\n[outro]`));
    await practiceLink();
    expect(screen.queryByRole('button')).toBeNull();

    rerender(page(LYRICS.replace('Rain', 'Snow')));
    fireEvent.click(screen.getByRole('button', { name: 'Update from track' }));
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
    expect(updateMemoryItem.mock.calls[0][0]).toBe('item-1');
    expect(updateMemoryItem.mock.calls[0][1].lines).toContain('Snow on the slate');
  });

  it('keeps the button and says why when saving fails', async () => {
    createMemoryItem.mockRejectedValue(new Error('Disk full'));
    render(page(LYRICS));
    fireEvent.click(await screen.findByRole('button', { name: 'Memorize these lyrics' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk full');
    expect(screen.getByRole('button', { name: 'Memorize these lyrics' })).toBeEnabled();
  });

  it('offers the general drill for an instrumental, and nothing with POST off', async () => {
    const { unmount } = render(page('[intro]\n[instrumental]'));
    const drill = await screen.findByRole('link', { name: 'Do a one-minute drill' });
    expect(new URL(drill.href).searchParams.get('returnTo')).toBe('/music/generate/lyrics?trackId=track-1');
    unmount();
    features.current = [{ id: 'post', enabled: false }];
    const { container } = render(page(LYRICS));
    expect(container).toBeEmptyDOMElement();
  });
});
