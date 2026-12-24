import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getJiraInstances, getJiraProjects, getJiraBoards, getJiraBoardSprints, getMySprintTickets } from '../../../services/apiJira.js';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from '../../../lib/router/index.js';

vi.mock('../../../services/apiJira.js', () => ({
  getJiraInstances: vi.fn(),
  getJiraProjects: vi.fn(),
  getJiraBoards: vi.fn(),
  getJiraBoardSprints: vi.fn(),
  getJiraIssue: vi.fn(),
  searchJiraEpics: vi.fn(),
  getMySprintTickets: vi.fn(),
}));
vi.mock('../../../services/apiApps.js', () => ({
  updateApp: vi.fn(),
}));

// The Kanban board is exercised by its own suite; stub it so this test is about
// the tab's composition (config + board) rather than the board's internals.
vi.mock('../../KanbanBoard', () => ({
  default: ({ tickets }) => <div data-testid="kanban">{tickets.length} tickets</div>,
}));

import { updateApp } from '../../../services/apiApps.js';
import JiraTab from './JiraTab';

const APP = {
  id: 'app-1',
  name: 'Widget',
  jira: { enabled: true, instanceId: 'inst-1', projectKey: 'PROJ', boardId: '12', issueType: 'Task', labels: ['cos-auto'], createPR: true },
};

const renderTab = (app = APP, onRefresh = () => {}) => render(
  <MemoryRouter>
    <JiraTab app={app} onRefresh={onRefresh} />
  </MemoryRouter>
);

