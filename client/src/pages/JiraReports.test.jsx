import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getJiraReport: vi.fn(),
  getJiraReports: vi.fn(),
  generateJiraReport: vi.fn(),
  getApps: vi.fn(),
}));

vi.mock('../services/apiJira.js', () => ({
  getJiraReport: api.getJiraReport,
  getJiraReports: api.getJiraReports,
  generateJiraReport: api.generateJiraReport,
}));
vi.mock('../services/apiApps.js', () => ({ getApps: api.getApps }));
vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import JiraReports from './JiraReports';

const renderPage = async () => {
  render(
    <MemoryRouter>
      <JiraReports />
    </MemoryRouter>
  );
  await act(async () => {});
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('JiraReports prerequisites', () => {
  it('disables Generate Report and links to setup when no app has JIRA enabled', async () => {
    api.getJiraReports.mockResolvedValue([]);
    api.getApps.mockResolvedValue([{ id: 'a1', name: 'Plain App' }]);
    await renderPage();

    expect(screen.getByRole('button', { name: /generate report/i })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Apps' })).toHaveAttribute('href', '/apps');
    expect(screen.getAllByRole('link', { name: 'JIRA Instances' }).some((l) => l.getAttribute('href') === '/devtools/jira')).toBe(true);
  });

  it('keeps Generate Report enabled when a JIRA-enabled app exists', async () => {
    api.getJiraReports.mockResolvedValue([]);
    api.getApps.mockResolvedValue([{ id: 'a1', name: 'Jira App', jira: { enabled: true } }]);
    await renderPage();

    expect(screen.getByRole('button', { name: /generate report/i })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Apps' })).toBeNull();
  });
});

it.each([false, true])('retries a failed reports read (has reports: %s)', async (hasReports) => {
  const reports = hasReports ? [{
    appId: 'app-example', appName: 'Example report', date: '2026-01-01', summary: { done: 1, inProgress: 0, todo: 0 },
  }] : [];
  api.getApps.mockResolvedValue([]);
  api.getJiraReports.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(reports);
  await renderPage();

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load JIRA reports');
  expect(screen.queryByText(/No reports yet/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(hasReports ? 'Example report' : /No reports yet/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

describe('opening a report', () => {
  const stored = { appId: 'app-example', appName: 'Example report', date: '2026-01-01', summary: { done: 1, inProgress: 0, todo: 0 } };
  const openLink = async () => {
    api.getApps.mockResolvedValue([]);
    api.getJiraReports.mockResolvedValue([stored]);
    render(<MemoryRouter initialEntries={['/?reportApp=app-example&reportDate=2026-01-01']}><JiraReports /></MemoryRouter>);
    await act(async () => {});
  };

  it('shows a failed load with Retry instead of the placeholder, and links a key with digits', async () => {
    api.getJiraReport
      .mockRejectedValueOnce(Object.assign(new Error('Offline'), { status: 500 }))
      .mockResolvedValueOnce({
        ...stored,
        statusSummary: '- Sample work (AB2-12)',
        tickets: { done: [{ key: 'AB2-12', url: 'https://jira.example.com/browse/AB2-12' }] },
      });
    await openLink();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the selected report');
    expect(screen.queryByText('Select a report to view details')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(screen.getByRole('link', { name: 'AB2-12' })).toHaveAttribute('href', 'https://jira.example.com/browse/AB2-12');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retries a failed report when its card is clicked again', async () => {
    api.getJiraReport.mockRejectedValue(new Error('Offline'));
    await openLink();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Example report/ })));
    expect(api.getJiraReport).toHaveBeenCalledTimes(2);
  });

  it('keeps the placeholder for a deleted report', async () => {
    api.getJiraReport.mockRejectedValue(Object.assign(new Error('Report not found'), { status: 404 }));
    await openLink();

    expect(screen.getByText('Select a report to view details')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Generate all', () => {
  const generateAll = async () => {
    api.getJiraReports.mockResolvedValue([]);
    await renderPage();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /generate report/i })));
  };

  it('does not count an archived JIRA app as a missed report', async () => {
    api.getApps.mockResolvedValue([
      { id: 'a1', name: 'Active', jira: { enabled: true, instanceId: 'i', projectKey: 'EX' } },
      { id: 'a2', name: 'Archived', archived: true, jira: { enabled: true, instanceId: 'i', projectKey: 'EX' } },
    ]);
    api.generateJiraReport.mockResolvedValue({ reports: [{ appId: 'a1' }], skipped: [] });
    await generateAll();

    expect(toast.success).toHaveBeenCalledWith('Generated 1 report');
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByRole('option', { name: 'Archived' })).toBeNull();
  });

  it('names each skipped app with the reason the server gave', async () => {
    api.getApps.mockResolvedValue([{ id: 'a1', name: 'Active', jira: { enabled: true, instanceId: 'i', projectKey: 'EX' } }]);
    api.generateJiraReport.mockResolvedValue({
      reports: [{ appId: 'a0' }],
      skipped: [{ appId: 'a1', appName: 'Active', reason: 'JIRA instance gone not found' }],
    });
    await generateAll();

    expect(toast.success).toHaveBeenCalledWith('Generated 1 report');
    expect(toast.error).toHaveBeenCalledWith('Active: JIRA instance gone not found');
  });
});

it('ignores a stale ?app= for an archived app so Generate covers every active app', async () => {
  api.getJiraReports.mockResolvedValue([]);
  api.getApps.mockResolvedValue([
    { id: 'a1', name: 'Active', jira: { enabled: true, instanceId: 'i', projectKey: 'EX' } },
    { id: 'a2', name: 'Archived', archived: true, jira: { enabled: true, instanceId: 'i', projectKey: 'EX' } },
  ]);
  api.generateJiraReport.mockResolvedValue({ reports: [], skipped: [] });
  render(<MemoryRouter initialEntries={['/?app=a2']}><JiraReports /></MemoryRouter>);
  await act(async () => {});
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /generate report/i })));
  expect(api.generateJiraReport).toHaveBeenCalledWith(null);
});
