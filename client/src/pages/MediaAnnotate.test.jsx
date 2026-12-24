import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider, Routes, Route, Link } from '../lib/router/index.js';
import MediaAnnotate from './MediaAnnotate';
import { awaitEnabled } from '../test/enabledBarrier.js';
import { formatDateTime } from '../lib/formatters.js';

// Re-render (issue #2036 phase 2) is the focus: annotate an image, then feed the
// flattened markup back through img2img. The canvas itself is exercised by
// sketchCanvas.test.js — here it's stubbed to report dimensions
// and expose a flattened-PNG export so the page's re-render wiring can run.
vi.mock('../components/media/AnnotationCanvas', async () => {
  const React = await import('react');
  return {
    default: function StubCanvas({ onImageLoad, onImageError, onStrokesChange, imageSrc, blankWidth, blankHeight, fit, ref }) {
      React.useImperativeHandle(ref, () => ({ exportPng: () => 'data:image/png;base64,QQ==' }), []);
      // A cached <img> and a blank canvas both report before the page's own effects run.
      React.useEffect(() => {
        onImageLoad?.(imageSrc ? { w: 100, h: 80 } : { w: blankWidth, h: blankHeight });
      }, [onImageLoad, imageSrc, blankWidth, blankHeight]);
      return (
        <div data-testid="stub-canvas" data-fit={fit}>
          <button type="button" onClick={() => onStrokesChange?.([{ mode: 'draw', color: '#000000', size: 2, points: [{ x: 0, y: 0 }] }])}>stub-draw</button>
          <button type="button" onClick={() => onImageError?.()}>stub-image-error</button>
        </div>
      );
    },
  };
});

const getMediaSketch = vi.fn();
const listMediaSketches = vi.fn();
const saveMediaSketch = vi.fn();
const getRegenAvailability = vi.fn();
const rerenderWithAnnotations = vi.fn();
const previewRegenerate = vi.fn();

vi.mock('../services/apiImageVideo.js', () => ({
  getMediaSketch: (...a) => getMediaSketch(...a),
  listMediaSketches: (...a) => listMediaSketches(...a),
  saveMediaSketch: (...a) => saveMediaSketch(...a),
  getRegenAvailability: (...a) => getRegenAvailability(...a),
  rerenderWithAnnotations: (...a) => rerenderWithAnnotations(...a),
  previewRegenerate: (...a) => previewRegenerate(...a),
}));

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('../components/ui/Toast', () => ({
  default: { success: (...a) => toastSuccess(...a), error: (...a) => toastError(...a) },
}));

const navigate = vi.fn();
vi.mock('../lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useNavigate: () => navigate };
});

// Mounted the way main.jsx mounts the app, so the unsaved-drawing guard
// (`useBlocker`) runs as in production.
function MemoryRouter({ initialEntries, children }) {
  const [router] = useState(() => createMemoryRouter([{ path: '*', element: children }], { initialEntries }));
  return <RouterProvider router={router} />;
}

