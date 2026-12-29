import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import FilmChapters from './FilmChapters.jsx';
import { filmScript } from '../../lib/filmScript.js';

const copy = vi.hoisted(() => vi.fn());
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: copy }));

const chapter = (id, seconds) => `[[CHAPTER ${id} | ${id[0].toUpperCase()}${id.slice(1)}]]\n[[SHOT ${id}1 ${seconds}s | wide]]\nAction.\n`;
const show = (body, revision = null, cuts = []) => render(<MemoryRouter><FilmChapters workId="w" workTitle="Harbor" body={body} plan={filmScript(body)}
  revision={revision} cuts={cuts} updateCuts={vi.fn()} onChange={vi.fn()} onJump={vi.fn()} /></MemoryRouter>);

beforeEach(() => { copy.mockReset(); });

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
    const cuts = Array.from({ length: count }, (_, index) => ({ projectId: `cut-${count - index}`, name: `Cut ${count - index}`, createdAt: '2026-01-02T10:00:00.000Z' }));
    show(chapter('arrival', 12), null, cuts);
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

  it('distinguishes a missing cut size from a known mismatch and keeps an old widescreen MP4 out of Publish', () => {
    const wide = { width: 1920, height: 1080 };
    const source = { contentHash: 'same', createdAt: '2026-01-02T10:00:00.000Z' };
    show(chapter('arrival', 12), { contentHash: 'same', finishing: { frame: { aspect: '4:3', height: 1080 } } }, [
      { ...source, projectId: 'cut-a', name: 'Legacy', lastRender: { historyId: 'wide', filename: 'wide.mp4', canvas: wide } },
      { ...source, projectId: 'cut-b', name: 'Wide', canvas: wide },
    ]);
    expect(screen.getByText(/Cut · Unknown size/)).toBeInTheDocument();
    expect(screen.getByText('MP4 · 16:9 · 1920×1080')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update Legacy' })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Publish Legacy' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render Wide at previous size' })).toHaveTextContent('Render previous size');
  });

  it('has no button for three cuts', () => {
    withCuts(3);
    expect(listed()).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^Show all/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/when wipes were preview-only/)).not.toBeInTheDocument();
  });

  it('labels the previous framing even if the cut has the right dimensions', () => {
    const canvas = { width: 1440, height: 1080 };
    const source = { contentHash: 'same', canvas, createdAt: '2026-01-02T10:00:00.000Z' };
    show(chapter('arrival', 12), { contentHash: 'same', finishing: { frame: { aspect: '4:3', height: 1080, fit: 'crop' } } }, [
      { ...source, projectId: 'cut-a', name: 'Window', lastRender: { historyId: 'h', filename: 'fit.mp4', canvas } },
      { ...source, projectId: 'cut-b', name: 'Station' },
    ]);
    expect(screen.getByRole('link', { name: 'Open older render of Window' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render previous cut of Station' })).toHaveTextContent('Render previous cut');
    expect(screen.getByRole('button', { name: 'Update Window' })).toBeEnabled();
  });

  it('explains how to keep timeline edits when an older cut can lack wipes despite matching revisions', () => {
    const cuts = [{ projectId: 'cut-1', name: 'Cut one', contentHash: 'same', finishingRevision: 'f1', createdAt: '2026-01-02T10:00:00.000Z' }];
    const finishing = { revision: 'f1', shots: { arrival1: { wipeOut: { style: 'iris' } } } };
    show([chapter('arrival', 12), chapter('storm', 5)].join('\n'), { contentHash: 'same', finishing }, cuts);
    expect(screen.getByText(/when wipes were preview-only/)).toHaveTextContent(/Prepare a new cut.*edits stay in the original cut/);
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
  });
});
