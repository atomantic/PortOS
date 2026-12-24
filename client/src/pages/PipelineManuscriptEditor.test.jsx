import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { MockEventSource, lastEventSource as lastEs } from '../test/mockEventSource';

const api = vi.hoisted(() => ({
  getPipelineSeries: vi.fn(),
  updatePipelineSeries: vi.fn(),
  getPipelineManuscript: vi.fn(),
  getPipelineManuscriptReview: vi.fn(),
  savePipelineManuscriptSection: vi.fn(),
  restorePipelineStageVersion: vi.fn(),
  patchPipelineManuscriptComment: vi.fn(),
  generatePipelineManuscriptFix: vi.fn(),
  acceptPipelineManuscriptFix: vi.fn(),
  undoPipelineManuscriptFix: vi.fn(),
  analyzePipelineManuscriptCompleteness: vi.fn(),
  startPipelineManuscriptCompleteness: vi.fn(),
  cancelPipelineManuscriptCompleteness: vi.fn(),
  getPipelineManuscriptCompletenessStatus: vi.fn(),
  pipelineManuscriptCompletenessSseUrl: vi.fn((id) => `/api/pipeline/series/${id}/manuscript/completeness/progress`),
  getActiveProvider: vi.fn(),
}));
vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: api.getPipelineSeries,
  updatePipelineSeries: api.updatePipelineSeries,
  getPipelineManuscript: api.getPipelineManuscript,
  getPipelineManuscriptReview: api.getPipelineManuscriptReview,
  savePipelineManuscriptSection: api.savePipelineManuscriptSection,
  restorePipelineStageVersion: api.restorePipelineStageVersion,
  patchPipelineManuscriptComment: api.patchPipelineManuscriptComment,
  generatePipelineManuscriptFix: api.generatePipelineManuscriptFix,
  acceptPipelineManuscriptFix: api.acceptPipelineManuscriptFix,
  undoPipelineManuscriptFix: api.undoPipelineManuscriptFix,
  analyzePipelineManuscriptCompleteness: api.analyzePipelineManuscriptCompleteness,
  startPipelineManuscriptCompleteness: api.startPipelineManuscriptCompleteness,
  cancelPipelineManuscriptCompleteness: api.cancelPipelineManuscriptCompleteness,
  getPipelineManuscriptCompletenessStatus: api.getPipelineManuscriptCompletenessStatus,
  pipelineManuscriptCompletenessSseUrl: api.pipelineManuscriptCompletenessSseUrl,
}));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: (...args) => api.getActiveProvider(...args),
}));
vi.mock('../services/apiLocalLlm', async (importOriginal) => ({
  ...await importOriginal(),
  getLocalLlmStatus: vi.fn().mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } }),
}));
vi.mock('../components/ui/Toast');

import PipelineManuscriptEditor from './PipelineManuscriptEditor';

const comment = {
  id: 'mrc-1', issueNumber: 1, issueId: 'iss-1', stageId: 'prose',
  severity: 'high', category: 'arc-gap', location: 'Issue 1',
  problem: 'The ending is abrupt', suggestion: 'add a beat', anchorQuote: 'She left.',
  status: 'open', fix: null, createdAt: 't', updatedAt: 't',
};

// A router object, so a test can navigate from outside the tree the way a
// sidebar link does and the editor's `useBlocker` guard sees it (#3995).
const renderEditor = (path = '/pipeline/series/ser-1/manuscript') => {
  const router = createMemoryRouter([
    { path: '/pipeline/series/:seriesId/manuscript/*', element: <PipelineManuscriptEditor /> },
    { path: '/pipeline/series/:seriesId', element: <div>series page</div> },
    { path: '/dashboard', element: <div>dashboard</div> },
  ], { initialEntries: [path] });
  return { ...render(<RouterProvider router={router} />), router };
};

// Reveal a comment in context by clicking its sidebar index row.
const revealFromIndex = (problem) => fireEvent.click(screen.getByText(problem));

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear(); // default to Live mode
  api.getPipelineSeries.mockResolvedValue({ id: 'ser-1', name: 'My Series', primaryManuscriptType: 'prose' });
  api.getPipelineManuscript.mockResolvedValue({
    sections: [{ issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She left.' }],
    viewType: 'prose',
    primaryStageId: 'prose',
    pinnedPrimary: 'prose',
    availableTypes: ['prose'],
  });
  api.getPipelineManuscriptReview.mockResolvedValue({ schemaVersion: 1, comments: [comment] });
  api.getPipelineManuscriptCompletenessStatus.mockResolvedValue({ active: false });
  api.getActiveProvider.mockResolvedValue({ id: 'openai', name: 'OpenAI' });
});

