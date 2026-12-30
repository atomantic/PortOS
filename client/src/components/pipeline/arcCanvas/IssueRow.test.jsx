import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';
import { updatePipelineIssue } from '../../../services/apiPipeline.js';
import IssueRow from './IssueRow.jsx';

vi.mock('../../../services/apiPipeline.js', async (importOriginal) => ({
  ...await importOriginal(),
  deletePipelineIssue: vi.fn(),
  updatePipelineIssue: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../../MediaImage', () => ({
  default: ({ src, alt }) => <img src={src} alt={alt} />,
}));

const seasons = [
  { id: 'sea-1', number: 1, title: 'Volume 1' },
  { id: 'sea-2', number: 2, title: 'Volume 2' },
];

const baseIssue = {
  id: 'iss-1',
  seriesId: 'ser-1',
  number: 1,
  title: 'Pilot',
  status: 'draft',
  seasonId: 'sea-1',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('IssueRow cover rendering', () => {
  beforeEach(() => vi.resetAllMocks());

  it('renders cover art from summary issue.cover without stages', () => {
    const summaryIssue = {
      ...baseIssue,
      cover: { filename: 'summary-cover.png', script: 'Hero shot' },
      hasTextContent: true,
    };
    render(
      <MemoryRouter>
        <ul>
          <IssueRow issue={summaryIssue} seasons={seasons} onIssuesUpdate={vi.fn()} />
        </ul>
      </MemoryRouter>,
    );
    const img = screen.getByRole('img', { name: 'Pilot cover' });
    expect(img).toHaveAttribute('src', '/data/images/summary-cover.png');
  });

  it('falls back to issue.stages.comicPages.cover for full records', () => {
    const fullIssue = {
      ...baseIssue,
      stages: {
        comicPages: { cover: { finalImage: { filename: 'full-cover.png' } } },
      },
    };
    render(
      <MemoryRouter>
        <ul>
          <IssueRow issue={fullIssue} seasons={seasons} onIssuesUpdate={vi.fn()} />
        </ul>
      </MemoryRouter>,
    );
    const img = screen.getByRole('img', { name: 'Pilot cover' });
    expect(img).toHaveAttribute('src', '/data/images/full-cover.png');
  });

  it('renders placeholder when summary cover is null and keeps cover after updatePipelineIssue splices a full issue', async () => {
    const summaryIssue = { ...baseIssue, cover: null, hasTextContent: false };
    const patchedFull = {
      ...baseIssue,
      seasonId: 'sea-2',
      stages: {
        comicPages: { cover: { filename: 'patched-cover.png' } },
      },
    };
    updatePipelineIssue.mockResolvedValueOnce(patchedFull);

    let currentIssues = [summaryIssue];
    const onIssuesUpdate = vi.fn((updater) => {
      currentIssues = updater(currentIssues);
    });

    const { rerender } = render(
      <MemoryRouter>
        <ul>
          <IssueRow issue={currentIssues[0]} seasons={seasons} onIssuesUpdate={onIssuesUpdate} />
        </ul>
      </MemoryRouter>,
    );
    expect(screen.getByText('No cover')).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Season'), { target: { value: 'sea-2' } });
    });
    expect(onIssuesUpdate).toHaveBeenCalledTimes(1);
    expect(currentIssues[0]).toEqual(patchedFull);

    rerender(
      <MemoryRouter>
        <ul>
          <IssueRow issue={currentIssues[0]} seasons={seasons} onIssuesUpdate={onIssuesUpdate} />
        </ul>
      </MemoryRouter>,
    );
    const img = screen.getByRole('img', { name: 'Pilot cover' });
    expect(img).toHaveAttribute('src', '/data/images/patched-cover.png');
  });
});
