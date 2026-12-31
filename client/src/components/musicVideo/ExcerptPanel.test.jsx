/**
 * Social cuts in the excerpt panel (#9280): a composition-document project can
 * render an excerpt at another frame with faded edges, and a suggested hook
 * renders as a vertical cut in one click. A footage project keeps the plain
 * range-only control (it has no frame of its own to re-lay-out).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../services/apiMusicVideo.js', () => ({ getMusicVideoSocialCuts: vi.fn() }));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

import { getMusicVideoSocialCuts } from '../../services/apiMusicVideo.js';
import ExcerptPanel from './ExcerptPanel.jsx';

const documentProject = { id: 'mv-1', name: 'Example Song', composition: { mode: 'document' }, audioAnalysis: { durationSec: 90 } };

function renderPanel(project, startExcerpt = vi.fn()) {
  render(<ExcerptPanel project={project} rendering={false} progress={0} excerpts={[]} startExcerpt={startExcerpt} />);
  return startExcerpt;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
});

it('shows draft creation in browser-local time, including the local calendar day', () => {
  const createdAt = new Date(2026, 0, 2, 23, 45).toISOString();
  render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
    { id: 'local-draft', status: 'complete', filename: 'draft.mp4', startSec: 0, endSec: 12, createdAt },
  ]} startExcerpt={vi.fn()} />);
  const expected = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(createdAt));
  expect(screen.getByText(`Draft · approval is separate · ${expected}`)).toBeVisible();
  expect(screen.queryByText(/ UTC$/)).toBeNull();
});

it('keeps a draft with an invalid creation timestamp viewable', () => {
  render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
    { id: 'invalid-date', status: 'complete', filename: 'draft.mp4', startSec: 0, endSec: 12, createdAt: 'invalid' },
  ]} startExcerpt={vi.fn()} />);
  expect(screen.getByText('Draft · approval is separate · Unknown time')).toBeVisible();
});

describe('ExcerptPanel social cuts (#9280)', () => {
  it('renders the chosen range at another frame with faded audio edges', () => {
    const start = renderPanel(documentProject);
    fireEvent.change(screen.getByLabelText('Frame'), { target: { value: '9:16' } });
    fireEvent.click(screen.getByLabelText('Fade audio edges'));
    fireEvent.click(screen.getByRole('button', { name: /Render excerpt/ }));
    expect(start).toHaveBeenCalledWith(0, 15, { aspect: '9:16', fade: true });
  });

  it('renders a suggested hook as a vertical faded cut', async () => {
    getMusicVideoSocialCuts.mockResolvedValue({ suggestions: [{ startSec: 43.5, endSec: 62.4, score: 0.8, label: 'the chorus line', reasons: ['chorus', 'sings the title'], openingShot: { label: 'Lead at window', offsetSec: 0.25 } }] });
    const start = renderPanel(documentProject);
    fireEvent.click(screen.getByRole('button', { name: /Suggest hooks/ }));
    await waitFor(() => expect(screen.getByText(/the chorus line/)).toBeTruthy());
    expect(screen.getByText('Planned opening: Lead at window (0.250s into shot)')).toBeVisible();
    expect(screen.getByText(/not a visual score/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Use range' }));
    expect(screen.getByLabelText('Start (sec)')).toHaveValue(43.5);
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Render 9:16' }));
    expect(start).toHaveBeenCalledWith(43.5, 62.4, { aspect: '9:16', fade: true });
  });

  it('keeps a footage project to its own frame', () => {
    const start = renderPanel({ ...documentProject, composition: { mode: 'concat' } });
    expect(screen.queryByLabelText('Frame')).toBeNull();
    expect(screen.queryByRole('button', { name: /Suggest hooks/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Render excerpt/ }));
    expect(start).toHaveBeenCalledWith(0, 15, undefined);
  });
});


it('keeps the current draft visible while retaining stale and failed attempts behind history', () => {
  const current = { id: 'current', status: 'complete', filename: 'current.mp4', startSec: 0, endSec: 12, dependencyState: { status: 'current' } };
  render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
    { ...current, id: 'older', filename: 'older.mp4', dependencyState: { status: 'stale' } }, current,
    { id: 'failed', status: 'error', error: 'Render interrupted: encoder input closed', startSec: 0, endSec: 12 },
  ]} startExcerpt={vi.fn()} />);
  expect(screen.getByRole('list', { name: 'Current draft and active renders' })).toHaveTextContent('Matches current inputs');
  const history = screen.getByText('Earlier and failed attempts (2)').closest('details');
  expect(history.open).toBe(false);
  expect(screen.getByRole('status')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Latest draft attempt failed: Render interrupted');
  fireEvent.click(screen.getByText('Earlier and failed attempts (2)'));
  expect(history.open).toBe(true);
  expect(screen.getByText('Made before later changes · re-render this range to see them')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Render interrupted');
});

it('explains an occupied render slot without attributing another project’s progress to this project', () => {
  const start = vi.fn();
  render(<ExcerptPanel project={documentProject} occupied rendering={false} progress={0} excerpts={[]} startExcerpt={start} />);
  const button = screen.getByRole('button', { name: /Render excerpt/ });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(start).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent('another project');
  expect(screen.queryByText(/Rendering draft/)).toBeNull();
});

it('does not mislabel current footage after it has been approved as production proof', () => {
  render(<ExcerptPanel project={{ ...documentProject, productionReview: { proof: { excerptId: 'proof' }, approvals: { proof: { excerptId: 'proof' } } } }} rendering={false} progress={0} excerpts={[
    { id: 'proof', status: 'complete', filename: 'example.mp4', startSec: 0, endSec: 12, dependencyState: { status: 'current' } },
  ]} startExcerpt={vi.fn()} />);
  expect(screen.getByText(/Matches current inputs/)).toHaveTextContent('production approval is separate');
  expect(screen.queryByText(/unapproved draft/)).toBeNull();
});

describe('ExcerptPanel roles and deletion (#10148)', () => {
  const done = (id, extra = {}) => ({ id, status: 'complete', filename: `${id}.mp4`, startSec: 0, endSec: 12, dependencyState: { status: 'current' }, ...extra });

  it('keeps a range\'s newest render visible even when later changes made it out of date', () => {
    render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
      done('opening', { startSec: 0, endSec: 72, dependencyState: { status: 'stale' } }),
      { id: 'failed', status: 'error', error: 'boom', startSec: 0, endSec: 72 },
    ]} startExcerpt={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Current draft and active renders' });
    expect(list).toHaveTextContent('Made before later changes · re-render this range to see them');
    expect(screen.getByText('Earlier and failed attempts (1)')).toBeTruthy();
  });

  it('keeps the newest draft of every range visible, first and above the render form', () => {
    render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
      done('opening-old', { startSec: 0, endSec: 72 }), done('opening', { startSec: 0, endSec: 72 }), done('chorus', { startSec: 135, endSec: 196 }),
    ]} startExcerpt={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Current draft and active renders' });
    // Both ranges stay in view; only the older render of the opening goes to history.
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent.slice(0, 13))).toEqual(['2:15.0 – 3:16', '0:00.0 – 1:12']);
    expect(screen.getByText('Earlier and failed attempts (1)')).toBeTruthy();
    // The renders come before the controls that make a new one.
    expect(list.compareDocumentPosition(screen.getByRole('button', { name: /Render excerpt/ })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the review draft visible when a newer social cut renders, and badges both', () => {
    render(<ExcerptPanel project={documentProject} rendering={false} progress={0}
      excerpts={[done('draft'), done('social', { aspect: '9:16' })]} startExcerpt={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Current draft and active renders' });
    expect(list).toHaveTextContent('Social cut');
    expect(list).toHaveTextContent('Draft');
    expect(screen.queryByText(/Earlier and failed attempts/)).toBeNull();
  });

  it('labels the registered proof and offers no delete for it', () => {
    const project = { ...documentProject, productionReview: { proof: { excerptId: 'p1' } } };
    render(<ExcerptPanel project={project} rendering={false} progress={0}
      excerpts={[done('p1')]} startExcerpt={vi.fn()} />);
    expect(screen.getByText('Proof')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  });

  it('requires a second click to delete an ordinary excerpt and restores focus on Escape', () => {
    const deleteExcerpt = vi.fn();
    render(<ExcerptPanel project={documentProject} rendering={false} progress={0}
      excerpts={[done('d1')]} startExcerpt={vi.fn()} deleteExcerpt={deleteExcerpt} />);
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    expect(deleteExcerpt).not.toHaveBeenCalled();
    const group = screen.getByRole('group', { name: /Confirm delete excerpt/i });
    group.focus();
    fireEvent.keyDown(group, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /Confirm delete excerpt/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Delete/ })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    expect(deleteExcerpt).toHaveBeenCalledWith('d1');
  });
});

describe('draft problems (#24588)', () => {
  const project = { ...documentProject, scenes: [
    { sceneId: 'a', order: 0, startSec: 0, endSec: 4 },
    { sceneId: 'b', order: 1, startSec: 4, endSec: 8 },
    { sceneId: 'c', order: 2, startSec: 8, endSec: 12 },
  ] };
  const excerpts = [{ id: 'mve-p', status: 'complete', filename: 'draft.mp4', startSec: 0, endSec: 12, problems: [
    { sceneId: 'a', kind: 'held', shortBySec: 1.2 }, { sceneId: 'b', kind: 'still' }, { sceneId: 'c', kind: 'missing' },
    { sceneId: 'b', kind: 'untimed' },
  ] }];

  it('lists each held, stand-in and blank shot as a link to its card', () => {
    const onEditShot = vi.fn();
    render(<ExcerptPanel project={project} rendering={false} progress={0} excerpts={excerpts} startExcerpt={vi.fn()} onEditShot={onEditShot} />);
    const list = screen.getByTestId('draft-problems');
    expect(list.textContent).toContain('Shot 1 held 1.2 s');
    expect(list.textContent).toContain('Shot 2 shows its still');
    expect(list.textContent).toContain('Shot 3 has no picture');
    expect(list.textContent).toContain('Shot 2 has no start and end time, so it was left out');
    fireEvent.click(within(list).getAllByRole('button', { name: 'Shot 2' })[0]);
    expect(onEditShot).toHaveBeenCalledWith('b');
  });

  it('shows nothing for an excerpt that recorded no problems', () => {
    render(<ExcerptPanel project={project} rendering={false} progress={0} excerpts={[{ ...excerpts[0], problems: [] }]} startExcerpt={vi.fn()} />);
    expect(screen.queryByTestId('draft-problems')).toBeNull();
  });
});

describe('ExcerptPanel contact sheet', () => {
  const withSheet = { id: 'sheet', status: 'complete', filename: 'sheet.mp4', contactSheetFilename: 'sheet-contact.png', startSec: 0, endSec: 12 };

  it('loads no image while collapsed, then mounts a bounded WebP with a full-size link once opened', async () => {
    const { container } = render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[withSheet]} startExcerpt={vi.fn()} />);
    expect(container.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByText('Contact sheet (cut/cue frames)'));
    const img = await screen.findByAltText(/contact sheet/i);
    expect(img.getAttribute('src')).toBe('/data/video-poster-thumbnails/sheet-contact.webp');
    expect(screen.getByRole('link', { name: 'Open full-size sheet' }).getAttribute('href')).toBe('/data/video-thumbnails/sheet-contact.png');
  });
});

it('shows the notes of an imported excerpt that came without its video', () => {
  render(<ExcerptPanel project={documentProject} rendering={false} progress={0} excerpts={[
    { id: 'imported', startSec: 4, endSec: 9, aspect: '16:9', status: 'complete', filename: null, notes: [{ id: 'n1', atSec: 1, note: 'The hand is wrong', verdict: 'flagged' }] },
  ]} />);
  const current = within(screen.getByRole('list', { name: 'Current draft and active renders' }));
  expect(current.getByText('The hand is wrong')).toBeInTheDocument();
  expect(current.getByText(/carried these notes without the video/)).toBeInTheDocument();
  expect(current.queryByRole('button', { name: 'Jump to this moment' })).not.toBeInTheDocument();
});

it('shows one RenderPracticeOffer while excerpts are rendering and hides it once complete', async () => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  try {
    const { rerender } = render(<ExcerptPanel project={documentProject} rendering progress={30} activeRenderId="ex-1" excerpts={[
      { id: 'ex-1', status: 'rendering', startSec: 0, endSec: 10 },
      { id: 'ex-2', status: 'rendering', startSec: 10, endSec: 20 },
    ]} cancelExcerpt={vi.fn()} startExcerpt={vi.fn()} />);
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
    await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

    rerender(<ExcerptPanel project={documentProject} rendering={false} progress={100} excerpts={[
      { id: 'ex-1', status: 'complete', filename: 'ex-1.mp4', startSec: 0, endSec: 10 },
    ]} startExcerpt={vi.fn()} />);
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
