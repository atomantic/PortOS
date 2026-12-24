import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Routes, Route, useLocation, useParams } from '../../lib/router/index.js';
import { stubSequentialLayout, pressKey, pressKeyTimes, dndAnnouncement } from '../../test/dndKeyboardDrag';

const { toastError, toastSuccess, organizeGoals, createGoal, applyGoalOrganization, updateGoal, getSettings, getActiveProvider } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  organizeGoals: vi.fn(),
  createGoal: vi.fn(),
  applyGoalOrganization: vi.fn(),
  updateGoal: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../ui/Toast', () => ({
  default: Object.assign(() => {}, { error: toastError, success: toastSuccess }),
}));
vi.mock('../../services/apiGoals.js', () => ({
  createGoal,
  organizeGoals,
  applyGoalOrganization,
  updateGoal,
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));

// The real detail panel drags in the whole goal-editing surface (and its own API reads);
// these tests are about WHICH goal the URL opens, so a stand-in that reports the goal it
// was handed — and exposes its close/refresh callbacks — is the honest seam.
// For lifecycle tests (#8108), the mock tracks whether edit state persists across goal switches.
vi.mock('./GoalDetailPanel', async (importOriginal) => {
  const actual = await importOriginal();
  const React = await import('react');
  return {
    ...actual,
    default: ({ goal, onClose, onRefresh }) => {
      const [isEditing, setIsEditing] = React.useState(false);
      const [formTitle, setFormTitle] = React.useState('');

      return (
        <div>
          <span data-testid="detail-panel-goal">{goal.title}</span>
          {isEditing && (
            <div data-testid="edit-form">
              <input
                data-testid="edit-form-title"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="Edit title"
              />
              <button type="button" onClick={() => setIsEditing(false)}>cancel-edit</button>
            </div>
          )}
          {!isEditing && (
            <button type="button" onClick={() => { setIsEditing(true); setFormTitle(goal.title); }}>
              start-edit
            </button>
          )}
          <button type="button" onClick={onClose}>close-detail</button>
          <button type="button" onClick={onRefresh}>refresh-detail</button>
        </div>
      );
    },
  };
});

import GoalsListView from './GoalsListView';

// Invented placeholder goals — never real records from a running install.
const GOALS = [
  { id: 'g1', title: 'Sail across an ocean', category: 'mastery', horizon: 'lifetime', goalType: 'apex', children: [] },
  { id: 'g2', title: 'Restore the boat', category: 'creative', horizon: '3-year', children: [] },
];
// The Organize button only renders once there are >= 2 goals to reorganize.
const DATA = { roots: GOALS, flat: GOALS };

// Mirrors pages/Goals.jsx: the route owns which goal is open, the view just reads it.
function RoutedList({ onRefresh, data }) {
  const { goalId } = useParams();
  return <GoalsListView data={data} onRefresh={onRefresh} selectedGoalId={goalId} />;
}

function LocationProbe() {
  const { search } = useLocation();
  return <><span data-testid="pathname">{useLocation().pathname}</span><span data-testid="search">{search}</span></>;
}

const currentPath = () => screen.getByTestId('pathname').textContent;

const renderList = async (onRefresh = vi.fn(), { path = '/goals/list', data = DATA, browserPick, activeProvider } = {}) => {
  if (browserPick === null) localStorage.removeItem('portos.defaultModel.browserPick');
  else localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify(browserPick ?? { providerId: 'provider-1', providerName: 'Example Provider', model: 'example-model', effort: '' }));
  getActiveProvider.mockResolvedValue(activeProvider ?? { id: 'provider-1', name: 'Example Provider' });
  const result = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/goals/list" element={<RoutedList onRefresh={onRefresh} data={data} />} />
        <Route path="/goals/list/:goalId" element={<RoutedList onRefresh={onRefresh} data={data} />} />
      </Routes>
      <LocationProbe />
      <Link to="/elsewhere">Leave goals</Link>
    </MemoryRouter>,
  );
  await act(async () => {});
  return Object.assign(onRefresh, { unmount: result.unmount });
};

