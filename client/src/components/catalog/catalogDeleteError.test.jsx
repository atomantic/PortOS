import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { describe, expect, it, vi } from 'vitest';
import toast from '../ui/Toast';
import { showCatalogDeleteError } from './catalogDeleteError';

vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), dismiss: vi.fn() } }));

describe('showCatalogDeleteError', () => {
  it('links each record the server named as still using the item', () => {
    showCatalogDeleteError(Object.assign(new Error('Used by storyboard "Example board".'), { context: { holders: [
      { refKind: 'storyboard', refId: 'board-1', refName: 'Example board' },
      { refKind: 'creative-commission', refId: 'commission-1', refName: 'Example commission' },
      { refKind: 'world-project', refId: 'world-1', refName: 'Example world' },
    ] } }));
    const [content, options] = toast.error.mock.calls.at(-1);
    render(<MemoryRouter>{content({ id: 'toast-1' })}</MemoryRouter>);
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/storyboards/board-1', '/creative-commission/commission-1', '/world-builder/world-1']);
    expect(options.copyText).toBe('Used by storyboard "Example board".');
  });

  it('shows a plain message when no record is named', () => {
    showCatalogDeleteError(new Error('nope'));
    expect(toast.error).toHaveBeenLastCalledWith('nope');
  });
});
