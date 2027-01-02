import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../services/apiSystem.js', async original => ({ ...await original(), getSettings: vi.fn(async () => ({})) }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a>, useNavigate: () => vi.fn() }));

const { default: FilmChapters } = await import('./FilmChapters.jsx');

const cut = { projectId: 'cut-1', name: 'Cut one', draftId: 'draft-a', contentHash: 'hash-1', soundtrackRevision: 2, finishingRevision: 3, createdAt: '2026-12-01T00:00:00.000Z' };
const plan = { issues: [], scenes: [], chapters: [], sections: [] };
const revisionAfter = (overrides = {}) => ({ id: 'draft-b', contentHash: 'hash-1', soundtrack: { revision: 2 }, finishing: { revision: 3 }, ...overrides });

const renderChapters = (revision, cuts = [cut]) => render(
  <FilmChapters workId="work-1" workTitle="Film" body="" plan={plan} revision={revision} cuts={cuts} updateCuts={vi.fn()} onChange={() => {}} onJump={() => {}} />,
);

describe('FilmChapters cut staleness (#25005)', () => {
  it('keeps a cut current after New version copies the body and revisions', () => {
    renderChapters(revisionAfter());
    expect(screen.getByText('Cut one', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/Earlier edit/)).toBeNull();
  });

  it('marks a cut stale once the script content changes', () => {
    renderChapters(revisionAfter({ contentHash: 'hash-2' }));
    expect(screen.getByText(/Changes since the last full cut · script or take list/)).toBeInTheDocument();
  });
});

describe('FilmChapters: a cut without an MP4 (#28730)', () => {
  it('says it is prepared, and calls it the current cut only once it has an MP4', () => {
    const { unmount } = renderChapters(revisionAfter(), [{ ...cut, managed: true }]);
    expect(screen.getByText(/Prepared, not rendered yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Current cut/)).toBeNull();
    unmount();
    renderChapters(revisionAfter(), [{ ...cut, managed: true, lastRender: { historyId: 'r1', at: '2026-12-02T00:00:00.000Z', filename: 'film.mp4' } }]);
    expect(screen.getByText(/Current cut/)).toBeInTheDocument();
    expect(screen.queryByText(/Prepared, not rendered yet/)).toBeNull();
  });
});

it('tells two cuts of the same name and day apart by their time', () => {
  renderChapters(revisionAfter(), [{ ...cut, createdAt: '2026-12-01T10:41:00' }, { ...cut, projectId: 'cut-2', createdAt: '2026-12-01T10:07:00' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
  expect(screen.getByText(/10:41/)).toBeInTheDocument();
  expect(screen.getByText(/10:07/)).toBeInTheDocument();
});

it('never dates a teaser against later film changes (#28339)', () => {
  renderChapters(revisionAfter({ contentHash: 'hash-2' }), [{ ...cut, name: 'Film teaser', independent: true, copy: true, shotIds: ['a'] }]);
  fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
  expect(screen.getByText('Film teaser')).toBeInTheDocument();
  expect(screen.queryByText(/Earlier edit/)).toBeNull();
});