beforeEach(() => {
  getJiraInstances.mockResolvedValue({ instances: { 'inst-1': { id: 'inst-1', name: 'Acme', baseUrl: 'https://acme.example.com' } } });
  getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
  getJiraBoards.mockResolvedValue([{ id: 12, name: 'Board', type: 'scrum' }]);
  getJiraBoardSprints.mockResolvedValue([{ name: 'Sprint 3' }]);
  getMySprintTickets.mockResolvedValue([{ key: 'PROJ-1', summary: 'Do a thing', status: 'To Do', statusCategory: 'To Do' }]);
  updateApp.mockResolvedValue({ ...APP });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('JiraTab', () => {
  it('renders the JIRA config form and the sprint board together', async () => {
    renderTab();

    expect(await screen.findByLabelText('JIRA Instance')).toBeInTheDocument();
    expect(await screen.findByTestId('kanban')).toHaveTextContent('1 tickets');
    expect(getMySprintTickets).toHaveBeenCalledWith('inst-1', 'PROJ', { silent: true });
  });

  it('saves ONLY the jira slice, so the PUT cannot touch other app fields', async () => {
    const onRefresh = vi.fn();
    renderTab(APP, onRefresh);

    fireEvent.click(await screen.findByRole('button', { name: /Save JIRA Settings/ }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    const [id, payload, options] = updateApp.mock.calls[0];
    expect(id).toBe('app-1');
    expect(Object.keys(payload)).toEqual(['jira']);
    expect(payload.jira).toMatchObject({ enabled: true, instanceId: 'inst-1', projectKey: 'PROJ', boardId: '12', labels: ['cos-auto'] });
    // Custom error UI lives in the panel, so the helper must not also toast.
    expect(options).toEqual({ silent: true });
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('keeps unsaved settings through an unrelated app change and asks before another tab drops them', async () => {
    const OtherTab = () => {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/other')}>{useLocation().pathname}</button>;
    };
    const tab = (app) => <MemoryRouter><OtherTab /><JiraTab app={app} onRefresh={() => {}} /></MemoryRouter>;
    const { rerender } = render(tab({ ...APP, updatedAt: '1' }));
    fireEvent.change(await screen.findByLabelText('Assignee'), { target: { value: 'user@example.com' } });
    rerender(tab({ ...APP, updatedAt: '2', name: 'Renamed' }));
    expect(screen.getByLabelText('Assignee')).toHaveValue('user@example.com');

    fireEvent.click(screen.getByRole('button', { name: '/' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: /Save JIRA Settings/ }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    expect(await screen.findByRole('button', { name: '/other' })).toBeInTheDocument();
  });

  describe('when the stored settings change (#26050)', () => {
    const tab = (app) => <MemoryRouter><JiraTab app={app} onRefresh={() => {}} /></MemoryRouter>;
    const withLabels = (...labels) => ({ ...APP, jira: { ...APP.jira, labels } });
    const labels = () => screen.getByLabelText('Labels (comma-separated)');

    it('keeps text typed after a save once the app refresh lands', async () => {
      const { rerender } = render(tab(APP));
      const field = await screen.findByLabelText('Labels (comma-separated)');
      const answer = Promise.withResolvers();
      updateApp.mockReturnValue(answer.promise);
      fireEvent.change(field, { target: { value: 'first,second' } });
      fireEvent.click(screen.getByRole('button', { name: /Save JIRA Settings/ }));
      fireEvent.change(field, { target: { value: 'first,second, typed while saving' } });
      answer.resolve(withLabels('first', 'second'));
      await screen.findByRole('button', { name: /Save JIRA Settings/ });
      expect(field).toHaveValue('first,second, typed while saving');

      fireEvent.change(field, { target: { value: 'first,second, typed after saving' } });
      rerender(tab(withLabels('first', 'second')));
      expect(labels()).toHaveValue('first,second, typed after saving');
      expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
    });

    it('keeps the text of a failed save, and asks nothing when the settings were stored after all', async () => {
      const { rerender } = render(tab(APP));
      const field = await screen.findByLabelText('Labels (comma-separated)');
      updateApp.mockRejectedValue(new Error('Server unreachable'));
      fireEvent.change(field, { target: { value: 'mine' } });
      fireEvent.click(screen.getByRole('button', { name: /Save JIRA Settings/ }));
      expect(await screen.findByText(/Server unreachable/)).toBeInTheDocument();
      expect(field).toHaveValue('mine');

      rerender(tab({ ...APP, overallStatus: 'stopped' }));
      expect(labels()).toHaveValue('mine');
      rerender(tab(withLabels('mine')));
      expect(labels()).toHaveValue('mine');
      expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
    });

    it('shows a change made elsewhere in an untouched form', async () => {
      const { rerender } = render(tab(APP));
      expect(await screen.findByLabelText('Labels (comma-separated)')).toHaveValue('cos-auto');
      rerender(tab(withLabels('from-another-tab')));
      expect(labels()).toHaveValue('from-another-tab');
      expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
    });

    it('keeps unsaved text when a change is made elsewhere, says so, and loads the newer settings on request', async () => {
      const { rerender } = render(tab(APP));
      fireEvent.change(await screen.findByLabelText('Labels (comma-separated)'), { target: { value: 'mine' } });
      rerender(tab(withLabels('from-another-tab')));
      expect(labels()).toHaveValue('mine');
      expect(screen.getByText(/changed elsewhere/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Load the newer settings' }));
      expect(labels()).toHaveValue('from-another-tab');
      expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Enable JIRA Integration' })).toHaveFocus();
    });
  });

  it('collapses to just the config form when JIRA is not configured', async () => {
    renderTab({ id: 'app-2', name: 'No JIRA' });

    expect(await screen.findByText('Enable JIRA Integration')).toBeInTheDocument();
    expect(screen.queryByTestId('kanban')).not.toBeInTheDocument();
    expect(getMySprintTickets).not.toHaveBeenCalled();
  });

  it('says "couldn\'t load" inside an alert with a retry when the sprint fetch fails', async () => {
    getMySprintTickets.mockRejectedValue(new Error('JIRA unreachable'));
    renderTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't load sprint tickets — JIRA unreachable/);
    expect(screen.getByRole('button', { name: /Retry loading sprint tickets/ })).toBeInTheDocument();
    expect(screen.queryByText(/No tickets assigned to you/)).not.toBeInTheDocument();
  });

  it('uses h2 headings for primary JIRA tab sections', async () => {
    renderTab();

    expect(await screen.findByRole('heading', { level: 2, name: 'JIRA Configuration' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'My Sprint Tickets' })).toBeInTheDocument();
  });
});
