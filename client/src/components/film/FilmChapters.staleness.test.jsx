import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const listFilmCuts = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiFilm.js', () => ({ createFilmChapterCut: vi.fn(), exportFilmOtio: vi.fn(), listFilmCuts }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a>, useNavigate: () => vi.fn() }));

const { default: FilmChapters } = await import('./FilmChapters.jsx');

const cut = { projectId: 'cut-1', name: 'Cut one', draftId: 'draft-a', contentHash: 'hash-1', soundtrackRevision: 2, finishingRevision: 3, createdAt: '2026-12-01T00:00:00.000Z' };
const plan = { issues: [], scenes: [], chapters: [], sections: [] };
const revisionAfter = (overrides = {}) => ({ id: 'draft-b', contentHash: 'hash-1', soundtrack: { revision: 2 }, finishing: { revision: 3 }, ...overrides });

const renderChapters = (revision) => render(
  <FilmChapters workId="work-1" workTitle="Film" body="" plan={plan} revision={revision} onChange={() => {}} onJump={() => {}} />,
);

describe('FilmChapters cut staleness (#25005)', () => {
  it('keeps a cut current after New version copies the body and revisions', async () => {
    listFilmCuts.mockResolvedValueOnce([cut]);
    renderChapters(revisionAfter());
    await waitFor(() => expect(screen.getByText('Cut one', { exact: false })).toBeTruthy());
    expect(screen.queryByText('Stale')).toBeNull();
  });

  it('marks a cut stale once the script content changes', async () => {
    listFilmCuts.mockResolvedValueOnce([cut]);
    renderChapters(revisionAfter({ contentHash: 'hash-2' }));
    await waitFor(() => expect(screen.getByText('Stale')).toBeTruthy());
  });
});

it('tells two cuts of the same name and day apart by their time', async () => {
  listFilmCuts.mockResolvedValueOnce([{ ...cut, createdAt: '2026-12-01T10:41:00' }, { ...cut, projectId: 'cut-2', createdAt: '2026-12-01T10:07:00' }]);
  renderChapters(revisionAfter());
  expect(await screen.findByText(/10:41/)).toBeTruthy();
  expect(screen.getByText(/10:07/)).toBeTruthy();
});
