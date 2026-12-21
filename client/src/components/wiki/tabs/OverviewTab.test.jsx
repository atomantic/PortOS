import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../../lib/router/index.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import OverviewTab from './OverviewTab';
import BrowseTab from './BrowseTab';
import { getCosJobs, triggerCosJob } from '../../../services/apiAgents.js';
import { createNote, getNote } from '../../../services/apiNotes.js';

vi.mock('../../../services/apiAgents.js');
vi.mock('../../../services/apiNotes.js');

const stats = { rawSources: 0, total: 0 };

function renderTab(allNotes = []) {
  return render(
    <MemoryRouter>
      <OverviewTab vaultId="v1" stats={stats} notes={[]} allNotes={allNotes} onRefresh={() => {}} />
    </MemoryRouter>
  );
}

const LINT_NOTE = [{ path: 'wiki/lint-report.md', name: 'lint-report', folder: 'wiki', modifiedAt: '2026-05-10T00:00:00.000Z' }];

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname + loc.search}</div>;
}

describe('OverviewTab empty Health Report', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says maintenance is off and links to System Tasks when the job is disabled', async () => {
    getCosJobs.mockResolvedValue({ jobs: [{ id: 'job-wiki-maintenance', enabled: false }] });
    renderTab();
    expect(await screen.findByText(/Weekly wiki maintenance is off/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'System Tasks' }).getAttribute('href')).toBe('/cos/jobs');
    expect(screen.queryByText(/will generate/)).toBeNull();
  });

  it('shows the next run when the job is enabled', async () => {
    getCosJobs.mockResolvedValue({
      jobs: [{ id: 'job-wiki-maintenance', enabled: true, nextRunAt: '2030-01-06T03:00:00.000Z' }],
    });
    renderTab();
    expect(await screen.findByText(/Weekly wiki maintenance is on/)).toBeTruthy();
    expect(screen.getByText(/next run/)).toBeTruthy();
    expect(getCosJobs).toHaveBeenCalledWith({ silent: true, view: 'summary' });
  });

  it('reports unavailable status instead of off when the jobs request fails', async () => {
    getCosJobs.mockRejectedValue(new Error('boom'));
    renderTab();
    await waitFor(() => expect(screen.getByText(/status is unavailable/)).toBeTruthy());
    expect(screen.queryByText(/is off/)).toBeNull();
  });
});

describe('OverviewTab Health Report', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCosJobs.mockResolvedValue({ jobs: [] });
  });

  it('renders the lint report as Markdown and keeps the whole body past 2,000 characters', async () => {
    const tail = 'FINAL-FINDING-AFTER-2000-CHARS';
    const body = '# Wiki Lint Report\n\n**Zero structural issues**\n\n' + 'filler line.\n'.repeat(300) + tail;
    getNote.mockResolvedValue({ content: body, modifiedAt: '2026-05-10T00:00:00.000Z' });
    const { container } = renderTab(LINT_NOTE);
    expect(await screen.findByRole('heading', { name: 'Wiki Lint Report' })).toBeTruthy();
    expect(container.querySelector('strong').textContent).toBe('Zero structural issues');
    expect(screen.queryByText(/\*\*/)).toBeNull();
    expect(container.textContent).toContain(tail);
    expect(getNote).toHaveBeenCalledWith('v1', 'wiki/lint-report.md', { silent: true });
  });

  it('opens the full report in the Browse tab', async () => {
    getNote.mockResolvedValue({ content: '# Report', modifiedAt: '2026-05-10T00:00:00.000Z' });
    render(
      <MemoryRouter initialEntries={['/wiki/overview']}>
        <OverviewTab vaultId="v1" stats={stats} notes={[]} allNotes={LINT_NOTE} onRefresh={() => {}} />
        <LocationProbe />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Open full report' }));
    expect(screen.getByTestId('location').textContent).toBe('/wiki/browse?note=wiki%2Flint-report.md');
  });

  it('shows a retry state when the read fails, and retry reloads the report', async () => {
    getNote.mockRejectedValueOnce(new Error('boom'));
    getNote.mockResolvedValueOnce({ content: '# Recovered', modifiedAt: '2026-05-10T00:00:00.000Z' });
    renderTab(LINT_NOTE);
    expect(await screen.findByText("Couldn't load the health report")).toBeTruthy();
    expect(screen.queryByText('No lint report yet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Recovered' })).toBeTruthy();
  });

  it('drops a superseded response that resolves after the vault has switched', async () => {
    let resolveFirst;
    getNote
      .mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }))
      .mockResolvedValueOnce({ content: '# Vault B report', modifiedAt: '2026-05-10T00:00:00.000Z' });
    const tree = (vaultId) => (
      <MemoryRouter>
        <OverviewTab vaultId={vaultId} stats={stats} notes={[]} allNotes={LINT_NOTE} onRefresh={() => {}} />
      </MemoryRouter>
    );
    const { rerender } = render(tree('v1'));
    await waitFor(() => expect(getNote).toHaveBeenCalledTimes(1));
    rerender(tree('v2'));
    expect(await screen.findByRole('heading', { name: 'Vault B report' })).toBeTruthy();
    resolveFirst({ content: '# Vault A report', modifiedAt: '2026-05-10T00:00:00.000Z' });
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByRole('heading', { name: 'Vault A report' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Vault B report' })).toBeTruthy();
  });

  it('shows the empty state, not an error, when no lint report exists', async () => {
    renderTab([]);
    expect(await screen.findByText('No lint report yet')).toBeTruthy();
    expect(screen.queryByText("Couldn't load the health report")).toBeNull();
    expect(getNote).not.toHaveBeenCalled();
  });

  it('uses consistent h2 headings across peer cards and 44px button affordance for Refresh', async () => {
    renderTab([]);
    await screen.findByText(/Weekly wiki maintenance is off/);
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(['Quick Actions', 'Recent Activity', 'Health Report']);

    const refresh = screen.getByRole('button', { name: 'Refresh' });
    expect(refresh.className).toContain('min-h-[44px]');
    expect(refresh.className).toContain('min-w-[44px]');
    expect(refresh.className).toContain('border');
  });
});