const renderPage = async (search = '') => {
  const result = render(
    <MemoryRouter initialEntries={[`/media/annotate/image:foo.png${search}`]}>
      <Routes>
        <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
};

describe('MediaAnnotate re-render with annotations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMediaSketch.mockResolvedValue({ sketch: { strokes: [{ mode: 'draw', color: '#ef4444', size: 4, points: [{ x: 1, y: 2 }] }] } });
    getRegenAvailability.mockResolvedValue({ available: true, modelId: 'flux-dev', strengthMin: 0.02, strengthMax: 0.6, strengthDefault: 0.25 });
    saveMediaSketch.mockResolvedValue({ sketch: {} });
    rerenderWithAnnotations.mockResolvedValue({ jobId: 'job-1', position: 1, status: 'queued' });
  });

  it('saves the annotation and enqueues an img2img re-render, naming the local model', async () => {
    await renderPage();

    // The button enables once the canvas reports dims AND saved strokes load.
    const btn = await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations'));
    fireEvent.click(btn);

    // Provider/model is visible before any AI call (no cold-bootstrap).
    expect(await screen.findByText('flux-dev')).toBeInTheDocument();

    // Confirm → persist annotation (flattened PNG) then enqueue the re-render.
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Re-render' }));

    await waitFor(() => expect(rerenderWithAnnotations).toHaveBeenCalledTimes(1));
    expect(saveMediaSketch).toHaveBeenCalledWith(
      'image:foo.png',
      expect.objectContaining({ width: 100, height: 80, png: 'data:image/png;base64,QQ==' }),
      { silent: true },
    );
    expect(rerenderWithAnnotations).toHaveBeenCalledWith('foo.png', { strength: 0.5, prompt: undefined });
    expect(toastSuccess).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/media/history');
  });

  it('keeps the typed prompt when the dialog is closed and opened again', async () => {
    await renderPage();
    const open = await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations'));
    fireEvent.click(open);
    fireEvent.change(await screen.findByLabelText(/Prompt/), { target: { value: 'a longer pier' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(open);
    expect(screen.getByLabelText(/Prompt/)).toHaveValue('a longer pier');
    await act(async () => {});
  });

  it('names no missing model while the check runs or after it failed, and can check again', async () => {
    let fail;
    getRegenAvailability.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    await renderPage();
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations')));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Checking the local model…')).toBeInTheDocument();
    expect(dialog.queryByRole('link', { name: 'Set up a model' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Re-render' })).toBeDisabled();

    await act(async () => fail(new Error('503')));
    expect(dialog.getByRole('alert')).toHaveTextContent('Could not check the local model');
    expect(dialog.queryByRole('link', { name: 'Set up a model' })).toBeNull();
    getRegenAvailability.mockResolvedValueOnce({ available: true, modelId: 'flux-dev', strengthMin: 0.02, strengthMax: 0.4 });
    fireEvent.click(dialog.getByRole('button', { name: 'Retry' }));
    expect(await dialog.findByText('flux-dev')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Re-render' }));
    // The strength stays inside the bounds that arrived after the dialog opened.
    await waitFor(() => expect(rerenderWithAnnotations).toHaveBeenCalledWith('foo.png', { strength: 0.4, prompt: undefined }));
  });

  it.each([
    ['/media/history?q=pier', null],
    ['/films/f1/continuity', '/media/history'],
  ])('goes back to %s after a re-render', async (returnTo, historyLink) => {
    await renderPage(`?returnTo=${encodeURIComponent(returnTo)}`);
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations')));
    fireEvent.click(await awaitEnabled(() => within(screen.getByRole('dialog')).getByRole('button', { name: 'Re-render' })));
    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(returnTo));
    const message = toastSuccess.mock.lastCall[0];
    if (historyLink) {
      render(<MemoryRouter initialEntries={['/']}>{message({ id: 't' })}</MemoryRouter>);
      expect(screen.getByRole('link', { name: 'Media History' })).toHaveAttribute('href', historyLink);
    } else expect(message).toMatch(/Media History$/);
  });

  it('opens with the whole picture in view and can switch to the full width', async () => {
    await renderPage();
    const canvas = screen.getByTestId('stub-canvas');
    expect(canvas).toHaveAttribute('data-fit', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Full width' }));
    expect(screen.getByTestId('stub-canvas')).toBe(canvas);
    expect(canvas).toHaveAttribute('data-fit', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Fit' }));
    expect(canvas).toHaveAttribute('data-fit', 'true');
  });

  it('links to model setup when local re-rendering is unavailable', async () => {
    getRegenAvailability.mockResolvedValue({ available: false, reason: 'No local FLUX model.' });
    await renderPage();
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations')));
    expect(await screen.findByRole('link', { name: 'Set up a model' })).toHaveAttribute('href', '/models/media');
  });

  it('shows the carried source negative prompt for a typed prompt, as the server previews it', async () => {
    previewRegenerate.mockResolvedValue({
      sentPrompt: 'typed words',
      sentNegativePrompt: 'SOURCE NEGATIVE',
      promptAdditions: [{ id: 'source-negative-prompt', label: "Source image's negative prompt", text: 'SOURCE NEGATIVE' }],
    });
    await renderPage();
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations')));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /negative prompt/ })).toBeNull();

    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'typed words' } });
    const chip = await within(dialog).findByRole('button', { name: "+ Source image's negative prompt" }, { timeout: 2000 });
    expect(previewRegenerate).toHaveBeenCalledWith('foo.png', { prompt: 'typed words', annotated: true }, { silent: true });
    fireEvent.click(chip);
    expect(within(dialog).getByText('SOURCE NEGATIVE')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show full prompt' }));
    expect(within(dialog).getByText(/Negative prompt: SOURCE NEGATIVE/)).toBeInTheDocument();
  });

  it('disables re-render and surfaces the reason when local img2img is unavailable', async () => {
    getRegenAvailability.mockResolvedValue({ available: false, reason: 'No local FLUX runner installed.' });
    await renderPage();

    const btn = await awaitEnabled(() => screen.getByTitle('Re-render this image guided by your annotations'));
    fireEvent.click(btn);

    expect(await screen.findByText('No local FLUX runner installed.')).toBeInTheDocument();
    expect(screen.queryByText(/Renders locally via/)).toBeNull();
    // The confirm button in the modal is disabled when unavailable.
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Re-render' });
    expect(confirm).toBeDisabled();
    expect(rerenderWithAnnotations).not.toHaveBeenCalled();
  });
});

describe('MediaAnnotate blank-canvas sketch (phase 3)', () => {
  const renderBlank = (search = '') => render(
    <MemoryRouter initialEntries={[`/media/annotate/sketch:11111111-1111-1111-1111-111111111111${search}`]}>
      <Routes>
        <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
      </Routes>
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getMediaSketch.mockResolvedValue({ sketch: null });
    saveMediaSketch.mockResolvedValue({ sketch: {} });
  });

  it('renders a canvas with no Re-render button and saves under the sketch key', async () => {
    renderBlank();
    // The canvas mounts (stub reports dims) but Re-render (img2img) is absent —
    // a blank sketch has no source render to feed back.
    await screen.findByTestId('stub-canvas');
    expect(screen.queryByTitle('Re-render this image guided by your annotations')).toBeNull();
    // No img2img availability probe for a blank canvas.
    expect(getRegenAvailability).not.toHaveBeenCalled();

    const saveBtn = await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledTimes(1));
    expect(saveMediaSketch).toHaveBeenCalledWith(
      'sketch:11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ width: 1024, height: 1024 }),
      { silent: true },
    );
  });

  it.each([
    ['empty dimensions', '?w=&h=%20', 1024, 1024],
    ['explicit dimensions and rounding', '?w=640.6&h=360', 641, 360],
    ['numeric bounds', '?w=0&h=8192', 64, 4096],
    ['invalid dimensions', '?w=invalid&h=Infinity', 1024, 1024],
  ])('saves the canvas size for %s', async (_label, search, width, height) => {
    renderBlank(search);
    const saveBtn = await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      'sketch:11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ width, height }),
      { silent: true },
    ));
  });

  it('routes the back link to ?returnTo when provided', async () => {
    renderBlank('?returnTo=%2Fpipeline%2Fissues%2Fabc%2Fstoryboards');
    const back = await screen.findByRole('link', { name: 'Back' });
    expect(back).toHaveAttribute('href', '/pipeline/issues/abc/storyboards');
  });
});

