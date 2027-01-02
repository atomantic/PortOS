import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from '../../lib/router/index.js';
import FilmChapters from './FilmChapters.jsx';
import { filmScript } from '../../lib/filmScript.js';

const copy = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiSystem.js', async original => ({ ...await original(), getSettings: vi.fn(async () => ({})) }));
const keep = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiImageVideo.js', async importOriginal => ({ ...await importOriginal(), keepTimelineRender: keep }));
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: copy }));

const chapter = (id, seconds) => `[[CHAPTER ${id} | ${id[0].toUpperCase()}${id.slice(1)}]]\n[[SHOT ${id}1 ${seconds}s | wide]]\nAction.\n`;
const show = (body, revision = null, cuts = []) => render(<MemoryRouter><FilmChapters workId="w" workTitle="Harbor" body={body} plan={filmScript(body)}
  revision={revision} cuts={cuts} updateCuts={vi.fn()} onChange={vi.fn()} onJump={vi.fn()} /></MemoryRouter>);

beforeEach(() => { copy.mockReset(); keep.mockReset(); });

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
    show(chapter('arrival', 12), { contentHash: 'now' }, cuts.map((item, i) => ({ ...item, contentHash: i === 3 ? 'now' : 'then' })));
  };
  const listed = () => screen.queryAllByRole('link', { name: /^Open separate timeline for Cut/ }).filter(link => !link.closest('details') || link.closest('details').open).map((link) => link.getAttribute('aria-label'));

  it('offers advanced retention review for a current managed Film render', () => {
    const canvas = { width: 1920, height: 1080 };
    show(chapter('arrival', 12), { contentHash: 'now' }, [{ projectId: 'cut', name: 'Cut', managed: true, contentHash: 'now', canvas,
      lastRender: { historyId: 'current', canvas, filename: 'current.mp4' } }]);
    expect(screen.getByText('Advanced · Review earlier Film renders')).toBeVisible();
    expect(screen.queryByText('Checking earlier Film renders…')).not.toBeInTheDocument();
  });

  it('finds the matching full film beyond the newest three and keeps history available', () => {
    withCuts(5);
    expect(listed()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (4)' }));
    expect(listed()).toEqual(['Open separate timeline for Cut 5', 'Open separate timeline for Cut 4', 'Open separate timeline for Cut 3', 'Open separate timeline for Cut 1']);
    fireEvent.click(screen.getByRole('button', { name: 'Hide other cuts' }));
    expect(listed()).toEqual([]);
    const advanced = screen.getByText('Advanced · Separate timeline and export');
    advanced.closest('details').open = true;
    expect(screen.getByRole('link', { name: 'Open separate timeline for Cut 2' })).toHaveAttribute('href', '/media/timeline/cut-2');
    expect(screen.getByText(/legacy, independent editing surface/)).toBeInTheDocument();
  });

  it('distinguishes a missing cut size from a known mismatch and keeps an old widescreen MP4 out of Publish', () => {
    const wide = { width: 1920, height: 1080 };
    const source = { contentHash: 'same', createdAt: '2026-01-02T10:00:00.000Z' };
    show(chapter('arrival', 12), { contentHash: 'same', finishing: { frame: { aspect: '4:3', height: 1080 } } }, [
      { ...source, projectId: 'cut-a', name: 'Legacy', lastRender: { historyId: 'wide', filename: 'wide.mp4', canvas: wide } },
      { ...source, projectId: 'cut-b', name: 'Wide', canvas: wide },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (2)' }));
    expect(screen.getByText(/Cut · Unknown size/)).toBeInTheDocument();
    expect(screen.getByText('Older MP4 · 16:9 · 1920×1080')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update Legacy' })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Publish Legacy' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render Wide at previous size' })).toHaveTextContent('Render previous size');
  });

  it('keeps unmatched cuts collapsed even for a short history', () => {
    withCuts(3);
    expect(screen.queryByRole('link', { name: /^Open separate timeline for Cut/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other cuts (3)' })).toBeEnabled();
    expect(screen.queryByText(/when wipes were preview-only/)).not.toBeInTheDocument();
  });

  it('labels the previous framing even if the cut has the right dimensions', () => {
    const canvas = { width: 1440, height: 1080 };
    const source = { contentHash: 'same', canvas, createdAt: '2026-01-02T10:00:00.000Z' };
    show(chapter('arrival', 12), { contentHash: 'same', finishing: { frame: { aspect: '4:3', height: 1080, fit: 'crop' } } }, [
      { ...source, projectId: 'cut-a', name: 'Window', lastRender: { historyId: 'h', filename: 'fit.mp4', canvas } },
      { ...source, projectId: 'cut-b', name: 'Station' },
    ]);
    expect(screen.getByText(/Changes since the last full cut · unverified crop/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (2)' }));
    expect(screen.getByRole('link', { name: 'Open older render of Window' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render previous cut of Station' })).toHaveTextContent('Render previous cut');
    expect(screen.getByRole('button', { name: 'Update Window' })).toBeEnabled();
  });

  it('explains how to keep timeline edits when an older cut can lack wipes despite matching revisions', () => {
    const cuts = [{ projectId: 'cut-1', name: 'Cut one', contentHash: 'same', finishingRevision: 'f1', createdAt: '2026-01-02T10:00:00.000Z' }];
    const finishing = { revision: 'f1', shots: { arrival1: { wipeOut: { style: 'iris' } } } };
    show([chapter('arrival', 12), chapter('storm', 5)].join('\n'), { contentHash: 'same', finishing }, cuts);
    expect(screen.getByText(/when wipes were preview-only/)).toHaveTextContent(/Prepare a new cut.*edits stay in the original cut/);
    expect(screen.queryByText(/Earlier edit/)).not.toBeInTheDocument();
  });
});

it('does not offer new render pins, and exposes existing pins only in advanced retention cleanup', async () => {
  const body = chapter('arrival', 12);
  const initial = [{ projectId: 'cut-keep', name: 'Full film', managed: true, contentHash: 'same',
    createdAt: '2026-01-02T10:00:00.000Z', kept: true, keptMasters: [{ id: 'render-old', at: '2026-01-01T10:00:00.000Z' }],
    lastRender: { historyId: 'render-1', filename: 'render-1.mp4', canvas: { width: 1920, height: 1080 } } }];
  function Harness() {
    const [cuts, updateCuts] = useState(initial);
    return <MemoryRouter><FilmChapters workId="w" workTitle="Example" body={body} plan={filmScript(body)}
      revision={{ contentHash: 'same' }} cuts={cuts} updateCuts={updateCuts} onChange={vi.fn()} onJump={vi.fn()} /></MemoryRouter>;
  }
  render(<Harness />);
  expect(screen.queryByRole('button', { name: 'Keep this render' })).not.toBeInTheDocument();
  const separate = screen.getByRole('link', { name: 'Open separate timeline for Full film' });
  expect(separate.closest('details').open).toBe(false);
  const advanced = screen.getByText('Advanced · Existing kept renders (2)').closest('details');
  expect(advanced.open).toBe(false);
  expect(keep).not.toHaveBeenCalled();
  advanced.open = true;
  expect(advanced).toHaveTextContent(/does not delete the file now or change the Film/);
  const pins = screen.getAllByRole('button', { name: 'Remove keep pin' });
  expect(pins).toHaveLength(2);
  keep.mockResolvedValueOnce({ kept: false });
  fireEvent.click(pins[0]);
  await waitFor(() => expect(keep).toHaveBeenCalledWith('cut-keep', 'render-1', false));
  expect(await screen.findByText('Advanced · Existing kept renders (1)')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Open render of Full film' })).toBeInTheDocument();
  keep.mockResolvedValueOnce({ kept: false });
  fireEvent.click(screen.getByRole('button', { name: 'Remove keep pin' }));
  await waitFor(() => expect(keep).toHaveBeenLastCalledWith('cut-keep', 'render-old', false));
  expect(screen.queryByText(/Advanced · Existing kept renders/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Keep this render' })).not.toBeInTheDocument();
});