describe('PipelineManuscriptEditor — failed editorial-review read', () => {
  it('shows a load error with Retry — not an empty comment index — and still opens the manuscript', async () => {
    api.getPipelineManuscriptReview.mockRejectedValueOnce(new Error('Server unavailable'));
    renderEditor();
    expect(await screen.findByText('My Series')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load editorial notes — Server unavailable');
    expect(screen.getByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('The ending is abrupt')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PipelineManuscriptEditor', () => {
  it('renders the manuscript section and an open editorial comment in the index', async () => {
    renderEditor();
    expect(await screen.findByText('My Series')).toBeInTheDocument();
    const page = screen.getByRole('heading', { name: 'My Series' }).closest('.h-full');
    expect(page).toHaveClass('overflow-y-auto');
    expect(page).toHaveClass('lg:overflow-hidden');
    expect(screen.getByText('The ending is abrupt')).toBeInTheDocument();
    expect(screen.getByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();
    expect(screen.getByText(/1 open/)).toBeInTheDocument();
  });

  it('revealing a comment from the sidebar switches to Review mode and opens it in-context, then closes', async () => {
    renderEditor();
    await screen.findByText('My Series');

    // Initially only the sidebar index row references the comment, and we're in
    // Live mode (the section is an editable textarea).
    expect(screen.getAllByText('The ending is abrupt')).toHaveLength(1);
    expect(screen.getByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();

    revealFromIndex('The ending is abrupt');
    // Reveal drops into Review mode (read-only prose, no textarea) and opens the
    // note in-context — the problem text now shows in both the index and card.
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(2));
    expect(screen.queryByDisplayValue('The hero walked in. She left.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Close note'));
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(1));
  });

  it('closes the in-context note on Escape', async () => {
    renderEditor();
    await screen.findByText('My Series');
    revealFromIndex('The ending is abrupt');
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(2));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(1));
  });

  it('Live mode: Escape closes the popover and the trailing keyup does not reopen it', async () => {
    renderEditor(); // Live is the default mode
    await screen.findByText('My Series');
    const ta = screen.getByDisplayValue('The hero walked in. She left.');
    // Put the caret inside the "She left." anchor span and click to open.
    const idx = 'The hero walked in. She left.'.indexOf('She left.') + 2;
    ta.selectionStart = idx; ta.selectionEnd = idx;
    fireEvent.click(ta);
    expect(await screen.findByText('Editorial note')).toBeInTheDocument();

    // Esc (keydown) closes; the trailing keyup must NOT re-open it.
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyUp(ta, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Editorial note')).not.toBeInTheDocument());
  });

  it('generates a fix, then accepts it — moving the comment to Accepted and updating the section', async () => {
    api.generatePipelineManuscriptFix.mockResolvedValue({
      fix: { find: 'She left.', replace: 'She left, but paused.' },
      comment: { ...comment, fix: { find: 'She left.', replace: 'She left, but paused.' } },
    });
    api.acceptPipelineManuscriptFix.mockResolvedValue({
      comment: { ...comment, status: 'accepted', fix: { find: 'She left.', replace: 'She left, but paused.' } },
      section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She left, but paused.' },
    });

    renderEditor();
    await screen.findByText('My Series');
    revealFromIndex('The ending is abrupt'); // → Review mode + opens the card

    fireEvent.click(await screen.findByText('Generate fix'));
    expect(await screen.findByDisplayValue('She left, but paused.')).toBeInTheDocument();
    expect(api.generatePipelineManuscriptFix).toHaveBeenCalledWith('ser-1', 'mrc-1', expect.any(Object), { silent: true });

    fireEvent.click(screen.getByText('Accept'));

    // Review mode is read-only prose (no textarea) — the accepted text shows there.
    expect(await screen.findByText('The hero walked in. She left, but paused.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/0 open/)).toBeInTheDocument());
    expect(api.acceptPipelineManuscriptFix).toHaveBeenCalledWith('ser-1', 'mrc-1', {
      edits: [{ issueNumber: 1, issueId: 'iss-1', stageId: 'prose', find: 'She left.', replace: 'She left, but paused.', fuzzy: undefined }],
    }, { silent: true });
  });

  it('shows issue tabs and focuses one issue; a deep link opens that issue', async () => {
    const twoIssues = {
      sections: [
        { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'Issue one body.' },
        { issueId: 'iss-2', number: 2, title: 'Two', stageId: 'prose', content: 'Issue two body.' },
      ],
      viewType: 'prose', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose'],
    };
    api.getPipelineManuscript.mockResolvedValue(twoIssues);
    renderEditor('/pipeline/series/ser-1/manuscript/2');
    await screen.findByText('My Series');
    // Deep link focuses issue 2 only — issue 1's body is not rendered.
    expect(await screen.findByDisplayValue('Issue two body.')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Issue one body.')).not.toBeInTheDocument();
    // Both issues appear as tabs.
    const tabs = within(screen.getByRole('navigation', { name: 'Issues' })).getAllByRole('link');
    expect(tabs).toHaveLength(2);
  });

  it('redirects the bare /manuscript URL to the first issue', async () => {
    renderEditor('/pipeline/series/ser-1/manuscript');
    await screen.findByText('My Series');
    // The single issue (number 1) renders; the canonical issue tab is current.
    expect(await screen.findByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();
    // The bare→/1 redirect is an effect-driven navigate, so the tab's
    // aria-current lands a tick after the textarea content paints. Wait for it.
    await waitFor(() => {
      const tab = within(screen.getByRole('navigation', { name: 'Issues' })).getByRole('link');
      expect(tab).toHaveAttribute('aria-current', 'page');
    });
  });

  it('switches issues via the tabs without refetching the manuscript', async () => {
    api.getPipelineManuscript.mockResolvedValue({
      sections: [
        { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'Issue one body.' },
        { issueId: 'iss-2', number: 2, title: 'Two', stageId: 'prose', content: 'Issue two body.' },
      ],
      viewType: 'prose', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose'],
    });
    renderEditor('/pipeline/series/ser-1/manuscript/1');
    expect(await screen.findByDisplayValue('Issue one body.')).toBeInTheDocument();
    const callsBefore = api.getPipelineManuscript.mock.calls.length;

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Issues' })).getByRole('link', { name: /Issue 2/ }));
    expect(await screen.findByDisplayValue('Issue two body.')).toBeInTheDocument();
    // Tab navigation is pure routing — no extra manuscript fetch.
    expect(api.getPipelineManuscript.mock.calls.length).toBe(callsBefore);
  });

  it('switches manuscript format on demand', async () => {
    api.getPipelineManuscript.mockImplementation((_id, type) => {
      if (type === 'teleplay') return Promise.resolve({
        sections: [{ issueId: 'iss-1', number: 1, title: 'One', stageId: 'teleplay', content: 'INT. ROOM - DAY' }],
        viewType: 'teleplay', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose', 'teleplay'],
      });
      return Promise.resolve({
        sections: [{ issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She left.' }],
        viewType: 'prose', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose', 'teleplay'],
      });
    });
    renderEditor();
    await screen.findByText('My Series');
    fireEvent.click(screen.getByText('Teleplay'));
    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    expect(api.getPipelineManuscript).toHaveBeenCalledWith('ser-1', 'teleplay', { silent: true });
  });

  it('saves a changed free-text section edit on blur (versioned), and skips no-op blurs', async () => {
    api.savePipelineManuscriptSection.mockResolvedValue({
      section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She stayed.', versions: [{ runId: 'v1', createdAt: 't' }] },
    });
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');

    fireEvent.blur(ta);
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();

    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });
    fireEvent.blur(ta);
    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalledWith(
      'ser-1',
      'iss-1',
      { stageId: 'prose', output: 'The hero walked in. She stayed.' },
      { silent: true },
    ));
    expect(await screen.findByTitle('Show prior saved versions')).toBeInTheDocument();
  });

  it('marks the issue tab while an edit is unsaved and clears it once the save lands (#3399)', async () => {
    api.savePipelineManuscriptSection.mockResolvedValue({
      section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She stayed.', versions: [] },
    });
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');
    // Loaded and untouched — no dirty dot.
    expect(screen.queryByLabelText('Issue 1 has unsaved edits')).not.toBeInTheDocument();

    // Sections persist onBlur, so typing alone leaves the edit pending — the tab
    // must say so, since the user can navigate away before the field blurs.
    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });
    expect(await screen.findByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();

    fireEvent.blur(ta);
    await waitFor(() => expect(screen.queryByLabelText('Issue 1 has unsaved edits')).not.toBeInTheDocument());
  });

  it('keeps the tab marked when a save fails, so the pending edit stays visible (#3399)', async () => {
    api.savePipelineManuscriptSection.mockResolvedValue(null); // service rejected → caller toasts + resolves null
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });
    fireEvent.blur(ta);
    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalled());
    expect(screen.getByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();
  });

  // A format switch replaces `sections` (and their baselines) wholesale, so an
  // unsaved edit in the outgoing format has to be persisted first or it's gone.
  const mockBothFormats = () => api.getPipelineManuscript.mockImplementation((_id, type) => Promise.resolve(type === 'teleplay'
    ? { sections: [{ issueId: 'iss-1', number: 1, title: 'One', stageId: 'teleplay', content: 'INT. ROOM - DAY' }], viewType: 'teleplay', availableTypes: ['prose', 'teleplay'] }
    : { sections: [{ issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She left.' }], viewType: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose', 'teleplay'] }));

  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };
  const acceptedProse = {
    comment: { ...comment, status: 'accepted' },
    section: { issueId: 'iss-1', number: 1, stageId: 'prose', content: 'Accepted prose.', versions: [] },
  };
  const expectTeleplayUnchanged = async () => {
    const textarea = screen.getByDisplayValue('INT. ROOM - DAY');
    expect(screen.queryByText('saved')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Issue 1 has unsaved edits')).not.toBeInTheDocument();
    await act(async () => { fireEvent.blur(textarea); });
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();
  };

  it('disposes a delayed format read when the route changes to another series (#9953)', async () => {
    mockBothFormats();
    const load = api.getPipelineManuscript.getMockImplementation();
    const pending = deferred();
    api.getPipelineManuscript.mockImplementation((id, type) => id === 'ser-1' && type === 'teleplay'
      ? pending.promise
      : id === 'ser-2'
        ? Promise.resolve({ sections: [{ issueId: 'other-1', number: 1, stageId: 'prose', content: 'Other series draft.' }], viewType: 'prose', availableTypes: ['prose'] })
        : load(id, type));
    api.getPipelineSeries.mockImplementation((id) => Promise.resolve({ id, name: id === 'ser-2' ? 'Other Series' : 'My Series' }));
    const { router } = renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    await waitFor(() => expect(api.getPipelineManuscript).toHaveBeenCalledWith('ser-1', 'teleplay', { silent: true }));
    await act(async () => { await router.navigate('/pipeline/series/ser-2/manuscript/1'); });
    await screen.findByDisplayValue('Other series draft.');
    await act(async () => { pending.resolve(await load('ser-1', 'teleplay')); });
    expect(screen.getByDisplayValue('Other series draft.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Other Series' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/pipeline/series/ser-2/manuscript/1');
    fireEvent.blur(screen.getByDisplayValue('Other series draft.'));
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();
  });

  it.each(['Accept', 'Manual edit'])('drops a delayed %s from the prior format before it can enter a save (#9953)', async (action) => {
    mockBothFormats();
    api.getPipelineManuscriptReview.mockResolvedValue({ comments: [{ ...comment, fix: { find: 'She left.', replace: 'Accepted prose.' } }] });
    const pending = deferred();
    api.acceptPipelineManuscriptFix.mockReturnValue(pending.promise);
    renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    revealFromIndex(comment.problem);
    if (action === 'Manual edit') {
      fireEvent.click(await screen.findByRole('button', { name: 'Manual edit' }));
      fireEvent.change(screen.getByDisplayValue('She left.'), { target: { value: 'Accepted prose.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Apply edit' }));
    } else fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(api.acceptPipelineManuscriptFix).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    await screen.findByText('INT. ROOM - DAY');
    fireEvent.click(screen.getByRole('button', { name: /Live/ }));
    await act(async () => { pending.resolve(acceptedProse); });
    await expectTeleplayUnchanged();
    expect(screen.getByText(/1 open/)).toBeInTheDocument();
  });

  it('drops a prior-format version restore without changing the new baseline or save state (#9953)', async () => {
    mockBothFormats();
    const load = api.getPipelineManuscript.getMockImplementation();
    api.getPipelineManuscript.mockImplementation(async (id, type) => {
      const data = await load(id, type);
      if (!type) data.sections[0].versions = [{ runId: 'v1' }];
      return data;
    });
    const pending = deferred();
    api.restorePipelineStageVersion.mockReturnValue(pending.promise);
    renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.click(screen.getByTitle('Show prior saved versions'));
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    await screen.findByDisplayValue('INT. ROOM - DAY');
    await act(async () => { pending.resolve({ stage: { output: 'Restored prose.', runHistory: [] } }); });
    await expectTeleplayUnchanged();
    expect(api.restorePipelineStageVersion).toHaveBeenCalledWith('iss-1', 'prose', 'v1', { silent: true });
  });

  it('keeps the Undo toast bound to the format that accepted the fix (#9953)', async () => {
    mockBothFormats();
    api.getPipelineManuscriptReview.mockResolvedValue({ comments: [{ ...comment, fix: { find: 'She left.', replace: 'Accepted prose.' } }] });
    api.acceptPipelineManuscriptFix.mockResolvedValue(acceptedProse);
    const pending = deferred();
    api.undoPipelineManuscriptFix.mockReturnValue(pending.promise);
    const toast = (await import('../components/ui/Toast')).default;
    renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    revealFromIndex(comment.problem);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText('Accepted prose.');
    const renderToast = toast.mock.calls.find(([value]) => typeof value === 'function')[0];
    render(renderToast({ id: 'test-toast' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    await screen.findByText('INT. ROOM - DAY');
    fireEvent.click(screen.getByRole('button', { name: /Live/ }));
    await act(async () => { pending.resolve({ ...acceptedProse, comment, section: { ...acceptedProse.section, content: 'Original prose.' } }); });
    await expectTeleplayUnchanged();
    expect(api.undoPipelineManuscriptFix).toHaveBeenCalledWith('ser-1', comment.id, { silent: true });
  });

  it.each(['success', 'failure'])('stops a delayed accept-all batch after %s when another format replaces its owner (#9953)', async (outcome) => {
    mockBothFormats();
    const second = { ...comment, id: 'mrc-2', anchorQuote: 'The hero walked in.', fix: { find: 'The hero walked in.', replace: 'A visitor arrived.' } };
    api.getPipelineManuscriptReview.mockResolvedValue({ comments: [{ ...comment, fix: { find: 'She left.', replace: 'Accepted prose.' } }, second] });
    const pending = deferred();
    api.acceptPipelineManuscriptFix.mockReturnValue(pending.promise);
    renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    const teleplay = screen.getByRole('button', { name: 'Teleplay' });
    fireEvent.click(screen.getByRole('button', { name: 'Impact preview' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Accept all 2 edits' }));
    // Inject a format change while the preview holds the foreground.
    expect(teleplay.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(teleplay);
    await screen.findByDisplayValue('INT. ROOM - DAY');
    await act(async () => { pending.resolve(outcome === 'success' ? acceptedProse : null); });
    await expectTeleplayUnchanged();
    expect(api.acceptPipelineManuscriptFix).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Manuscript impact preview' })).toBeInTheDocument();
  });

  it('keeps an old card response from changing another series text, comments or selection (#9953)', async () => {
    api.getPipelineManuscriptReview.mockResolvedValue({ comments: [{ ...comment, fix: { find: 'She left.', replace: 'Accepted prose.' } }] });
    const pending = deferred();
    api.acceptPipelineManuscriptFix.mockReturnValue(pending.promise);
    const { router } = renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    revealFromIndex(comment.problem);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await act(async () => { await router.navigate('/pipeline/series/ser-2/manuscript/1'); });
    await screen.findByText(comment.problem);
    fireEvent.click(screen.getByRole('button', { name: /Live/ }));
    await act(async () => { pending.resolve(acceptedProse); });
    expect(screen.getByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();
    expect(screen.getByText(/1 open/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/pipeline/series/ser-2/manuscript/1');
  });

  it('retains an unblurred draft across issue tabs in the same series (#9953)', async () => {
    api.getPipelineManuscript.mockResolvedValue({
      sections: [
        { issueId: 'iss-1', number: 1, stageId: 'prose', content: 'First issue draft.' },
        { issueId: 'iss-2', number: 2, stageId: 'prose', content: 'Second issue draft.' },
      ], viewType: 'prose', availableTypes: ['prose'],
    });
    renderEditor('/pipeline/series/ser-1/manuscript/1');
    fireEvent.change(await screen.findByDisplayValue('First issue draft.'), { target: { value: 'Unblurred edit.' } });
    const tabs = within(screen.getByRole('navigation', { name: 'Issues' }));
    fireEvent.click(tabs.getByRole('link', { name: /Issue 2/ }));
    await screen.findByDisplayValue('Second issue draft.');
    fireEvent.click(tabs.getByRole('link', { name: /Issue 1/ }));
    expect(await screen.findByDisplayValue('Unblurred edit.')).toBeInTheDocument();
    expect(screen.getByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();
    expect(api.getPipelineManuscript).toHaveBeenCalledTimes(1);
  });

  it('disposes old review responses without replacing another series comments or route (#9953)', async () => {
    const pending = deferred();
    api.analyzePipelineManuscriptCompleteness.mockReturnValue(pending.promise);
    api.getPipelineSeries.mockImplementation((id) => Promise.resolve({ id, name: id === 'ser-2' ? 'Other Series' : 'My Series' }));
    const { router } = renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.click(screen.getByRole('button', { name: 'Run editorial review' }));
    await act(async () => { await router.navigate('/pipeline/series/ser-2/manuscript/1'); });
    await screen.findByRole('heading', { name: 'Other Series' });
    await act(async () => { pending.resolve({ review: { comments: [] } }); });
    expect(screen.getByText(comment.problem)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/pipeline/series/ser-2/manuscript/1');
  });

  const savedProse = {
    section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'The hero walked in. She stayed.', versions: [] },
  };

  it('flushes an unblurred edit before switching formats, so it is not discarded (#3399)', async () => {
    mockBothFormats();
    api.savePipelineManuscriptSection.mockResolvedValue(savedProse);
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });

    // No blur — the switch itself has to persist the pending text.
    fireEvent.click(screen.getByText('Teleplay'));

    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    expect(api.savePipelineManuscriptSection).toHaveBeenCalledWith(
      'ser-1', 'iss-1', { stageId: 'prose', output: 'The hero walked in. She stayed.' }, { silent: true },
    );
    // …and the format fetch waited for it, so it can't read back pre-save text.
    expect(api.savePipelineManuscriptSection.mock.invocationCallOrder[0])
      .toBeLessThan(api.getPipelineManuscript.mock.invocationCallOrder.at(-1));
  });

  it.each(['Live', 'Review'])('%s mode retains edits made during the format fetch and allows retry after saving (#8525)', async (mode) => {
    mockBothFormats();
    const loadFormat = api.getPipelineManuscript.getMockImplementation();
    let resolveFormat;
    api.getPipelineManuscript.mockImplementation((id, type) => type === 'teleplay'
      ? new Promise((resolve) => { resolveFormat = resolve; })
      : loadFormat(id, type));
    api.savePipelineManuscriptSection.mockResolvedValue(savedProse);
    const toast = (await import('../components/ui/Toast')).default;
    renderEditor();
    await screen.findByDisplayValue('The hero walked in. She left.');
    if (mode === 'Review') {
      fireEvent.click(screen.getByRole('button', { name: /Review/ }));
      fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
    }
    const textarea = screen.getByDisplayValue('The hero walked in. She left.');
    const switchButton = screen.getByRole('button', { name: 'Teleplay' });
    fireEvent.click(switchButton);
    await waitFor(() => expect(resolveFormat).toBeTypeOf('function'));
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: savedProse.section.content } });
    await act(async () => { resolveFormat(await loadFormat('ser-1', 'teleplay')); });

    expect(screen.getByDisplayValue(savedProse.section.content)).toBe(textarea);
    expect(screen.getByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();
    expect(switchButton).toBeEnabled();
    expect(toast).toHaveBeenCalledWith('Kept this format open — save your latest edits, then retry switching formats');
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();

    fireEvent.blur(textarea);
    await waitFor(() => expect(screen.queryByLabelText('Issue 1 has unsaved edits')).not.toBeInTheDocument());
    expect(api.savePipelineManuscriptSection).toHaveBeenCalledWith(
      'ser-1', 'iss-1', { stageId: 'prose', output: savedProse.section.content }, { silent: true },
    );
    api.getPipelineManuscript.mockImplementation(loadFormat);
    fireEvent.click(switchButton);
    if (mode === 'Review') {
      expect(await screen.findByText('INT. ROOM - DAY')).toBeInTheDocument();
    } else {
      expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    }
  });

  it('retains the outgoing format when a new save is pending even if its draft matches the baseline (#8525)', async () => {
    mockBothFormats();
    const loadFormat = api.getPipelineManuscript.getMockImplementation();
    let resolveFormat;
    let resolveSave;
    api.getPipelineManuscript.mockImplementation((id, type) => type === 'teleplay'
      ? new Promise((resolve) => { resolveFormat = resolve; })
      : loadFormat(id, type));
    api.savePipelineManuscriptSection.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    renderEditor();
    const original = 'The hero walked in. She left.';
    const textarea = await screen.findByDisplayValue(original);
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    await waitFor(() => expect(resolveFormat).toBeTypeOf('function'));
    fireEvent.change(textarea, { target: { value: savedProse.section.content } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(resolveSave).toBeTypeOf('function'));
    fireEvent.change(textarea, { target: { value: original } });
    expect(screen.queryByLabelText('Issue 1 has unsaved edits')).not.toBeInTheDocument();
    await act(async () => { resolveFormat(await loadFormat('ser-1', 'teleplay')); });

    expect(screen.getByDisplayValue(original)).toBe(textarea);
    expect(screen.getByRole('button', { name: 'Teleplay' })).toBeEnabled();
    await act(async () => { resolveSave(savedProse); });
    expect(screen.getByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();
    api.savePipelineManuscriptSection.mockResolvedValue({ section: { ...savedProse.section, content: original } });
    api.getPipelineManuscript.mockImplementation(loadFormat);
    fireEvent.click(screen.getByRole('button', { name: 'Teleplay' }));
    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    expect(api.savePipelineManuscriptSection).toHaveBeenLastCalledWith(
      'ser-1', 'iss-1', { stageId: 'prose', output: original }, { silent: true },
    );
  });

  it('does not double-PATCH when the blur save and the format flush race (#3399)', async () => {
    mockBothFormats();
    api.savePipelineManuscriptSection.mockResolvedValue(savedProse);
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });

    // A real click blurs the textarea first, so the blur save is already in
    // flight when the switch flushes — the flush must queue behind it and
    // no-op, not snapshot a second version of identical text.
    fireEvent.blur(ta);
    fireEvent.click(screen.getByText('Teleplay'));

    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    expect(api.savePipelineManuscriptSection).toHaveBeenCalledTimes(1);
  });

  it('does not double-PATCH text edited while an earlier save is still in flight (#3399)', async () => {
    mockBothFormats();
    let resolveFirst;
    const echoSave = (_s, _i, body) => Promise.resolve({
      section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: body.output, versions: [] },
    });
    api.savePipelineManuscriptSection
      .mockImplementationOnce(() => new Promise((res) => { resolveFirst = res; }))
      .mockImplementation(echoSave);
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');

    // Save A goes out and stays in flight…
    fireEvent.change(ta, { target: { value: 'first edit' } });
    fireEvent.blur(ta);
    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalledTimes(1));

    // …while the user types more and then switches formats. Both the blur save
    // and the switch's flush queue behind A with the SAME text — waiting on A
    // instead of chaining would wake both with a stale baseline and PATCH twice.
    fireEvent.change(ta, { target: { value: 'second edit' } });
    fireEvent.blur(ta);
    fireEvent.click(screen.getByText('Teleplay'));

    await act(async () => { resolveFirst(await echoSave(null, null, { output: 'first edit' })); });
    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
    expect(api.savePipelineManuscriptSection).toHaveBeenCalledTimes(2); // A, then one for 'second edit'
    expect(api.savePipelineManuscriptSection).toHaveBeenLastCalledWith(
      'ser-1', 'iss-1', { stageId: 'prose', output: 'second edit' }, { silent: true },
    );
  });

  it('waits out an in-flight save whose text was typed back to the baseline (#3399)', async () => {
    mockBothFormats();
    const original = 'The hero walked in. She left.';
    let resolveFirst;
    api.savePipelineManuscriptSection.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res; }));
    renderEditor();
    const ta = await screen.findByDisplayValue(original);
    fireEvent.change(ta, { target: { value: 'edited' } });
    fireEvent.blur(ta);
    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalledTimes(1));

    // Typed back to the saved text: the section now reads CLEAN, but its save is
    // still in flight — switching formats here would swap `sections` out from
    // under it and land its result on the incoming format.
    fireEvent.change(ta, { target: { value: original } });
    fireEvent.click(screen.getByText('Teleplay'));
    await act(async () => {});
    expect(api.getPipelineManuscript).not.toHaveBeenCalledWith('ser-1', 'teleplay', { silent: true });

    await act(async () => {
      resolveFirst({ section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'edited', versions: [] } });
    });
    expect(await screen.findByDisplayValue('INT. ROOM - DAY')).toBeInTheDocument();
  });

  it('aborts a format switch when the pending edit fails to save (#3399)', async () => {
    api.savePipelineManuscriptSection.mockResolvedValue(null);
    renderEditor();
    const ta = await screen.findByDisplayValue('The hero walked in. She left.');
    fireEvent.change(ta, { target: { value: 'The hero walked in. She stayed.' } });
    fireEvent.click(screen.getByText('Teleplay'));

    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalled());
    // Still on prose, with the edit and its tab marker intact.
    expect(screen.getByDisplayValue('The hero walked in. She stayed.')).toBeInTheDocument();
    expect(screen.getByLabelText('Issue 1 has unsaved edits')).toBeInTheDocument();
    expect(api.getPipelineManuscript).not.toHaveBeenCalledWith('ser-1', 'teleplay', { silent: true });
  });

  it('Review mode renders annotated prose with an Edit toggle that swaps in the textarea', async () => {
    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    // Read-only prose: the section textarea is gone, the anchor is a highlight.
    await waitFor(() => expect(screen.queryByDisplayValue('The hero walked in. She left.')).not.toBeInTheDocument());
    expect(screen.getByTitle('Open editorial note')).toBeInTheDocument();

    // Edit toggle brings back the editable textarea.
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
    expect(await screen.findByDisplayValue('The hero walked in. She left.')).toBeInTheDocument();
  });

  it('Review mode: revealing an anchored comment from the sidebar opens it in-context (no "not anchored")', async () => {
    const toast = (await import('../components/ui/Toast')).default;
    renderEditor();
    await screen.findByText('My Series');
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    await waitFor(() => expect(screen.queryByDisplayValue('The hero walked in. She left.')).not.toBeInTheDocument());

    revealFromIndex('The ending is abrupt');
    // The inline card appears (problem now shown in both the index row and card)…
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(2));
    // …and the bogus "not anchored" toast is NOT fired for an anchored comment.
    expect(toast).not.toHaveBeenCalledWith('This comment is not anchored to a specific issue');

    // The card's close control collapses it back to index-only.
    fireEvent.click(screen.getByLabelText('Close note'));
    await waitFor(() => expect(screen.getAllByText('The ending is abrupt')).toHaveLength(1));
  });

  it('opens the whole-manuscript impact preview modal', async () => {
    renderEditor();
    await screen.findByText('My Series');
    fireEvent.click(screen.getByText('Impact preview'));
    expect(await screen.findByRole('dialog', { name: 'Manuscript impact preview' })).toBeInTheDocument();
  });

  it('routes Generate fix through the fixed default model and sends no provider in Auto', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'anthropic', providerName: 'Anthropic', model: 'claude-haiku', effort: 'high' }));
    api.getActiveProvider.mockResolvedValue({ id: 'anthropic', name: 'Anthropic' });
    api.generatePipelineManuscriptFix.mockResolvedValue({
      fix: { find: 'She left.', replace: 'She left, but paused.' },
      comment: { ...comment, fix: { find: 'She left.', replace: 'She left, but paused.' } },
    });
    const view = renderEditor();
    await screen.findByText('My Series');
    expect(await screen.findByRole('button', { name: /Default model: Anthropic · claude-haiku · high/ })).toBeInTheDocument();

    revealFromIndex('The ending is abrupt');
    fireEvent.click(await screen.findByText('Generate fix'));
    await waitFor(() => expect(api.generatePipelineManuscriptFix).toHaveBeenCalledWith(
      'ser-1', 'mrc-1', { providerOverride: 'anthropic', modelOverride: 'claude-haiku', effortOverride: 'high' }, { silent: true },
    ));
    view.unmount();

    localStorage.removeItem('portos.defaultModel.browserPick');
    renderEditor();
    await screen.findByText('My Series');
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    revealFromIndex('The ending is abrupt');
    fireEvent.click(await screen.findByText('Generate fix'));
    await waitFor(() => expect(api.generatePipelineManuscriptFix).toHaveBeenCalledTimes(2));
    expect(api.generatePipelineManuscriptFix.mock.calls[1][2]).toEqual({ providerOverride: undefined, modelOverride: undefined });
  });

  it('re-runs the editorial review with the fixed default model and swaps in the returned comments', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'openai', providerName: 'OpenAI', model: 'gpt-5', effort: 'high' }));
    const fresh = { ...comment, id: 'mrc-2', problem: 'New pacing note' };
    api.analyzePipelineManuscriptCompleteness.mockResolvedValue({
      review: { schemaVersion: 1, comments: [comment, fresh] },
    });
    renderEditor();
    await screen.findByText('My Series');
    expect(await screen.findByRole('button', { name: /Default model: OpenAI · gpt-5 · high/ })).toBeInTheDocument();

    fireEvent.click(screen.getByText('Run editorial review'));

    expect(await screen.findByText('New pacing note')).toBeInTheDocument();
    expect(api.analyzePipelineManuscriptCompleteness).toHaveBeenCalledWith(
      'ser-1', { providerOverride: 'openai', modelOverride: 'gpt-5', effortOverride: 'high', mode: 'merge' }, { silent: true },
    );
    await waitFor(() => expect(screen.getByText(/2 open/)).toBeInTheDocument());
  });

  it('sends mode "fresh" when the Start fresh checkbox is checked', async () => {
    api.analyzePipelineManuscriptCompleteness.mockResolvedValue({
      review: { schemaVersion: 1, comments: [comment] },
    });
    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByLabelText(/Start fresh/i));
    fireEvent.click(screen.getByText('Run editorial review'));

    await waitFor(() => expect(api.analyzePipelineManuscriptCompleteness).toHaveBeenCalledWith(
      'ser-1', expect.objectContaining({ mode: 'fresh' }), { silent: true },
    ));
  });

  it('shows a chunk-count badge when the review ran in chunks (small context window)', async () => {
    api.analyzePipelineManuscriptCompleteness.mockResolvedValue({
      review: { schemaVersion: 1, comments: [comment] },
      chunked: true,
      chunkCount: 4,
    });
    renderEditor();
    await screen.findByText('My Series');

    expect(screen.queryByText(/Reviewed in/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Run editorial review'));

    expect(await screen.findByText('Reviewed in 4 chunks')).toBeInTheDocument();
  });

  it('does not show a chunk-count badge when the whole manuscript was reviewed at once', async () => {
    api.analyzePipelineManuscriptCompleteness.mockResolvedValue({
      review: { schemaVersion: 1, comments: [comment] },
      chunked: false,
      chunkCount: 1,
    });
    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByText('Run editorial review'));
    await waitFor(() => expect(api.analyzePipelineManuscriptCompleteness).toHaveBeenCalled());
    expect(screen.queryByText(/Reviewed in/)).not.toBeInTheDocument();
  });
});