describe('OverviewTab workbench actions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getCosJobs.mockResolvedValue({ jobs: [] });
  });

  it('runs maintenance only on click and disables the control while the trigger is pending', async () => {
    let complete;
    triggerCosJob.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    renderTab();
    await screen.findByText('Weekly wiki maintenance is off.');
    expect(triggerCosJob).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Run maintenance now' }));
    expect(triggerCosJob).toHaveBeenCalledWith('job-wiki-maintenance', { silent: true });
    expect(screen.getByRole('button', { name: 'Starting maintenance…' })).toBeDisabled();
    await act(async () => { complete({ started: true }); });
    expect(screen.getByRole('button', { name: 'Run maintenance now' })).toBeEnabled();
  });

  function renderOverviewAndBrowse() {
    const props = { vaultId: 'v1', notes: [], rawNotes: [], allNotes: [], onRefresh: vi.fn() };
    return render(
      <MemoryRouter initialEntries={['/wiki/overview?vault=v1&note=wiki%2Findex.md']}>
        <Routes>
          <Route path="/wiki/overview" element={<OverviewTab {...props} stats={{ ...stats, comparisons: 0 }} />} />
          <Route path="/wiki/browse" element={<BrowseTab {...props} onNoteCreated={vi.fn()} />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    );
  }

  it.each([
    ['Comparisons', 'wiki%2Fcomparisons'],
    ['Raw Sources', 'raw'],
  ])('opens %s focused and expanded, preserving the vault', async (label, folder) => {
    renderOverviewAndBrowse();
    fireEvent.click(screen.getByRole('button', { name: `0 ${label}` }));
    expect(screen.getByTestId('location')).toHaveTextContent(`/wiki/browse?vault=v1&folder=${folder}`);
    expect(await screen.findByRole('button', { name: `${label} 0` })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Select a page to view')).toBeInTheDocument();
  });

  it('opens the creation dialog with Raw Sources selected and edits the resulting note', async () => {
    renderOverviewAndBrowse();
    fireEvent.click(screen.getByRole('button', { name: 'Add raw source' }));
    expect(screen.getByRole('dialog', { name: 'Add raw source' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('raw');
    const content = '---\ntype: raw\n---\n\n# Field Notes\n';
    createNote.mockResolvedValue({ path: 'raw/field-notes.md', name: 'field-notes', content });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Field Notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create page' }));
    expect(await screen.findByRole('textbox', { name: 'Note content' })).toHaveValue(content);
    expect(createNote).toHaveBeenCalledWith('v1', 'raw/field-notes.md', content, { silent: true });
  });
});
