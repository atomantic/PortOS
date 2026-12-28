import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../test/pressControl.js';
import OrchestrationTab from './OrchestrationTab';
import {
  getOrchestrationProfiles,
  saveOrchestrationProfile,
  updateOrchestrationProfile,
  deleteOrchestrationProfile,
} from '../../services/apiAgents.js';
import { getProviders } from '../../services/apiProviders.js';

vi.mock('../../services/apiAgents.js', () => ({
  getOrchestrationProfiles: vi.fn(),
  saveOrchestrationProfile: vi.fn(),
  updateOrchestrationProfile: vi.fn(),
  deleteOrchestrationProfile: vi.fn(),
}));
vi.mock('../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));

describe('OrchestrationTab', () => {
  const mockProfiles = [
    {
      id: 'heavy-planner',
      name: 'Heavy Planning / Lean Execution',
      description: 'High reasoning effort for architect',
      isBuiltin: true,
      profile: {
        architect: { effort: 'high' },
        implementer: { effort: 'low' },
        reviewer: { effort: 'medium' },
      },
    },
    {
      id: 'custom-team',
      name: 'Custom Team',
      description: 'My custom profile',
      isBuiltin: false,
      profile: {
        architect: { provider: 'anthropic', model: 'claude-3-opus', effort: 'max' },
        implementer: { provider: 'anthropic', model: 'claude-3-5-sonnet', effort: 'low' },
        reviewer: { effort: 'medium' },
      },
    },
  ];

  const mockProviders = [
    { id: 'anthropic', name: 'Anthropic', enabled: true, models: ['claude-3-opus', 'claude-3-5-sonnet'] },
    { id: 'openai', name: 'OpenAI', enabled: true, models: ['gpt-4o'] },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    getOrchestrationProfiles.mockResolvedValue(mockProfiles);
    // Real shape of getProviders(): { activeProvider, providers } — a bare array here hid a crash.
    getProviders.mockResolvedValue({ activeProvider: 'anthropic', providers: mockProviders });
  });

  it('renders orchestration profiles list', async () => {
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    expect(screen.getByText(/Loading orchestration profiles/i)).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText('Heavy Planning / Lean Execution')).toBeTruthy();
      expect(screen.getByText('Custom Team')).toBeTruthy();
      expect(screen.getByText('Built-in')).toBeTruthy();
    });
  });

  it('resolves provider display names from the { providers } response', async () => {
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText('Custom Team')).toBeTruthy());
    // Falls back to the raw id ("anthropic") when the providers list fails to load.
    expect(screen.getAllByText('Anthropic').length).toBeGreaterThan(0);
    expect(screen.queryByText('anthropic')).toBeNull();
  });

  it('distinguishes an unavailable inventory from a successful empty retry', async () => {
    getOrchestrationProfiles.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce([]);
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    expect(await screen.findByText('Orchestration profiles are unavailable.')).toBeTruthy();
    expect(screen.queryByText('No orchestration profiles configured.')).toBeNull();
    expect(screen.queryByText('Create your first profile')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No orchestration profiles configured.')).toBeTruthy();
    expect(screen.queryByText('Orchestration profiles are unavailable.')).toBeNull();
  });

  it('offers a single create action for an empty inventory and none while the form is open', async () => {
    getOrchestrationProfiles.mockResolvedValue([]);
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    expect(await screen.findByText('Create your first profile')).toBeTruthy();
    expect(screen.queryByText('New Profile')).toBeNull();

    fireEvent.click(screen.getByText('Create your first profile'));
    expect(await screen.findByText('Create Orchestration Profile')).toBeTruthy();
    expect(screen.queryByText('Create your first profile')).toBeNull();
    expect(screen.queryByText('New Profile')).toBeNull();
  });

  it('recovers profiles on retry while provider metadata fails independently', async () => {
    getOrchestrationProfiles.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(mockProfiles);
    getProviders.mockRejectedValue(new Error('Unavailable'));
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await screen.findByText('Orchestration profiles are unavailable.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Custom Team')).toBeTruthy();
    expect(screen.getByText(/Provider metadata is unavailable/)).toBeTruthy();
    expect(screen.getAllByText('anthropic').length).toBeGreaterThan(0);
    expect(screen.queryByText('No orchestration profiles configured.')).toBeNull();
  });

  it('retains profiles and provider names when a refresh fails, then clears stale notices on recovery', async () => {
    getProviders.mockRejectedValueOnce(new Error('Unavailable'));
    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await screen.findByText('Custom Team');
    getOrchestrationProfiles.mockRejectedValueOnce(new Error('Unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Showing previously loaded profiles/)).toBeTruthy();
    expect(screen.getByText('Custom Team')).toBeTruthy();
    expect(screen.getAllByText('Anthropic').length).toBeGreaterThan(0);
    expect(screen.queryByText('No orchestration profiles configured.')).toBeNull();

    getProviders.mockRejectedValueOnce(new Error('Unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Showing previously loaded profiles/)).toBeNull());
    expect(screen.getAllByText('Anthropic').length).toBeGreaterThan(0);
    expect(screen.getByText(/Provider metadata is unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Provider metadata is unavailable/)).toBeNull());
  });

  it('opens create profile form and saves', async () => {
    saveOrchestrationProfile.mockResolvedValue({
      id: 'new-profile',
      name: 'New Profile',
      profile: {},
    });

    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText('Custom Team')).toBeTruthy());

    fireEvent.click(screen.getByText('New Profile'));
    expect(screen.getByText('Create Orchestration Profile')).toBeTruthy();

    const nameInput = screen.getByPlaceholderText(/e\.g\. Heavy Planner/i);
    fireEvent.change(nameInput, { target: { value: 'Test Profile' } });

    fireEvent.click(screen.getByText('Save Profile'));
    await waitFor(() => {
      expect(saveOrchestrationProfile).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Test Profile',
      }), { silent: true });
    });
    // Saved record is applied locally: no follow-up list read, no spinner flash.
    expect(getOrchestrationProfiles).toHaveBeenCalledTimes(1);
  });

  it('updates a profile without triggering the API error toast', async () => {
    updateOrchestrationProfile.mockResolvedValue({
      ...mockProfiles[1],
      name: 'Updated Team',
    });

    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText('Custom Team')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Edit profile Custom Team'));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Heavy Planner/i), { target: { value: 'Updated Team' } });
    fireEvent.click(screen.getByText('Save Profile'));

    await waitFor(() => {
      expect(updateOrchestrationProfile).toHaveBeenCalledWith('custom-team', expect.objectContaining({
        name: 'Updated Team',
      }), { silent: true });
    });
  });

  it('confirms inline before deleting a non-builtin profile', async () => {
    deleteOrchestrationProfile.mockResolvedValue({ success: true });

    render(<OrchestrationTab />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText('Custom Team')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Delete profile Custom Team'));
    expect(deleteOrchestrationProfile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(deleteOrchestrationProfile).toHaveBeenCalledWith('custom-team', { silent: true });
    });
    await waitFor(() => expect(screen.queryByText('Custom Team')).toBeNull());
    expect(getOrchestrationProfiles).toHaveBeenCalledTimes(1);
  });

  describe('unsaved profile edits', () => {
    const openEdit = async () => {
      render(<OrchestrationTab />, { wrapper: MemoryRouter });
      await screen.findByText('Custom Team');
      fireEvent.click(screen.getByLabelText('Edit profile Custom Team'));
    };
    const editName = (value) => fireEvent.change(screen.getByPlaceholderText(/e\.g\. Heavy Planner/i), { target: { value } });

    it('closes a clean draft immediately', async () => {
      await openEdit();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByText('Edit "Custom Team"')).toBeNull();
    });

    it.each([
      ['Cancel', () => screen.getByRole('button', { name: 'Cancel' })],
      ['the x button', () => screen.getByRole('button', { name: 'Close' })],
    ])('asks before %s discards an edited draft', async (_name, control) => {
      await openEdit();
      editName('Renamed Team');
      fireEvent.click(control());
      expect(screen.getByText('Discard unsaved profile changes?')).toBeTruthy();
      expect(screen.getByDisplayValue('Renamed Team')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.getByDisplayValue('Renamed Team')).toBeTruthy();

      fireEvent.click(control());
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(screen.queryByDisplayValue('Renamed Team')).toBeNull();
    });

    it('dismisses the discard confirmation with Escape and returns focus to its opener', async () => {
      const user = userEvent.setup();
      await openEdit();
      editName('Renamed Team');
      const close = screen.getByRole('button', { name: 'Close' });
      await pressControl(user, close);
      expect(screen.getByRole('group', { name: 'Discard unsaved orchestration profile changes' })).toHaveFocus();

      await user.keyboard('{Escape}');

      expect(screen.queryByText('Discard unsaved profile changes?')).toBeNull();
      expect(screen.getByDisplayValue('Renamed Team')).toBeInTheDocument();
      expect(close).toHaveFocus();
    });

    it('reads clean again once the edit is typed back', async () => {
      await openEdit();
      editName('Renamed Team');
      editName('Custom Team');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByText('Discard unsaved profile changes?')).toBeNull();
    });

    it("asks before another profile's Edit replaces the draft", async () => {
      await openEdit();
      editName('Renamed Team');
      fireEvent.click(screen.getByLabelText('Edit profile Heavy Planning / Lean Execution'));
      expect(screen.getByText('Discard unsaved profile changes?')).toBeTruthy();
      expect(screen.getByDisplayValue('Renamed Team')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(screen.getByText('Edit "Heavy Planning / Lean Execution"')).toBeTruthy();
    });

    it('parks router navigation behind the discard confirm', async () => {
      const router = createMemoryRouter([
        { path: '/settings/orchestration', element: <OrchestrationTab /> },
        { path: '/settings/general', element: <div>General tab</div> },
      ], { initialEntries: ['/settings/orchestration'] });
      render(<RouterProvider router={router} />);
      fireEvent.click(await screen.findByLabelText('Edit profile Custom Team'));
      editName('Renamed Team');
      await act(async () => { await router.navigate('/settings/general'); });
      expect(screen.getByText('Discard your unsaved orchestration profile changes and leave?')).toBeTruthy();
      expect(screen.queryByText('General tab')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await screen.findByText('General tab');
    });
  });
});