describe('PipelineManuscriptEditor — generate-edits streamed review', () => {
  beforeEach(() => {
    MockEventSource.reset();
    // Stub for the whole describe — a deferred SSE-open effect can fire after the
    // test body returns (during RTL cleanup), so don't delete it per-test or that
    // late `new EventSource(url)` throws a ReferenceError.
    vi.stubGlobal('EventSource', MockEventSource);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('checkbox-on runs the streamed edits endpoint (not the sync findings-only path)', async () => {
    api.startPipelineManuscriptCompleteness.mockResolvedValue({ runId: 'cr-1', sseUrl: '/sse' });
    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByLabelText(/Generate edits for every finding/i));
    fireEvent.click(screen.getByText('Run editorial review'));

    await waitFor(() => expect(api.startPipelineManuscriptCompleteness).toHaveBeenCalledWith(
      'ser-1', expect.objectContaining({ mode: 'merge' }), { silent: true },
    ));
    expect(api.analyzePipelineManuscriptCompleteness).not.toHaveBeenCalled();
    // Let the deferred SSE-open effect flush + close inside the test (while the
    // EventSource stub is live) so it can't throw during teardown.
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    // Driving the mock stream by hand fires the EventSource handlers synchronously,
    // which call setState in useSseProgress — wrap in act() so those updates flush
    // inside the React lifecycle (no "not wrapped in act" warning).
    act(() => lastEs().emit({ type: 'canceled' }));
  });

  it('on the complete frame, re-fetches the review so comments arrive with fixes (diff + Accept, no Generate fix)', async () => {
    const withFix = {
      ...comment,
      fix: { find: 'She left.', replace: 'She left, but paused.', edits: [{ issueNumber: 1, issueId: 'iss-1', stageId: 'prose', find: 'She left.', replace: 'She left, but paused.' }] },
    };
    api.startPipelineManuscriptCompleteness.mockResolvedValue({ runId: 'cr-1', sseUrl: '/sse' });
    // First load returns the fix-less comment; the post-complete re-fetch returns
    // the comment with its pre-built fix.
    api.getPipelineManuscriptReview
      .mockResolvedValueOnce({ schemaVersion: 1, comments: [comment] })
      .mockResolvedValueOnce({ schemaVersion: 1, comments: [withFix] });

    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByLabelText(/Generate edits for every finding/i));
    fireEvent.click(screen.getByText('Run editorial review'));
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));

    // Drive the terminal frame; the editor re-fetches the review.
    act(() => lastEs().emit({ type: 'complete', openCount: 1, chunked: false, chunkCount: 1 }));
    await waitFor(() => expect(api.getPipelineManuscriptReview).toHaveBeenCalledTimes(2));

    // The comment now carries a fix → the in-context card shows Accept, not "Generate fix".
    revealFromIndex('The ending is abrupt');
    expect(await screen.findByDisplayValue('She left, but paused.')).toBeInTheDocument();
    expect(screen.getByText('Accept')).toBeInTheDocument();
    expect(screen.queryByText('Generate fix')).not.toBeInTheDocument();
  });

  it('a SECOND streamed review in the same session is not torn down by the prior run\'s stale terminal frame', async () => {
    api.startPipelineManuscriptCompleteness.mockResolvedValue({ runId: 'cr-1', sseUrl: '/sse' });
    api.getPipelineManuscriptReview.mockResolvedValue({ schemaVersion: 1, comments: [comment] });
    renderEditor();
    await screen.findByText('My Series');

    // Run 1: start, complete, re-fetch (getReview now called twice — initial + post-complete).
    fireEvent.click(screen.getByLabelText(/Generate edits for every finding/i));
    fireEvent.click(screen.getByText('Run editorial review'));
    await waitFor(() => expect(MockEventSource.instances.length).toBe(1));
    act(() => lastEs().emit({ type: 'complete', openCount: 1, chunked: false, chunkCount: 1 }));
    await waitFor(() => expect(api.getPipelineManuscriptReview).toHaveBeenCalledTimes(2));
    // Run 1's button is back to idle.
    await screen.findByText('Run editorial review');

    // Run 2: starting it must subscribe a fresh stream and STAY active — the
    // prior run's `complete` frame is still in useSseProgress's `latest` until
    // the resubscribe resets it, and without the reviewClosed gate the terminal
    // effect would consume that stale frame and tear run 2 down on start
    // (firing a spurious 3rd review re-fetch).
    fireEvent.click(screen.getByText('Run editorial review'));
    await waitFor(() => expect(MockEventSource.instances.length).toBe(2));
    // Button stays busy (run 2 in flight) and no stale re-fetch fired.
    await screen.findByText(/Starting editorial review|Drafting edits/);
    expect(api.getPipelineManuscriptReview).toHaveBeenCalledTimes(2);

    // Run 2's own complete frame drives the real re-fetch (3rd call).
    act(() => lastEs().emit({ type: 'complete', openCount: 1, chunked: false, chunkCount: 1 }));
    await waitFor(() => expect(api.getPipelineManuscriptReview).toHaveBeenCalledTimes(3));
  });

  it('recovers when the SSE stream dies without a terminal frame (button re-enables, review re-fetched)', async () => {
    api.startPipelineManuscriptCompleteness.mockResolvedValue({ runId: 'cr-1', sseUrl: '/sse' });
    api.getPipelineManuscriptReview.mockResolvedValue({ schemaVersion: 1, comments: [comment] });
    renderEditor();
    await screen.findByText('My Series');

    fireEvent.click(screen.getByLabelText(/Generate edits for every finding/i));
    fireEvent.click(screen.getByText('Run editorial review'));
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    // Mid-run the button is disabled (busy) showing progress text.
    await screen.findByText(/Starting editorial review|Drafting edits/);

    // Connection drops with no complete/canceled/error frame.
    act(() => lastEs().fail());

    // Recovery: button re-enables (no longer stuck) and the review is re-fetched.
    expect(await screen.findByText('Run editorial review')).toBeInTheDocument();
    await waitFor(() => expect(api.getPipelineManuscriptReview).toHaveBeenCalledTimes(2));
  });

  describe('unsaved-changes route guard (#3995)', () => {
    const twoIssues = {
      sections: [
        { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'Issue one body.' },
        { issueId: 'iss-2', number: 2, title: 'Two', stageId: 'prose', content: 'Issue two body.' },
      ],
      viewType: 'prose', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose'],
    };
    // Sections persist onBlur, so typing WITHOUT blurring is exactly the state
    // the guard exists to protect.
    const typeUnsaved = async (current, next) => {
      const area = await screen.findByDisplayValue(current);
      fireEvent.change(area, { target: { value: next } });
      return area;
    };
    const CONFIRM = 'Discard your unsaved manuscript edits?';

    it('blocks leaving the editor while a section has unsaved edits', async () => {
      const { router } = renderEditor('/pipeline/series/ser-1/manuscript/1');
      await typeUnsaved('The hero walked in. She left.', 'Edited but not blurred.');

      await act(async () => { await router.navigate('/dashboard'); });
      expect(await screen.findByText(CONFIRM)).toBeInTheDocument();
      expect(screen.queryByText('dashboard')).not.toBeInTheDocument();
    });

    it('discards the edits and runs the parked navigation', async () => {
      const { router } = renderEditor('/pipeline/series/ser-1/manuscript/1');
      await typeUnsaved('The hero walked in. She left.', 'Edited but not blurred.');
      await act(async () => { await router.navigate('/dashboard'); });

      fireEvent.click(await screen.findByText('Discard'));
      expect(await screen.findByText('dashboard')).toBeInTheDocument();
    });

    it('keeps the editor (and the edits) on cancel', async () => {
      const { router } = renderEditor('/pipeline/series/ser-1/manuscript/1');
      await typeUnsaved('The hero walked in. She left.', 'Edited but not blurred.');
      await act(async () => { await router.navigate('/dashboard'); });

      fireEvent.click(await screen.findByText('Keep editing'));
      await waitFor(() => expect(screen.queryByText(CONFIRM)).not.toBeInTheDocument());
      expect(screen.getByDisplayValue('Edited but not blurred.')).toBeInTheDocument();
      expect(screen.queryByText('dashboard')).not.toBeInTheDocument();
    });

    it('keeps the confirm down while the onBlur save of those edits is in flight', async () => {
      // Clicking a sidebar link blurs the textarea first, so the PATCH that
      // persists the edit is already running when the navigation parks.
      let resolveSave;
      api.savePipelineManuscriptSection.mockReturnValue(new Promise((res) => { resolveSave = res; }));
      const { router } = renderEditor('/pipeline/series/ser-1/manuscript/1');
      const area = await typeUnsaved('The hero walked in. She left.', 'Edited, then blurred.');
      fireEvent.blur(area);

      await act(async () => { await router.navigate('/dashboard'); });
      expect(screen.queryByText(CONFIRM)).not.toBeInTheDocument();
      expect(screen.queryByText('dashboard')).not.toBeInTheDocument();

      // The save lands, the draft settles clean, and the parked navigation runs.
      await act(async () => {
        resolveSave({ section: { issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content: 'Edited, then blurred.' } });
      });
      expect(await screen.findByText('dashboard')).toBeInTheDocument();
    });

    it('does not block an issue switch inside the editor (same splat route)', async () => {
      api.getPipelineManuscript.mockResolvedValue(twoIssues);
      renderEditor('/pipeline/series/ser-1/manuscript/1');
      await typeUnsaved('Issue one body.', 'Issue one, edited.');

      fireEvent.click(within(screen.getByRole('navigation', { name: 'Issues' })).getByRole('link', { name: /Issue 2/ }));
      expect(await screen.findByDisplayValue('Issue two body.')).toBeInTheDocument();
      expect(screen.queryByText(CONFIRM)).not.toBeInTheDocument();
    });

    it('shows discard confirm immediately when navigating away from a dirty tab while an unrelated tab is saving (#4004)', async () => {
      api.getPipelineManuscript.mockResolvedValue(twoIssues);
      const { router } = renderEditor('/pipeline/series/ser-1/manuscript/1');
      await typeUnsaved('Issue one body.', 'Issue one, edited.');

      fireEvent.click(within(screen.getByRole('navigation', { name: 'Issues' })).getByRole('link', { name: /Issue 2/ }));
      const area2 = await screen.findByDisplayValue('Issue two body.');

      let resolveSave2;
      api.savePipelineManuscriptSection.mockReturnValue(new Promise((res) => { resolveSave2 = res; }));
      fireEvent.change(area2, { target: { value: 'Issue two, saving.' } });
      fireEvent.blur(area2);

      await act(async () => { await router.navigate('/dashboard'); });

      expect(await screen.findByText(CONFIRM)).toBeInTheDocument();

      await act(async () => {
        resolveSave2({ section: { issueId: 'iss-2', number: 2, title: 'Two', stageId: 'prose', content: 'Issue two, saving.' } });
      });
    });
  });
});