describe('MediaAnnotate index', () => {
  const newer = { key: 'sketch:22222222-2222-2222-2222-222222222222', updatedAt: '2026-01-02T18:30:00.000Z', width: 640, height: 360 };
  const older = { key: 'sketch:11111111-1111-1111-1111-111111111111', updatedAt: '2026-01-01T17:00:00.000Z', width: 800, height: 600 };
  const renderIndex = () => render(
    <MemoryRouter initialEntries={['/media/annotate']}>
      <Routes>
        <Route path="/media/annotate" element={<MediaAnnotate />} />
        <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
      </Routes>
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getMediaSketch.mockResolvedValue({ sketch: { strokes: [{ mode: 'draw', color: '#ef4444', size: 4, points: [{ x: 1, y: 2 }] }] } });
    saveMediaSketch.mockResolvedValue({ sketch: {} });
    listMediaSketches.mockReset().mockResolvedValue({ items: [], total: 0, limit: 24, offset: 0 });
  });

  it('keeps the blank-canvas empty state after a successful empty read', async () => {
    renderIndex();
    expect(await screen.findByText('Nothing selected to annotate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Blank canvas' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'Recent sketches' })).toBeNull();
  });

  it('shows saved sketches, appends the next page, and opens a tile at its saved size', async () => {
    listMediaSketches
      .mockResolvedValueOnce({ items: [newer], total: 2, limit: 1, offset: 0 })
      .mockResolvedValueOnce({ items: [older], total: 2, limit: 1, offset: 1 });
    renderIndex();

    const recent = screen.getByRole('region', { name: 'Recent sketches' });
    const newerLink = await within(recent).findByRole('link', { name: `Open sketch saved ${formatDateTime(newer.updatedAt)}` });
    expect(newerLink.querySelector('img')).toHaveAttribute('src',
      `/api/media/sketches/${encodeURIComponent(newer.key)}/png?v=${encodeURIComponent(newer.updatedAt)}`);
    expect(screen.queryByText('Nothing selected to annotate')).toBeNull();

    fireEvent.click(within(recent).getByRole('button', { name: 'Show more' }));
    expect(await within(recent).findByRole('link', { name: `Open sketch saved ${formatDateTime(older.updatedAt)}` })).toBeInTheDocument();
    expect(newerLink).toBeInTheDocument();
    expect(within(recent).queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(listMediaSketches).toHaveBeenNthCalledWith(2, { offset: 1 }, expect.objectContaining({ silent: true }));

    fireEvent.click(newerLink);
    await screen.findByTestId('stub-canvas');
    expect(getMediaSketch).toHaveBeenCalledWith(newer.key, { silent: true });
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/media/annotate');
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Save sketch')));
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      newer.key, expect.objectContaining({ width: 640, height: 360 }), { silent: true },
    ));
  });

  it('keeps loaded tiles visible when Show more fails and retries the same page', async () => {
    listMediaSketches
      .mockResolvedValueOnce({ items: [newer], total: 2, limit: 1, offset: 0 })
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce({ items: [older], total: 2, limit: 1, offset: 1 });
    renderIndex();
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Could not load recent sketches');
    expect(screen.getByRole('link', { name: `Open sketch saved ${formatDateTime(newer.updatedAt)}` })).toBeInTheDocument();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: `Open sketch saved ${formatDateTime(older.updatedAt)}` })).toBeInTheDocument();
    expect(listMediaSketches.mock.calls.map(([query]) => query.offset)).toEqual([0, 1, 1]);
  });
});