// A minimal suggestion that forces applyOrganizationSuggestion down the "create a new
// apex first" branch, so a rejected createGoal makes it return false.
const NEW_APEX_SUGGESTION = {
  apexGoal: { existingId: null, suggestedTitle: 'Example apex', suggestedDescription: '' },
  organization: [{ id: 'g1', goalType: 'sub-apex', suggestedParentId: '__new_apex__' }],
  suggestedSubApex: [],
};

const clickOrganize = async (user) => {
  await user.click(screen.getByRole('button', { name: /organize/i }));
  await act(async () => {});
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe('handleOrganize error toasting', () => {
  // Guards #3515: this handler owns the "Failed to organize goals" toast, so the
  // request helper must be told to stay quiet — otherwise a failed AI run stacks
  // two error toasts on top of each other.
  it('asks the API helper to stay silent and toasts the failure exactly once', async () => {
    const user = userEvent.setup();
    organizeGoals.mockRejectedValue(new Error('Organization failed'));
    await renderList();

    await clickOrganize(user);

    expect(organizeGoals).toHaveBeenCalledWith(
      { providerId: 'provider-1', model: 'example-model' },
      { silent: true },
    );
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('Failed to organize goals: Organization failed');
  });
});

describe('handleOrganize apply-failure path', () => {
  // Guards #3516: applyOrganizationSuggestion folds every API failure into a `false`
  // return. Ignoring it toasted "Goal hierarchy applied" over a backend that never
  // took the change.
  it('toasts an error and no success when applying the hierarchy fails', async () => {
    const user = userEvent.setup();
    organizeGoals.mockResolvedValue(NEW_APEX_SUGGESTION);
    createGoal.mockRejectedValue(new Error('apex create failed'));
    const onRefresh = await renderList();

    await clickOrganize(user);

    expect(createGoal).not.toHaveBeenCalled();
    expect(updateGoal).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Apply Changes' }));

    // The apply helper stays silent so this handler is the only toast source.
    expect(createGoal).toHaveBeenCalledWith(expect.objectContaining({ goalType: 'apex' }), { silent: true });
    expect(applyGoalOrganization).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('Failed to apply goal hierarchy');
    // Still refreshed — a partial apply must not leave a stale list on screen.
    expect(onRefresh).toHaveBeenCalled();
  });

  it('toasts success and refreshes when the hierarchy applies cleanly', async () => {
    const user = userEvent.setup();
    organizeGoals.mockResolvedValue(NEW_APEX_SUGGESTION);
    createGoal.mockResolvedValue({ id: 'apex-1' });
    applyGoalOrganization.mockResolvedValue(true);
    const onRefresh = await renderList();

    await clickOrganize(user);
    expect(createGoal).not.toHaveBeenCalled();
    expect(updateGoal).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Apply Changes' }));

    expect(toastError).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledWith('Goal hierarchy applied');
    expect(onRefresh).toHaveBeenCalled();
  });
});

it('dismisses the suggestion without changing goals', async () => {
  const user = userEvent.setup();
  organizeGoals.mockResolvedValue(NEW_APEX_SUGGESTION);
  await renderList();
  await clickOrganize(user);
  await user.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('Goal Organization')).not.toBeInTheDocument();
  expect(createGoal).not.toHaveBeenCalled();
  expect(updateGoal).not.toHaveBeenCalled();
});

