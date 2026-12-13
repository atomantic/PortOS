import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

const get = vi.fn();
const post = vi.fn();

vi.mock('../services/apiCore.js', () => ({
  default: { get: (...a) => get(...a), post: (...a) => post(...a), put: vi.fn() },
}));
vi.mock('../services/apiImageVideo.js', () => ({ generateAvatar: vi.fn(() => Promise.resolve({})) }));
vi.mock('../components/character/GoalsCard', () => ({ default: () => null }));
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import CharacterSheet from './CharacterSheet';

const CHAR = { name: 'Aragorn', class: 'Ranger', level: 5, hp: 40, maxHp: 40, xp: 6500, events: [] };

async function renderAndSync(label, result) {
  get.mockResolvedValue(CHAR);
  post.mockResolvedValue({ character: CHAR, ...result });
  render(<MemoryRouter><CharacterSheet /></MemoryRouter>);
  await waitFor(() => expect(screen.getByText('Aragorn')).toBeInTheDocument());
  await userEvent.click(screen.getByText('RPG mechanics'));
  await userEvent.click(await screen.findByRole('button', { name: new RegExp(label) }));
  await waitFor(() => expect(post).toHaveBeenCalled());
}

describe('CharacterSheet sync toasts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('tells the user nothing is configured', async () => {
    await renderAndSync('Sync JIRA', { synced: 0, xpGained: 0, instanceCount: 0, failedProjects: [] });
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning.mock.calls[0][0].props.children.join('')).toContain('No JIRA instance configured');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('reports a clean sync', async () => {
    await renderAndSync('Sync JIRA', { synced: 3, xpGained: 150, instanceCount: 1, failedProjects: [] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Synced 3 tickets (+150 XP)'));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('names the failure count and first reason on a partial sync', async () => {
    await renderAndSync('Sync JIRA', {
      synced: 1, xpGained: 50, instanceCount: 1,
      failedProjects: [{ project: 'A', reason: 'JIRA 500' }, { project: 'B', reason: 'other' }],
    });
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Synced 1 tickets (+50 XP); 2 projects failed (JIRA 500)'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('says nothing was checked when every project failed', async () => {
    await renderAndSync('Sync JIRA', {
      synced: 0, xpGained: 0, instanceCount: 1, failedProjects: [{ project: 'A', reason: 'JIRA 500' }],
    });
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('JIRA sync checked nothing new: 1 project failed (JIRA 500)'));
    expect(toast.success).not.toHaveBeenCalled();
  });
});
