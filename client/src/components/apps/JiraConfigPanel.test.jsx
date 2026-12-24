import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JiraConfigPanel from './JiraConfigPanel';

const api = vi.hoisted(() => ({
  getJiraInstances: vi.fn(),
  getJiraProjects: vi.fn(),
  getJiraBoards: vi.fn(),
  getJiraBoardSprints: vi.fn(),
  getJiraIssue: vi.fn(),
  searchJiraEpics: vi.fn(),
  updateApp: vi.fn(),
}));

vi.mock('../../services/apiJira.js', () => ({
  getJiraInstances: api.getJiraInstances,
  getJiraProjects: api.getJiraProjects,
  getJiraBoards: api.getJiraBoards,
  getJiraBoardSprints: api.getJiraBoardSprints,
  getJiraIssue: api.getJiraIssue,
  searchJiraEpics: api.searchJiraEpics,
}));
vi.mock('../../services/apiApps.js', () => ({ updateApp: api.updateApp }));
vi.mock('../ui/Toast');

const app = { id: 'app-1', jira: { enabled: true } };
const renderPanel = () => render(<MemoryRouter><JiraConfigPanel app={app} onSaved={() => {}} /></MemoryRouter>);

describe('JiraConfigPanel', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    api.getJiraProjects.mockResolvedValue([]);
  });

  it('reports a failed instance read with Retry, not "No JIRA instances configured"', async () => {
    api.getJiraInstances.mockRejectedValueOnce(new Error('jira 500'));
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load JIRA instances — jira 500');
    expect(screen.queryByText(/No JIRA instances configured/)).not.toBeInTheDocument();

    api.getJiraInstances.mockResolvedValue({ instances: { i1: { id: 'i1', name: 'Example', baseUrl: 'https://jira.example.com' } } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByLabelText('JIRA Instance')).toBeInTheDocument());
  });

  it('keeps the empty copy for a genuinely empty instance list', async () => {
    api.getJiraInstances.mockResolvedValue({ instances: {} });
    renderPanel();
    expect(await screen.findByText(/No JIRA instances configured/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('defaults the assignee when an instance is picked and lets it be cleared', async () => {
    api.getJiraInstances.mockResolvedValue({ instances: { i1: { id: 'i1', name: 'Example', baseUrl: 'https://jira.example.com', email: 'bot@example.com' } } });
    renderPanel();
    fireEvent.change(await screen.findByLabelText('JIRA Instance'), { target: { value: 'i1' } });
    const assignee = await screen.findByLabelText('Assignee');
    expect(assignee).toHaveValue('bot@example.com');
    fireEvent.change(assignee, { target: { value: '' } });
    expect(assignee).toHaveValue('');
  });

  describe('with an instance selected', () => {
    const instance = { instances: { i1: { id: 'i1', name: 'Example', baseUrl: 'https://jira.example.com' } } };
    const savedApp = (jira) => ({ id: 'app-1', jira: { enabled: true, instanceId: 'i1', ...jira } });
    const renderApp = (jira) => render(<MemoryRouter><JiraConfigPanel app={savedApp(jira)} onSaved={() => {}} /></MemoryRouter>);

    beforeEach(() => {
      api.getJiraInstances.mockResolvedValue(instance);
      api.getJiraBoards.mockResolvedValue([]);
      api.getJiraBoardSprints.mockResolvedValue([]);
    });

    it('keeps the settings when JIRA is turned off, asks JIRA nothing while off, and shows them when it is turned on again (#26049)', async () => {
      const jira = { instanceId: 'i1', projectKey: 'PROJ', boardId: '7', issueType: 'Bug', labels: ['cos-auto', 'web'], assignee: 'user@example.com', epicKey: 'PROJ-10', createPR: false };
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraBoards.mockResolvedValue([{ id: 7, name: 'Board', type: 'scrum' }]);
      api.getJiraIssue.mockResolvedValue({ key: 'PROJ-10', summary: 'Epic', issueType: 'Epic' });
      api.updateApp.mockImplementation(async (id, patch) => ({ id, ...patch }));
      const { unmount } = renderApp(jira);
      await screen.findByRole('option', { name: /Board/ });
      fireEvent.click(screen.getByLabelText('Enable JIRA Integration'));
      fireEvent.click(screen.getByRole('button', { name: 'Save JIRA Settings' }));
      await waitFor(() => expect(api.updateApp).toHaveBeenCalledExactlyOnceWith('app-1', { jira: { ...jira, enabled: false } }, { silent: true }));
      unmount();

      const reads = [api.getJiraProjects, api.getJiraBoards, api.getJiraBoardSprints, api.getJiraIssue, api.searchJiraEpics];
      reads.forEach(read => { read.mockClear(); });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      renderApp({ ...jira, enabled: false });
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      reads.forEach(read => { expect(read).not.toHaveBeenCalled(); });

      fireEvent.click(screen.getByLabelText('Enable JIRA Integration'));
      expect(await screen.findByDisplayValue('PROJ - Project')).toBeInTheDocument();
      expect(await screen.findByLabelText('Board')).toHaveValue('7');
      expect(screen.getByLabelText('JIRA Instance')).toHaveValue('i1');
      expect(screen.getByLabelText('Labels (comma-separated)')).toHaveValue('cos-auto, web');
      expect(screen.getByLabelText('Assignee')).toHaveValue('user@example.com');
      expect(screen.getByLabelText('Epic Key')).toHaveValue('PROJ-10');
    });

    it('reports a failed projects read with Retry instead of silently offering a free-text key', async () => {
      api.getJiraProjects.mockRejectedValueOnce(new Error('projects 500'));
      renderApp({});

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load JIRA projects — projects 500');
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByPlaceholderText('Search projects...')).toBeInTheDocument();
    });

    it('reports a failed boards read with Retry, not "Couldn\'t auto-detect boards"', async () => {
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraBoards.mockRejectedValueOnce(new Error('boards 500'));
      renderApp({ projectKey: 'PROJ' });

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load JIRA boards — boards 500');
      expect(screen.queryByText(/auto-detect boards/)).not.toBeInTheDocument();

      api.getJiraBoards.mockResolvedValue([{ id: 7, name: 'Board', type: 'scrum' }]);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('option', { name: /Board/ })).toBeInTheDocument();
    });

    it('reports a failed sprints read with Retry, not "No active sprint"', async () => {
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraBoards.mockResolvedValue([{ id: 7, name: 'Board', type: 'scrum' }]);
      api.getJiraBoardSprints.mockRejectedValueOnce(new Error('sprints 500'));
      renderApp({ projectKey: 'PROJ', boardId: '7' });

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the board\'s sprints — sprints 500');
      expect(screen.queryByText(/No active sprint/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(/No active sprint on this board/)).toBeInTheDocument();
    });

    it('supports keyboard navigation, selection, Escape dismiss, and clear on the Project combobox', async () => {
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([
        { key: 'ALPHA', name: 'Alpha Platform' },
        { key: 'BETA', name: 'Beta Services' },
        { key: 'GAMMA', name: 'Gamma Tools' },
      ]);
      renderApp({});

      const projectInput = await screen.findByRole('combobox', { name: 'Project Key' });
      expect(projectInput).toHaveAttribute('aria-autocomplete', 'list');
      expect(projectInput).toHaveAttribute('aria-expanded', 'false');
      expect(projectInput).not.toHaveAttribute('aria-controls');
      expect(projectInput).not.toHaveAttribute('aria-activedescendant');

      await user.click(projectInput);
      const listbox = screen.getByRole('listbox', { name: 'JIRA project options' });
      expect(projectInput).toHaveAttribute('aria-expanded', 'true');
      expect(projectInput).toHaveAttribute('aria-controls', listbox.id);

      const options = within(listbox).getAllByRole('option');
      expect(options).toHaveLength(3);
      expect(options[0]).toHaveAttribute('aria-selected', 'true');
      expect(projectInput).toHaveAttribute('aria-activedescendant', options[0].id);

      await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
      expect(options[1]).toHaveAttribute('aria-selected', 'true');
      expect(projectInput).toHaveAttribute('aria-activedescendant', options[1].id);

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(projectInput).toHaveAttribute('aria-expanded', 'false');
      expect(projectInput).not.toHaveAttribute('aria-activedescendant');

      await user.keyboard('{ArrowDown}');
      const reopenedOptions = within(screen.getByRole('listbox', { name: 'JIRA project options' })).getAllByRole('option');
      expect(projectInput).toHaveAttribute('aria-activedescendant', reopenedOptions[0].id);
      await user.keyboard('{ArrowDown}{Enter}');

      expect(projectInput).toHaveValue('BETA - Beta Services');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(api.updateApp).not.toHaveBeenCalled();

      const clearBtn = screen.getByRole('button', { name: 'Clear JIRA project' });
      expect(clearBtn.textContent).toBe('');
      expect(clearBtn.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(clearBtn.className).toContain('pointer-coarse:min-h-11');
      expect(clearBtn.className).toContain('pointer-coarse:min-w-11');

      await user.click(clearBtn);
      expect(projectInput).toHaveValue('');
    });

    it('selects a Project by mouse click and handles blur/refocus without timer races', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([
        { key: 'ALPHA', name: 'Alpha Platform' },
        { key: 'BETA', name: 'Beta Services' },
      ]);
      renderApp({});

      const projectInput = await screen.findByRole('combobox', { name: 'Project Key' });
      await user.click(projectInput);
      expect(screen.getByRole('listbox', { name: 'JIRA project options' })).toBeInTheDocument();

      // Blur to another field then immediately refocus — no delayed timer should close the reopened list.
      await user.tab();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await user.click(projectInput);
      expect(screen.getByRole('listbox', { name: 'JIRA project options' })).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(250);
      expect(screen.getByRole('listbox', { name: 'JIRA project options' })).toBeInTheDocument();

      await user.click(screen.getByRole('option', { name: /BETA/ }));
      expect(projectInput).toHaveValue('BETA - Beta Services');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

      // Empty filter renders a status message without a listbox or dangling aria-controls.
      await user.click(projectInput);
      await user.type(projectInput, 'NOPE');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(projectInput).not.toHaveAttribute('aria-controls');
      expect(screen.getByRole('status')).toHaveTextContent('No matching projects');
    });

    it('supports keyboard and mouse selection on the Epic combobox without blur races', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.searchJiraEpics.mockResolvedValue([
        { key: 'PROJ-10', summary: 'Auth migration' },
        { key: 'PROJ-20', summary: 'Auth token refresh' },
      ]);
      api.getJiraIssue.mockResolvedValue({ key: 'PROJ-20', summary: 'Auth token refresh', issueType: 'Epic' });
      renderApp({ projectKey: 'PROJ' });

      const epicInput = await screen.findByRole('combobox', { name: 'Epic Key' });
      expect(epicInput).toHaveAttribute('aria-autocomplete', 'list');
      expect(epicInput).toHaveAttribute('aria-expanded', 'false');

      await user.click(epicInput);
      await user.type(epicInput, 'Auth');

      const listbox = await screen.findByRole('listbox', { name: 'JIRA epic options' });
      expect(epicInput).toHaveAttribute('aria-expanded', 'true');
      expect(epicInput).toHaveAttribute('aria-controls', listbox.id);
      const options = within(listbox).getAllByRole('option');
      expect(options[0]).toHaveAttribute('aria-selected', 'true');
      expect(epicInput).toHaveAttribute('aria-activedescendant', options[0].id);

      // Blur then immediately refocus — reopened list stays open past the old 150ms delay.
      await user.tab();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await user.click(epicInput);
      expect(screen.getByRole('listbox', { name: 'JIRA epic options' })).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(250);
      expect(screen.getByRole('listbox', { name: 'JIRA epic options' })).toBeInTheDocument();

      // Escape closes, ArrowDown reopens, ArrowDown + Enter selects without submitting.
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
      expect(epicInput).toHaveValue('PROJ-20');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(api.updateApp).not.toHaveBeenCalled();

      // Mouse click selection also works.
      await user.clear(epicInput);
      await user.type(epicInput, 'Auth');
      const option = await screen.findByRole('option', { name: /PROJ-10/ });
      await user.click(option);
      expect(epicInput).toHaveValue('PROJ-10');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('announces epicValidation states via a role="status" live region', async () => {
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraIssue
        .mockResolvedValueOnce({ key: 'PROJ-100', summary: 'Platform Epic', issueType: 'Epic' })
        .mockResolvedValueOnce({ key: 'PROJ-101', summary: 'Just a Task', issueType: 'Task' })
        .mockRejectedValueOnce(Object.assign(new Error('Issue not found'), { status: 404 }));
      renderApp({ projectKey: 'PROJ' });

      const epicInput = await screen.findByRole('combobox', { name: 'Epic Key' });
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      await user.type(epicInput, 'PROJ-100');
      expect(screen.getByRole('status')).toHaveTextContent('Checking epic…');
      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('PROJ-100 · Platform Epic');
      });

      await user.clear(epicInput);
      await user.type(epicInput, 'PROJ-101');
      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('PROJ-101 is a Task, not an Epic');
      });

      await user.clear(epicInput);
      await user.type(epicInput, 'PROJ-999');
      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent("PROJ-999 doesn't resolve on this instance");
      });
    });

    it('shows the server message, not "doesn\'t resolve", when the epic check fails for another reason', async () => {
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraIssue.mockRejectedValue(Object.assign(new Error('JIRA token expired or invalid'), { status: 401 }));
      renderApp({ projectKey: 'PROJ' });

      await user.type(await screen.findByRole('combobox', { name: 'Epic Key' }), 'PROJ-5');
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Could not check PROJ-5: JIRA token expired or invalid'));
      expect(screen.getByRole('status')).not.toHaveTextContent("doesn't resolve");
    });

    it('does not call a key unresolvable when the whole instance is missing', async () => {
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.getJiraIssue.mockRejectedValue(Object.assign(new Error('JIRA instance i1 not found'), { status: 404 }));
      renderApp({ projectKey: 'PROJ' });

      await user.type(await screen.findByRole('combobox', { name: 'Epic Key' }), 'PROJ-5');
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Could not check PROJ-5: JIRA instance i1 not found'));
    });

    it('shows a retryable error when the epic search fails instead of an empty dropdown', async () => {
      const user = userEvent.setup();
      api.getJiraProjects.mockResolvedValue([{ key: 'PROJ', name: 'Project' }]);
      api.searchJiraEpics.mockRejectedValueOnce(new Error('search 500'));
      renderApp({ projectKey: 'PROJ' });

      await user.type(await screen.findByRole('combobox', { name: 'Epic Key' }), 'Auth');
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load epic search results — search 500');

      api.searchJiraEpics.mockResolvedValue([{ key: 'PROJ-10', summary: 'Auth migration' }]);
      await user.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('option', { name: /PROJ-10/ })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