describe('goal row accessibility', () => {
  it('exposes separate controls for selection, reparenting, expansion and adding a child', async () => {
    const user = userEvent.setup();
    const [goal, child] = GOALS;
    const parent = { ...goal, children: [child] };
    await renderList(vi.fn(), { data: { roots: [parent], flat: [parent, child] } });

    const select = screen.getByRole('button', { name: /^Sail across an ocean/ });
    const reparent = screen.getByRole('button', { name: 'Reparent Sail across an ocean' });
    const collapse = screen.getByRole('button', { name: 'Collapse Sail across an ocean', expanded: true });
    const addChild = screen.getByRole('button', { name: 'Add sub-goal under Sail across an ocean' });
    const row = select.parentElement;
    expect(row).not.toHaveAttribute('role');
    expect(row).not.toHaveAttribute('tabindex');
    for (const button of [select, collapse, addChild]) {
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('type', 'button');
      expect(button.parentElement).toBe(row);
    }
    expect(reparent.parentElement).toBe(row);
    expect(row.querySelector('button button, button [role="button"], button a, [role="button"] button, [role="button"] [role="button"], [role="button"] a')).toBeNull();

    await user.click(collapse);
    expect(screen.queryByRole('button', { name: /^Restore the boat/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Expand Sail across an ocean', expanded: false }));
    expect(screen.getByRole('button', { name: /^Restore the boat/ })).toBeInTheDocument();

    await user.click(addChild);
    expect(screen.getByText('New sub-goal under "Sail across an ocean"')).toBeInTheDocument();
    expect(currentPath()).toBe('/goals/list');
  });

  it.each([
    [0.7, '70% urgency', 'triangle-alert'],
    [0.4, '40% urgency', 'minus'],
    [0, '0% urgency', 'circle'],
  ])('announces urgency %s and shows a distinct icon', async (urgency, label, icon) => {
    const goal = { ...GOALS[0], urgency };
    await renderList(vi.fn(), { data: { roots: [goal], flat: [goal] } });

    const select = screen.getByRole('button', { name: /^Sail across an ocean.*% urgency/ });
    const indicator = within(select).getByTitle(label);
    expect(within(indicator).getByText(label)).toHaveClass('sr-only');
    expect(indicator.querySelector(`svg.lucide-${icon}`)).toHaveAttribute('aria-hidden', 'true');
  });

  it('says in the row and its name that a goal is finished or resting', async () => {
    const goals = [['done', 'completed'], ['given-up', 'abandoned'], ['open', 'active']]
      .map(([id, status]) => ({ ...GOALS[1], id, title: `Example ${id}`, status }));
    await renderList(vi.fn(), { data: { roots: goals, flat: goals } });
    expect(screen.getByRole('button', { name: /^Example done\s*Completed/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Example given-up\s*Abandoned/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Example open/ })).not.toHaveTextContent(/active|completed/i);
  });
});

describe('work PortOS recorded for a goal', () => {
  const withEvidence = (evidence) => ({ ...DATA, evidence });
  const area = (id, count, newest) => ({ area: id, count, ...(newest ? { newest } : {}) });

  it('links each count to its page and opens the goal to update its progress', async () => {
    const user = userEvent.setup();
    await renderList(vi.fn(), { data: withEvidence({ [GOALS[0].id]: { sinceCheckIn: true, areas: [area('musicVideo', 3), area('music', 1)] } }) });

    expect(screen.getAllByText('Since your last check-in:')).toHaveLength(1);
    expect(screen.getByRole('link', { name: '3 videos finished' })).toHaveAttribute('href', '/music-video');
    expect(screen.getByRole('link', { name: '1 track added' })).toHaveAttribute('href', '/music');
    await user.click(screen.getByRole('link', { name: 'Update progress' }));
    expect(currentPath()).toBe(`/goals/list/${GOALS[0].id}`);
    expect(updateGoal).not.toHaveBeenCalled();
  });

  it('names a count that failed without a number or a prompt', async () => {
    await renderList(vi.fn(), { data: withEvidence({ [GOALS[0].id]: { sinceCheckIn: true, areas: [area('music', null)] } }) });
    expect(screen.getByText('Could not count Music.')).toBeInTheDocument();
    expect(screen.queryByText(/Since your/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Update progress' })).not.toBeInTheDocument();
  });
});

// #4121: which goal is open lives in the URL, never in local state — so a specific goal is
// shareable, bookmarkable, reload-safe, and linkable from the Character sheet's Goals card.
describe('routed goal selection', () => {
  it('opens the new-goal form when linked with ?new=1', async () => {
    await renderList(vi.fn(), { path: '/goals/list?new=1' });
    expect(screen.getByLabelText('New goal title')).toBeInTheDocument();
  });

  it('keeps the new-goal form closed on the plain list route', async () => {
    await renderList();
    expect(screen.queryByLabelText('New goal title')).not.toBeInTheDocument();
  });

  it('opens no panel on the bare list route', async () => {
    await renderList();
    expect(screen.queryByTestId('detail-panel-goal')).not.toBeInTheDocument();
  });

  it('navigates to the goal\'s own route when a row is clicked', async () => {
    const user = userEvent.setup();
    await renderList();

    const select = screen.getByRole('button', { name: /^Restore the boat/ });
    expect(select).not.toHaveAttribute('aria-current');
    await user.click(select);

    expect(screen.getByRole('button', { name: /^Restore the boat/, current: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Sail across an ocean/ })).not.toHaveAttribute('aria-current');
    expect(currentPath()).toBe('/goals/list/g2');
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Restore the boat');
  });

  it('opens the deep-linked goal on mount, without a click', async () => {
    await renderList(vi.fn(), { path: '/goals/list/g1' });
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Sail across an ocean');
  });

  it('closes the panel by returning to the index when the open goal is clicked again', async () => {
    const user = userEvent.setup();
    await renderList(vi.fn(), { path: '/goals/list/g1' });

    const select = screen.getByRole('button', { name: /^Sail across an ocean/, current: true });
    select.focus();
    await user.keyboard('{Enter}');

    expect(currentPath()).toBe('/goals/list');
    expect(screen.queryByTestId('detail-panel-goal')).not.toBeInTheDocument();
  });

  it('returns to the index when the panel closes', async () => {
    const user = userEvent.setup();
    const onRefresh = await renderList(vi.fn(), { path: '/goals/list/g1' });

    await user.click(screen.getByRole('button', { name: 'close-detail' }));

    expect(currentPath()).toBe('/goals/list');
    expect(screen.queryByTestId('detail-panel-goal')).not.toBeInTheDocument();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('keeps the panel mounted and preserves collapsed branches when a mutation refreshes the tree', async () => {
    const user = userEvent.setup();
    const parent = { ...GOALS[0], children: [GOALS[1]] };
    const newParent = { ...GOALS[1], id: 'g3', title: 'Practice navigation' };
    const newChild = { ...GOALS[1], id: 'g4', title: 'Read a nautical chart' };

    function RefreshingList() {
      const [data, setData] = useState({ roots: [parent, newParent], flat: [parent, GOALS[1], newParent] });
      const refresh = () => {
        const updatedParent = { ...parent, title: 'Sail across the Atlantic' };
        const updatedNewParent = { ...newParent, children: [newChild] };
        setData({
          roots: [updatedParent, updatedNewParent],
          flat: [updatedParent, GOALS[1], updatedNewParent, newChild],
        });
      };
      return <RoutedList data={data} onRefresh={refresh} />;
    }

    render(
      <MemoryRouter initialEntries={['/goals/list/g1']}>
        <Routes>
          <Route path="/goals/list/:goalId?" element={<RefreshingList />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(screen.getByText('Restore the boat')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Collapse Sail across an ocean' }));
    await user.click(screen.getByRole('button', { name: 'start-edit' }));
    await user.click(screen.getByRole('button', { name: 'refresh-detail' }));

    expect(currentPath()).toBe('/goals/list/g1');
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Sail across the Atlantic');
    expect(screen.getByTestId('edit-form')).toBeInTheDocument();
    expect(screen.queryByText('Restore the boat')).not.toBeInTheDocument();
    expect(screen.getByText('Read a nautical chart')).toBeInTheDocument();
  });

  it('shows a not-found fallback for a stale or deleted goal id', async () => {
    await renderList(vi.fn(), { path: '/goals/list/deleted-goal' });

    expect(screen.getByText('Goal not found')).toBeInTheDocument();
    expect(screen.queryByTestId('detail-panel-goal')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to goals' })).toHaveAttribute('href', '/goals/list');
  });

  it('does NOT claim "not found" when the goal tree itself failed to load', async () => {
    // The sentinel rule: "we could not read your goals" must never render as "this goal
    // does not exist" — the deep link may be perfectly valid.
    await renderList(vi.fn(), { path: '/goals/list/g1', data: null });
    expect(screen.queryByText('Goal not found')).not.toBeInTheDocument();
  });
});

// Guards #7243: every goal row carries a grip that dnd-kit makes a focusable
// role="button" announcing itself as draggable, but the view registered a
// PointerSensor only — so the handle advertised a keyboard interaction that did
// nothing. Reparenting is also reachable through GoalEditForm's "Parent Goal"
// select, so this is not the hard block LibraryPane was; the dead affordance in
// front of every goal in the tree is the defect.
describe('GoalsListView keyboard reparenting (#7243)', () => {
  let restoreLayout;
  beforeEach(() => {
    updateGoal.mockResolvedValue({ id: 'g2', parentId: 'g1' });
    restoreLayout = stubSequentialLayout();
  });
  afterEach(() => restoreLayout());

  const pickUp = async (goalTitle) => {
    await renderList();
    const handle = screen.getByLabelText(`Reparent ${goalTitle}`);
    handle.focus();
    await pressKey('Space', handle);
  };

  it('reparents a goal with Space, arrows and Space', async () => {
    await pickUp('Restore the boat');
    expect(dndAnnouncement()).toMatch(/Restore the boat/);

    // Drop targets in document order are the root zone, then each goal row.
    // Walk to the top of that list (the getter clamps rather than wrapping),
    // then step down one to the first goal row.
    await pressKeyTimes('ArrowUp', 3);
    expect(dndAnnouncement()).toMatch(/over the top level/);
    await pressKey('ArrowDown');
    expect(dndAnnouncement()).toMatch(/under "Sail across an ocean"/);

    await pressKey('Space');
    expect(updateGoal).toHaveBeenCalledWith('g2', { parentId: 'g1' }, { silent: true });
  });

  it('cancels on Escape without reparenting', async () => {
    await pickUp('Restore the boat');
    await pressKeyTimes('ArrowUp', 3);
    await pressKey('ArrowDown');
    await pressKey('Escape');

    expect(updateGoal).not.toHaveBeenCalled();
    expect(dndAnnouncement()).toMatch(/Cancelled moving Restore the boat/);
  });
});

// Guards #8108: GoalDetailPanel must have a key={goal.id} so that switching goals
// remounts the component and resets all useGoalDetail state (editing, form, proposed phases).
// Without the key, switching goals reuses the component instance and the edit form survives,
// causing saveEdit to send the old goal's form data to the new goal's id.
describe('GoalDetailPanel lifecycle and state reset on goal switch (#8108)', () => {
  it('resets edit state when switching from goal A to goal B', async () => {
    const user = userEvent.setup();
    await renderList(vi.fn(), { path: '/goals/list/g1' });

    // Start with goal A (Sail across an ocean) open
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Sail across an ocean');

    // Enter edit mode for goal A
    await user.click(screen.getByRole('button', { name: 'start-edit' }));
    expect(screen.getByTestId('edit-form')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Restore the boat/ }));

    // Goal B should now be displayed, and edit form should be closed (remounted state resets)
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Restore the boat');
    expect(screen.queryByTestId('edit-form')).not.toBeInTheDocument();
  });

  it('does not carry over edited values from goal A to goal B', async () => {
    const user = userEvent.setup();
    updateGoal.mockResolvedValue({ id: 'g1' });
    await renderList(vi.fn(), { path: '/goals/list/g1' });

    // Start with goal A, enter edit, and the form should show A's title
    await user.click(screen.getByRole('button', { name: 'start-edit' }));
    const editInput = screen.getByTestId('edit-form-title');
    expect(editInput).toHaveValue('Sail across an ocean');

    await user.click(screen.getByRole('button', { name: /^Restore the boat/ }));

    // Now we should be viewing goal B, and edit mode should be reset
    expect(screen.getByTestId('detail-panel-goal')).toHaveTextContent('Restore the boat');
    expect(screen.queryByTestId('edit-form')).not.toBeInTheDocument();

    // Verify no updateGoal was called with goal B's id and old form data
    expect(updateGoal).not.toHaveBeenCalled();
  });
});

// Shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode.
it('organizes with the global default model only after submission, and omits provider in Auto mode', async () => {
  const user = userEvent.setup();
  let finish;
  organizeGoals.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { unmount } = await renderList(vi.fn(), {
    browserPick: { providerId: 'provider-2', providerName: 'Other Provider', model: 'other-alternate', effort: 'high' },
    activeProvider: { id: 'provider-2', name: 'Other Provider' },
  });
  expect(await screen.findByRole('button', { name: /Default model: Other Provider · other-alternate · high/ })).toBeInTheDocument();
  expect(organizeGoals).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Organize' }));
  expect(organizeGoals).toHaveBeenCalledWith(
    { providerId: 'provider-2', model: 'other-alternate', effort: 'high' }, { silent: true },
  );
  expect(screen.getByRole('button', { name: 'Analyzing...' })).toBeDisabled();
  expect(screen.queryByRole('dialog', { name: 'Goal Organization' })).not.toBeInTheDocument();
  await act(async () => {
    finish({
      ...NEW_APEX_SUGGESTION,
      suggestedSubApex: [{ title: 'Example sub-goal', description: 'An example suggestion' }],
    });
  });
  const dialog = screen.getByRole('dialog', { name: 'Goal Organization' });
  const headings = within(dialog);
  expect(headings.getByRole('heading', { name: 'Goal Organization', level: 2 })).toHaveFocus();
  for (const name of ['Apex Goal (North Star)', 'Proposed Hierarchy', 'Suggested Sub-Apex Goals']) {
    expect(headings.getByRole('heading', { name, level: 3 })).toBeInTheDocument();
  }
  await user.keyboard('{Escape}');
  expect(dialog).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Organize' })).toHaveFocus();
  expect(createGoal).not.toHaveBeenCalled();
  unmount();

  organizeGoals.mockReset();
  organizeGoals.mockResolvedValue(NEW_APEX_SUGGESTION);
  await renderList(vi.fn(), { browserPick: null });
  expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Organize' }));
  expect(organizeGoals).toHaveBeenCalledWith({}, { silent: true });
});

describe('filtered-empty state', () => {
  it('offers Clear search when a search matches nothing', async () => {
    const user = userEvent.setup();
    await renderList();
    await user.type(screen.getByPlaceholderText('Search goals...'), 'zzz-no-match');
    expect(screen.getByText('No matching goals found.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.queryByText('No matching goals found.')).not.toBeInTheDocument();
  });
});

describe('URL-backed search (#24350)', () => {
  it('restores the filter from ?q= and clears the param when emptied', async () => {
    const user = userEvent.setup();
    await renderList(vi.fn(), { path: '/goals/list?q=zzz-no-match' });
    expect(screen.getByRole('searchbox', { name: 'Search goals' })).toHaveValue('zzz-no-match');
    expect(screen.getByText('No matching goals found.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear Search goals' }));
    expect(screen.queryByText('No matching goals found.')).not.toBeInTheDocument();
    expect(screen.getByTestId('search').textContent).not.toContain('q=');
  });
});

it('keeps the keyboard in the list when the goal it was on is deleted', async () => {
  const list = (goals) => <MemoryRouter><GoalsListView data={{ roots: goals, flat: goals }} onRefresh={vi.fn()} /></MemoryRouter>;
  const { rerender } = render(list(GOALS));
  await act(async () => {});
  act(() => screen.getByRole('button', { name: /^Restore the boat/ }).focus());
  rerender(list([GOALS[0]]));
  expect(screen.getByRole('group', { name: 'Goals' })).toHaveFocus();
});

it('asks before a typed new goal is dropped by leaving or by another sub-goal, and keeps it while goals are opened', async () => {
  const user = userEvent.setup();
  await renderList(vi.fn(), { path: '/goals/list?new=1' });
  const title = screen.getByLabelText('New goal title');
  await user.type(title, 'Half typed');
  await user.click(screen.getByRole('button', { name: /^Restore the boat/ }));
  expect(currentPath()).toBe('/goals/list/g2');
  expect(screen.getByLabelText('New goal title')).toHaveValue('Half typed');

  for (const leave of [screen.getByText('Leave goals'), screen.getByRole('button', { name: 'Add sub-goal under Restore the boat' })]) {
    await user.click(leave);
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('New goal title')).toHaveValue('Half typed');
  }
  await user.click(screen.getByText('Leave goals'));
  await user.click(screen.getByRole('button', { name: 'Discard' }));
  expect(currentPath()).toBe('/elsewhere');
});