describe('MediaAnnotate saved-state safety', () => {
  const SAVED = [{ mode: 'draw', color: '#ef4444', size: 4, points: [{ x: 1, y: 2 }] }];
  const renderSketch = () => render(
    <MemoryRouter initialEntries={['/media/annotate/sketch:11111111-1111-1111-1111-111111111111']}>
      <Routes>
        <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
      </Routes>
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    saveMediaSketch.mockResolvedValue({ sketch: {} });
  });

  it('blocks Save and edits while the saved read is pending, then enables on success', async () => {
    let resolveRead;
    getMediaSketch.mockReturnValue(new Promise((r) => { resolveRead = r; }));
    renderSketch();
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });

    expect(screen.getByTitle('Save sketch')).toBeDisabled();
    fireEvent.click(screen.getByText('stub-draw'));
    expect(screen.getByTitle(/^Undo last stroke/)).toBeDisabled();

    await act(async () => { resolveRead({ sketch: { strokes: SAVED } }); });
    const save = await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(save);
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      'sketch:11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ strokes: SAVED }),
      { silent: true },
    ));
  });

  it('keeps Save blocked after a failed read and restores editing on a successful Retry', async () => {
    getMediaSketch.mockRejectedValueOnce(new Error('503'));
    renderSketch();
    const retry = await screen.findByRole('button', { name: /Retry/ });
    expect(screen.getByTitle('Save sketch')).toBeDisabled();
    fireEvent.click(screen.getByText('stub-draw'));
    expect(screen.getByTitle(/^Undo last stroke/)).toBeDisabled();
    expect(saveMediaSketch).not.toHaveBeenCalled();

    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    fireEvent.click(retry);
    await awaitEnabled(() => screen.getByTitle('Save sketch'));
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    expect(screen.getByTitle(/^Undo last stroke/)).toBeEnabled();
  });

  it('allows a new sketch after an empty read and saves a deliberate clear of a loaded sketch', async () => {
    getMediaSketch.mockResolvedValueOnce({ sketch: null });
    const first = renderSketch();
    await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(screen.getByText('stub-draw'));
    await waitFor(() => expect(screen.getByTitle('Clear all strokes')).toBeEnabled());
    first.unmount();

    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    renderSketch();
    const clear = await awaitEnabled(() => screen.getByTitle('Clear all strokes'));
    fireEvent.click(clear);
    fireEvent.click(screen.getByTitle('Save sketch'));
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      'sketch:11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ strokes: [] }),
      { silent: true },
    ));
  });

  it('restores the strokes Clear removed, and only until the next stroke or picture', async () => {
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    renderSketch();
    const clear = await awaitEnabled(() => screen.getByTitle('Clear all strokes'));
    fireEvent.click(clear);
    expect(screen.getByTitle('Clear all strokes')).toBeDisabled();
    const undo = screen.getByTitle(/^Undo clear/);
    expect(undo).toBeEnabled();

    fireEvent.click(undo);
    expect(screen.getByTitle(/^Undo last stroke/)).toBeEnabled();
    expect(screen.getByTitle('Clear all strokes')).toBeEnabled();

    // A new stroke after Clear forgets the kept strokes: Undo removes only that stroke.
    fireEvent.click(screen.getByTitle('Clear all strokes'));
    fireEvent.click(screen.getByText('stub-draw'));
    expect(screen.getByTitle(/^Undo last stroke/)).toBeEnabled();
    fireEvent.click(screen.getByTitle(/^Undo last stroke/));
    expect(screen.getByTitle(/^Undo last stroke/)).toBeDisabled();
    expect(screen.getByTitle('Clear all strokes')).toBeDisabled();
  });

  it.each(['metaKey', 'ctrlKey'])('undoes a stroke and a Clear with %s+Z, also after a custom color was picked', async (modifier) => {
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    renderSketch();
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Clear all strokes')));
    fireEvent.keyDown(document.body, { key: 'z', [modifier]: true });
    expect(screen.getByTitle('Clear all strokes')).toBeEnabled();
    const color = screen.getByLabelText('Custom color');
    color.focus();
    fireEvent.keyDown(color, { key: 'z', [modifier]: true });
    expect(screen.getByTitle(/^Undo last stroke/)).toBeDisabled();
  });

  it('brings every cleared stroke back, and the next Undo removes the last one', async () => {
    const three = ['#111111', '#222222', '#333333'].map((color) => ({ ...SAVED[0], color }));
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: three } });
    saveMediaSketch.mockResolvedValue({ sketch: {} });
    renderSketch();
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Clear all strokes')));
    fireEvent.click(screen.getByTitle(/^Undo clear/));
    fireEvent.click(screen.getByTitle('Save sketch'));
    await waitFor(() => expect(saveMediaSketch.mock.calls.at(-1)?.[1].strokes).toEqual(three));

    fireEvent.click(await awaitEnabled(() => screen.getByTitle(/^Undo last stroke/)));
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Save sketch')));
    await waitFor(() => expect(saveMediaSketch.mock.calls.at(-1)[1].strokes).toEqual(three.slice(0, 2)));
  });

  it('does not offer to restore the previous picture strokes after navigating to another one', async () => {
    const A = 'sketch:11111111-1111-1111-1111-111111111111';
    const B = 'sketch:22222222-2222-2222-2222-222222222222';
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    getMediaSketch.mockResolvedValueOnce({ sketch: null });
    render(
      <MemoryRouter initialEntries={['/media/annotate/' + A]}>
        <Link to={'/media/annotate/' + B}>go-b</Link>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
        </Routes>
      </MemoryRouter>,
    );
    const clear = await awaitEnabled(() => screen.getByTitle('Clear all strokes'));
    fireEvent.click(clear);
    expect(screen.getByTitle(/^Undo clear/)).toBeEnabled();

    fireEvent.click(screen.getByText('go-b'));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await awaitEnabled(() => screen.getByTitle('Save sketch'));
    expect(screen.getByTitle(/^Undo last stroke/)).toBeDisabled();
  });

  it('does not reuse an earlier loaded result when navigating A to B and back to A mid-read', async () => {
    const A = 'sketch:11111111-1111-1111-1111-111111111111';
    const B = 'sketch:22222222-2222-2222-2222-222222222222';
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    render(
      <MemoryRouter initialEntries={['/media/annotate/' + A]}>
        <Link to={'/media/annotate/' + B}>go-b</Link>
        <Link to={'/media/annotate/' + A}>go-a</Link>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
        </Routes>
      </MemoryRouter>,
    );
    await awaitEnabled(() => screen.getByTitle('Save sketch'));

    getMediaSketch.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByText('go-b'));
    fireEvent.click(screen.getByText('go-a'));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(screen.getByTitle('Save sketch')).toBeDisabled();
  });

  it('asks before leaving with unsaved strokes, and goes to the list of sketches once they are saved', async () => {
    getMediaSketch.mockResolvedValue({ sketch: null });
    render(
      <MemoryRouter initialEntries={['/media/annotate/sketch:11111111-1111-1111-1111-111111111111']}>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
          <Route path="/media/annotate" element={<div>Saved sketches</div>} />
        </Routes>
      </MemoryRouter>,
    );
    await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(screen.getByText('stub-draw'));
    fireEvent.click(screen.getByRole('link', { name: 'Back' }));
    expect(await screen.findByText('Discard your unsaved sketch?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByTestId('stub-canvas')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Save sketch'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Sketch saved'));
    fireEvent.click(screen.getByRole('link', { name: 'Back' }));
    expect(await screen.findByText('Saved sketches')).toBeInTheDocument();
  });

  it('keeps an annotated image saveable after Retry (the image does not re-report its size)', async () => {
    getMediaSketch.mockRejectedValueOnce(new Error('503'));
    getRegenAvailability.mockResolvedValue({ available: false });
    render(
      <MemoryRouter initialEntries={['/media/annotate/image:foo.png']}>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
        </Routes>
      </MemoryRouter>,
    );
    const retry = await screen.findByRole('button', { name: /Retry/ });
    getMediaSketch.mockResolvedValueOnce({ sketch: { strokes: SAVED } });
    fireEvent.click(retry);
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Save annotation')));
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      'image:foo.png',
      expect.objectContaining({ width: 100, height: 80, strokes: SAVED }),
      { silent: true },
    ));
  });

  it('forgets that one picture could not be loaded when another one is opened, and when it is opened again', async () => {
    getMediaSketch.mockResolvedValue({ sketch: null });
    getRegenAvailability.mockResolvedValue({ available: false });
    render(
      <MemoryRouter initialEntries={['/media/annotate/image:a.png?returnTo=%2Fmedia%2Fhistory%3Fq%3Dpier']}>
        <Link to="/media/annotate/image:a.png">go-a</Link>
        <Link to="/media/annotate/image:b.png">go-b</Link>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText('stub-image-error'));
    expect(screen.getByText(/Couldn't load this image/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← Back to Media History' })).toHaveAttribute('href', '/media/history?q=pier');
    fireEvent.click(screen.getByText('go-b'));
    await awaitEnabled(() => screen.getByTitle('Save annotation'));
    fireEvent.click(screen.getByText('go-a'));
    await awaitEnabled(() => screen.getByTitle('Save annotation'));
  });

  it('keeps Save working from one blank sketch to another of the same size', async () => {
    const B = 'sketch:22222222-2222-2222-2222-222222222222';
    getMediaSketch.mockResolvedValue({ sketch: null });
    render(
      <MemoryRouter initialEntries={['/media/annotate/sketch:11111111-1111-1111-1111-111111111111']}>
        <Link to={'/media/annotate/' + B}>go-b</Link>
        <Routes>
          <Route path="/media/annotate/:mediaKey" element={<MediaAnnotate />} />
        </Routes>
      </MemoryRouter>,
    );
    await awaitEnabled(() => screen.getByTitle('Save sketch'));
    fireEvent.click(screen.getByText('go-b'));
    await waitFor(() => expect(getMediaSketch).toHaveBeenCalledWith(B, { silent: true }));
    fireEvent.click(await awaitEnabled(() => screen.getByTitle('Save sketch')));
    await waitFor(() => expect(saveMediaSketch).toHaveBeenCalledWith(
      B, expect.objectContaining({ width: 1024, height: 1024 }), { silent: true },
    ));
  });
});
