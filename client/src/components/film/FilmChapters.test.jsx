import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import FilmChapters from './FilmChapters.jsx';
import { filmScript } from '../../lib/filmScript.js';

const copy = vi.hoisted(() => vi.fn());
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: copy }));
const cuts = vi.hoisted(() => ({ list: [] }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: cuts.list, updateData: vi.fn() }) }));

const chapter = (id, seconds) => `[[CHAPTER ${id} | ${id[0].toUpperCase()}${id.slice(1)}]]\n[[SHOT ${id}1 ${seconds}s | wide]]\nAction.\n`;
const show = (body, revision = null) => render(<MemoryRouter><FilmChapters workId="w" workTitle="Harbor" body={body} plan={filmScript(body)}
  revision={revision} onChange={vi.fn()} onJump={vi.fn()} /></MemoryRouter>);

beforeEach(() => { copy.mockReset(); cuts.list = []; });

describe('Copy chapter times', () => {
  it('puts the 0:00 Title lines YouTube accepts on the clipboard', () => {
    show([chapter('arrival', 12), chapter('storm', 75), chapter('home', 20)].join('\n'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy chapter times' }));
    expect(copy).toHaveBeenCalledWith('0:00 Arrival\n0:12 Storm\n1:27 Home', 'Chapter times copied');
  });

  it('is disabled with the reason when fewer than three chapters qualify', () => {
    show([chapter('arrival', 12), chapter('storm', 75)].join('\n'));
    const button = screen.getByRole('button', { name: 'Copy chapter times' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/at least 3 chapters/);
  });
});

describe('Cuts of this film', () => {
  const withCuts = (count) => {
    cuts.list = Array.from({ length: count }, (_, index) => ({ projectId: `cut-${count - index}`, name: `Cut ${count - index}`, createdAt: '2026-01-02T10:00:00.000Z' }));
    show(chapter('arrival', 12));
  };
  const listed = () => screen.getAllByRole('link', { name: /^Open Cut/ }).map((link) => link.getAttribute('aria-label'));

  it('shows the three newest cuts and the others on request', () => {
    withCuts(5);
    expect(listed()).toEqual(['Open Cut 5', 'Open Cut 4', 'Open Cut 3']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 5 cuts' }));
    expect(listed()).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show only the newest cuts' }));
    expect(listed()).toHaveLength(3);
  });

  it('has no button for three cuts', () => {
    withCuts(3);
    expect(listed()).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^Show all/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/when wipes were preview-only/)).not.toBeInTheDocument();
  });

  it('explains how to keep timeline edits when an older cut can lack wipes despite matching revisions', () => {
    cuts.list = [{ projectId: 'cut-1', name: 'Cut one', contentHash: 'same', finishingRevision: 'f1', createdAt: '2026-01-02T10:00:00.000Z' }];
    const finishing = { revision: 'f1', shots: { arrival1: { wipeOut: { style: 'iris' } } } };
    show([chapter('arrival', 12), chapter('storm', 5)].join('\n'), { contentHash: 'same', finishing });
    expect(screen.getByText(/when wipes were preview-only/)).toHaveTextContent(/Prepare a new cut.*edits stay in the original cut/);
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
  });
});