// Section mutations (revert / accept / undo) resolve after the writer may have
// typed more — the response must not erase that newer draft (#9954).
describe('PipelineManuscriptEditor — mutation responses vs newer edits (#9954)', () => {
  const BASE = 'The hero walked in. She left.';
  const FIXED = 'The hero walked in. She left, but paused.';
  const fixed = { find: 'She left.', replace: 'She left, but paused.' };
  const fixComment = { ...comment, fix: fixed };
  const section = (content, extra = {}) => ({ issueId: 'iss-1', number: 1, title: 'One', stageId: 'prose', content, ...extra });
  const dirtyBadge = () => screen.queryByLabelText('Issue 1 has unsaved edits');
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };

  const openVersionsAndRevert = async () => {
    fireEvent.click(await screen.findByTitle('Show prior saved versions'));
    fireEvent.click(screen.getByRole('button', { name: /Revert/ }));
  };

  const mockRestore = (output = 'An older draft.') => {
    const held = deferred();
    api.restorePipelineStageVersion.mockReturnValue(held.promise);
    return { held, resolveWith: () => held.resolve({ stage: { output, runHistory: [{ runId: 'v1', createdAt: 't' }] } }) };
  };

  beforeEach(() => {
    api.getPipelineManuscript.mockResolvedValue({
      sections: [section(BASE, { versions: [{ runId: 'v1', createdAt: 't' }] })],
      viewType: 'prose', primaryStageId: 'prose', pinnedPrimary: 'prose', availableTypes: ['prose'],
    });
  });

  it('keeps text typed after Revert started, with the restored version as the new baseline', async () => {
    const restore = mockRestore();
    api.savePipelineManuscriptSection.mockResolvedValue({ section: section(`${BASE} More.`) });
    renderEditor();
    const ta = await screen.findByDisplayValue(BASE);
    await openVersionsAndRevert();
    await waitFor(() => expect(api.restorePipelineStageVersion).toHaveBeenCalled());

    fireEvent.change(ta, { target: { value: `${BASE} More.` } });
    expect(dirtyBadge()).toBeInTheDocument();
    await act(async () => { restore.resolveWith(); });

    expect(screen.getByDisplayValue(`${BASE} More.`)).toBe(ta);
    expect(dirtyBadge()).toBeInTheDocument();
    // Not auto-saved over the restore; the writer's own blur persists it.
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();
    fireEvent.blur(ta);
    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalledWith(
      'ser-1', 'iss-1', { stageId: 'prose', output: `${BASE} More.` }, { silent: true },
    ));
  });

  it('adopts the restored text and clears the dirty state when the buffer was not touched', async () => {
    const restore = mockRestore();
    renderEditor();
    await screen.findByDisplayValue(BASE);
    await openVersionsAndRevert();
    await act(async () => { restore.resolveWith(); });

    expect(await screen.findByDisplayValue('An older draft.')).toBeInTheDocument();
    expect(dirtyBadge()).not.toBeInTheDocument();
  });

  it('does not auto-save a kept draft over the server change: the next revert is blocked until it is saved', async () => {
    const restore = mockRestore();
    api.savePipelineManuscriptSection.mockResolvedValue({
      section: section(`${BASE} More.`, { versions: [{ runId: 'v1', createdAt: 't' }] }),
    });
    const toast = (await import('../components/ui/Toast')).default;
    renderEditor();
    const ta = await screen.findByDisplayValue(BASE);
    await openVersionsAndRevert();
    await waitFor(() => expect(api.restorePipelineStageVersion).toHaveBeenCalled());
    fireEvent.change(ta, { target: { value: `${BASE} More.` } });
    await act(async () => { restore.resolveWith(); });
    api.restorePipelineStageVersion.mockClear();

    fireEvent.click(screen.getByRole('button', { name: /Revert/ }));
    await act(async () => {});
    expect(api.restorePipelineStageVersion).not.toHaveBeenCalled();
    expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/kept draft/));

    // Once the writer saves it themselves the block lifts.
    fireEvent.blur(ta);
    await waitFor(() => expect(dirtyBadge()).not.toBeInTheDocument());
    mockRestore();
    fireEvent.click(screen.getByRole('button', { name: /Revert/ }));
    await waitFor(() => expect(api.restorePipelineStageVersion).toHaveBeenCalled());
  });

  it('saves an unblurred draft before reverting, and aborts the revert when that save fails', async () => {
    api.savePipelineManuscriptSection.mockRejectedValue(new Error('disk full'));
    renderEditor();
    const ta = await screen.findByDisplayValue(BASE);
    fireEvent.click(await screen.findByTitle('Show prior saved versions'));
    fireEvent.change(ta, { target: { value: `${BASE} Draft.` } });
    fireEvent.click(screen.getByRole('button', { name: /Revert/ }));

    await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalled());
    await act(async () => {});
    expect(api.restorePipelineStageVersion).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue(`${BASE} Draft.`)).toBeInTheDocument();
    expect(dirtyBadge()).toBeInTheDocument();
  });

  describe('accepting a fix', () => {
    const openCardInLive = async () => {
      const ta = await screen.findByDisplayValue(BASE);
      const idx = BASE.indexOf('She left.') + 2;
      ta.selectionStart = idx; ta.selectionEnd = idx;
      fireEvent.click(ta);
      await screen.findByText('Editorial note');
      return ta;
    };
    const acceptResult = () => ({
      comment: { ...fixComment, status: 'accepted' },
      section: section(FIXED, { versions: [{ runId: 'v2', createdAt: 't' }] }),
    });

    beforeEach(() => {
      api.getPipelineManuscriptReview.mockResolvedValue({ schemaVersion: 1, comments: [fixComment] });
    });

    it('keeps prose typed in Live while Accept is pending; the fixed text becomes the baseline', async () => {
      const held = deferred();
      api.acceptPipelineManuscriptFix.mockReturnValue(held.promise);
      renderEditor();
      const ta = await openCardInLive();
      fireEvent.click(screen.getByText('Accept'));
      await waitFor(() => expect(api.acceptPipelineManuscriptFix).toHaveBeenCalled());

      fireEvent.change(ta, { target: { value: `${BASE} Appended.` } });
      await act(async () => { held.resolve(acceptResult()); });

      expect(screen.getByDisplayValue(`${BASE} Appended.`)).toBe(ta);
      expect(dirtyBadge()).toBeInTheDocument();
      expect(api.savePipelineManuscriptSection).not.toHaveBeenCalled();
    });

    it('adopts the fixed text and marks the section clean when nothing was typed', async () => {
      api.acceptPipelineManuscriptFix.mockResolvedValue(acceptResult());
      renderEditor();
      await openCardInLive();
      fireEvent.click(screen.getByText('Accept'));

      expect(await screen.findByDisplayValue(FIXED)).toBeInTheDocument();
      expect(dirtyBadge()).not.toBeInTheDocument();
    });

    it('persists an unblurred draft before the server applies the fix, and blocks Accept when that save fails', async () => {
      api.savePipelineManuscriptSection.mockRejectedValue(new Error('offline'));
      renderEditor();
      const ta = await openCardInLive();
      fireEvent.change(ta, { target: { value: `${BASE} Draft.` } });
      fireEvent.click(screen.getByText('Accept'));

      await waitFor(() => expect(api.savePipelineManuscriptSection).toHaveBeenCalledWith(
        'ser-1', 'iss-1', { stageId: 'prose', output: `${BASE} Draft.` }, { silent: true },
      ));
      await act(async () => {});
      expect(api.acceptPipelineManuscriptFix).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue(`${BASE} Draft.`)).toBeInTheDocument();
    });

    it('keeps text typed while the toast Undo is pending', async () => {
      api.acceptPipelineManuscriptFix.mockResolvedValue(acceptResult());
      const held = deferred();
      api.undoPipelineManuscriptFix.mockReturnValue(held.promise);
      const toast = (await import('../components/ui/Toast')).default;
      renderEditor();
      await openCardInLive();
      fireEvent.click(screen.getByText('Accept'));
      const ta = await screen.findByDisplayValue(FIXED);

      const render = toast.mock.calls.map((c) => c[0]).find((arg) => typeof arg === 'function');
      const { getByRole } = (await import('@testing-library/react')).render(render({ id: 't1' }));
      fireEvent.click(getByRole('button', { name: /Undo/ }));
      await waitFor(() => expect(api.undoPipelineManuscriptFix).toHaveBeenCalled());

      fireEvent.change(ta, { target: { value: `${FIXED} Later.` } });
      await act(async () => {
        held.resolve({ comment: fixComment, section: section(BASE, { versions: [] }) });
      });

      expect(screen.getByDisplayValue(`${FIXED} Later.`)).toBe(ta);
      expect(dirtyBadge()).toBeInTheDocument();
    });
  });
});
