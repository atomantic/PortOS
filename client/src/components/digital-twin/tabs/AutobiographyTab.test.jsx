import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../../test/pressControl.js';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getAutobiographyStats: vi.fn(),
  getAutobiographyStories: vi.fn(),
  getAutobiographyThemes: vi.fn(),
  getAutobiographyConfig: vi.fn(),
  getAutobiographySuggestions: vi.fn(),
  getAutobiographyPromptById: vi.fn(),
  getAutobiographyPrompt: vi.fn(),
  saveAutobiographyStory: vi.fn(),
  deleteAutobiographyStory: vi.fn(),
  updateAutobiographyStory: vi.fn(),
  generateAutobiographyFollowUps: vi.fn(),
  evaluateAutobiographyStory: vi.fn(),
  weaveAutobiographyNarrative: vi.fn(),
}));
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
// A browser pick, as the sidebar model widget stores it.
vi.mock('../../../hooks/useDefaultModel', async (importOriginal) => ({
  ...(await importOriginal()),
  default: () => ({ source: 'browser', providerId: 'pick-provider', providerName: 'Pick', model: 'pick-model', effort: 'high' }),
}));
vi.mock('../../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>Runs on pick-model</span> }));
vi.mock('../../ui/Toast');
vi.mock('../../../lib/clipboard', () => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock('../StoryCraftPanel', () => ({ default: ({ stale }) => (stale ? <span>stale score</span> : null) }));

import socket from '../../../services/socket';
import toast from '../../ui/Toast';
import AutobiographyTab from './AutobiographyTab';
import {
  getAutobiographyStats,
  getAutobiographyConfig,
  getAutobiographyStories,
  getAutobiographyThemes,
  getAutobiographySuggestions,
  getAutobiographyPrompt,
  deleteAutobiographyStory,
  updateAutobiographyStory,
  generateAutobiographyFollowUps,
  evaluateAutobiographyStory,
  saveAutobiographyStory,
  weaveAutobiographyNarrative,
} from '../../../services/apiDigitalTwin.js';

const STORY = {
  id: 'story-1', themeId: 'childhood', themeLabel: 'Childhood', promptText: 'A question?',
  content: 'Once upon a time', wordCount: 4, createdAt: '2026-01-01T00:00:00.000Z',
};
const THEME = { id: 'childhood', label: 'Childhood' };

const renderTab = () => render(<MemoryRouter><AutobiographyTab onRefresh={vi.fn()} /></MemoryRouter>);

describe('AutobiographyTab failed loads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 1, totalWords: 4, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyStories.mockResolvedValue([STORY]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
  });

  it('shows a retryable error instead of "No stories yet" when the story read fails', async () => {
    getAutobiographyStories.mockRejectedValueOnce(new Error('boom'));
    const user = userEvent.setup();
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stories');
    expect(screen.queryByText('No stories yet')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText("A question?")).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps "No stories yet" for a genuinely empty journal', async () => {
    getAutobiographyStories.mockResolvedValue([]);
    renderTab();
    expect(await screen.findByText('No stories yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a retryable error row when the themes read fails', async () => {
    getAutobiographyThemes.mockRejectedValueOnce(new Error('boom'));
    renderTab();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load story themes');
    expect(await screen.findByText("A question?")).toBeInTheDocument();
  });

  it('shows a retryable error row when the story ideas read fails', async () => {
    getAutobiographySuggestions.mockRejectedValueOnce(new Error('boom'));
    renderTab();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load story ideas');
  });
});

describe('AutobiographyTab theme filter state (#22888)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 1, totalWords: 4, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyStories.mockResolvedValue([STORY]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
  });

  it('exposes the active theme filter through aria-pressed in a labelled group', async () => {
    const user = userEvent.setup();
    renderTab();

    const group = await screen.findByRole('group', { name: 'Filter stories by theme' });
    const all = within(group).getByRole('button', { name: 'All' });
    const childhood = await within(group).findByRole('button', { name: 'Childhood' });
    expect(all).toHaveAttribute('type', 'button');
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(childhood).toHaveAttribute('aria-pressed', 'false');

    await user.click(childhood);
    expect(childhood).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(getAutobiographyStories).toHaveBeenLastCalledWith('childhood', { silent: true });

    // Clicking the active theme again clears the filter, via keyboard too.
    childhood.focus();
    await user.keyboard(' ');
    expect(childhood).toHaveAttribute('aria-pressed', 'false');
    expect(all).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('AutobiographyTab model pick and peer sync', () => {
  const CHILD = { ...STORY, id: 'story-2', parentStoryId: 'story-1', promptText: 'A follow-up?' };

  beforeEach(() => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 1, totalWords: 4, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyStories.mockResolvedValue([STORY, CHILD]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
  });

  it('sends the browser model pick with Score craft, Follow-ups and Weave and says where they run', async () => {
    generateAutobiographyFollowUps.mockResolvedValue({ followUps: ['Q?'] });
    evaluateAutobiographyStory.mockResolvedValue({ evaluation: { overallScore: 3, maxScore: 5 } });
    weaveAutobiographyNarrative.mockResolvedValue({ narrative: 'Woven.', storyCount: 2, storyIds: ['story-1', 'story-2'], wovenAt: '2026-01-05T00:00:00.000Z', firstStoryId: 'story-1' });
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByText('A question?'));
    expect(screen.getAllByText('Runs on pick-model').length).toBeGreaterThan(0);
    const selection = { providerId: 'pick-provider', model: 'pick-model', effort: 'high' };

    await user.click(screen.getByRole('button', { name: /Score craft/ }));
    expect(evaluateAutobiographyStory).toHaveBeenCalledWith('story-1', selection, { silent: true });
    await user.click(screen.getByRole('button', { name: /Weave/ }));
    expect(weaveAutobiographyNarrative).toHaveBeenCalledWith('story-1', selection, { silent: true });
    await user.click(screen.getByRole('button', { name: /Follow-ups/ }));
    expect(generateAutobiographyFollowUps).toHaveBeenCalledWith('story-1', selection, { silent: true });
  });

  it('re-reads stories, ideas and stats (not the machine-local settings) when digital-twin:changed arrives', async () => {
    renderTab();
    await screen.findAllByText('A question?');
    getAutobiographyStories.mockResolvedValue([{ ...STORY, id: 'story-3', promptText: 'Synced from a peer?' }]);
    getAutobiographyStats.mockClear();
    getAutobiographyConfig.mockClear();
    getAutobiographySuggestions.mockClear();

    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(await screen.findByText('Synced from a peer?')).toBeInTheDocument();
    expect(getAutobiographyStats).toHaveBeenCalledTimes(1);
    expect(getAutobiographyConfig).not.toHaveBeenCalled();
    expect(getAutobiographySuggestions).toHaveBeenCalledTimes(1);
  });
});

describe('AutobiographyTab draft guards and story actions', () => {
  const PROMPT = { id: 'p1', themeId: 'childhood', themeLabel: 'Childhood', text: 'Tell me about home' };
  beforeEach(() => {
    vi.resetAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 1, totalWords: 4, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyStories.mockResolvedValue([STORY]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
    getAutobiographyPrompt.mockResolvedValue(PROMPT);
  });

  const startDraft = async (user) => {
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Write a Story/ }));
    const box = await screen.findByLabelText('Your story');
    await user.type(box, 'half a thought');
    return box;
  };

  it('asks before Close discards a non-empty draft, and keeps it on cancel', async () => {
    const user = userEvent.setup();
    const box = await startDraft(user);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('Discard unsaved draft?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep writing' }));
    expect(box).toHaveValue('half a thought');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByLabelText('Your story')).toBeNull();
  });

  it('closes an empty draft without asking', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Write a Story/ }));
    await screen.findByLabelText('Your story');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Discard unsaved draft?')).toBeNull();
    expect(screen.queryByLabelText('Your story')).toBeNull();
  });

  it('asks before Skip swaps the prompt over a draft', async () => {
    const user = userEvent.setup();
    const box = await startDraft(user);
    getAutobiographyPrompt.mockResolvedValue({ ...PROMPT, id: 'p2', text: 'Another one' });
    await user.click(screen.getByRole('button', { name: /Skip/ }));
    expect(await screen.findByText('Discard unsaved draft?')).toBeInTheDocument();
    expect(box).toHaveValue('half a thought');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Another one')).toBeInTheDocument();
    expect(screen.getByLabelText('Your story')).toHaveValue('');
  });

  it('asks before cancelling a modified edit', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByText('A question?'));
    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Edit story')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.type(screen.getByLabelText('Edit story'), ' more');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard unsaved draft?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Edit story')).toHaveValue('Once upon a time more');
  });

  it('single-flights the edit save', async () => {
    let resolve;
    updateAutobiographyStory.mockReturnValue(new Promise((r) => { resolve = r; }));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByText('A question?'));
    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.type(screen.getByLabelText('Edit story'), '!');
    const save = screen.getByRole('button', { name: 'Save' });
    await user.click(save);
    await user.click(save);
    expect(updateAutobiographyStory).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();
    await act(async () => { resolve({ ...STORY, content: 'Once upon a time!' }); });
    expect(await screen.findByText('Once upon a time!')).toBeInTheDocument();
  });

  it('clears expanded and edit state for a deleted story and sizes action buttons for touch', async () => {
    deleteAutobiographyStory.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByText('A question?'));
    const edit = screen.getByRole('button', { name: /Edit/ });
    expect(edit).toHaveAttribute('type', 'button');
    expect(edit.className).toContain('pointer-coarse:min-h-11');
    await user.click(screen.getByRole('button', { name: /Delete/ }));
    await user.click(screen.getByTitle('Confirm delete'));
    expect(await screen.findByText('No stories yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
  });

  it('labels follow-ups and score made before an edit, and regenerates only on click', async () => {
    getAutobiographyStories.mockResolvedValue([{
      ...STORY,
      followUpPrompts: ['Old question?'],
      followUpsGeneratedAt: '2026-01-02T00:00:00.000Z',
      evaluation: { evaluatedAt: '2026-01-02T00:00:00.000Z' },
    }]);
    updateAutobiographyStory.mockResolvedValue({ ...STORY, content: 'Rewritten', updatedAt: '2026-01-03T00:00:00.000Z' });
    generateAutobiographyFollowUps.mockResolvedValue({ followUps: ['New question?'], followUpsGeneratedAt: '2026-01-04T00:00:00.000Z' });
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByText('A question?'));
    expect(screen.queryByText('From an earlier version')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.type(screen.getByLabelText('Edit story'), '!');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('From an earlier version')).toBeInTheDocument();
    expect(screen.getByText('stale score')).toBeInTheDocument();
    expect(generateAutobiographyFollowUps).not.toHaveBeenCalled();
    expect(evaluateAutobiographyStory).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    expect((await screen.findAllByText('New question?')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Old question?')).toBeNull();
    expect(screen.queryByText('From an earlier version')).toBeNull();

    // Editing again retires the "Go Deeper" panel, and a theme filter can't revive it.
    expect(screen.getByText('Go Deeper')).toBeInTheDocument();
    updateAutobiographyStory.mockResolvedValue({ ...STORY, content: 'Again', updatedAt: '2026-01-05T00:00:00.000Z' });
    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.type(screen.getByLabelText('Edit story'), '!');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('From an earlier version')).toBeInTheDocument();
    expect(screen.queryByText('Go Deeper')).toBeNull();
    getAutobiographyStories.mockResolvedValue([]);
    await user.click(screen.getByRole('button', { name: 'Childhood' }));
    expect(screen.queryByText('Go Deeper')).toBeNull();
  });
});

describe('AutobiographyTab prompt interval', () => {
  it('shows a saved 12 hours as 24 hours and does not offer 12', async () => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 0, totalWords: 0, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue({ enabled: true, intervalHours: 12 });
    getAutobiographyStories.mockResolvedValue([]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('option', { name: '24 hours' }).selected).toBe(true);
    expect(screen.queryByRole('option', { name: '12 hours' })).toBeNull();
  });
});

describe('AutobiographyTab keyboard focus', () => {
  const CHILD = { ...STORY, id: 'story-2', parentStoryId: 'story-1', promptText: 'A follow-up?' };
  const button = (name) => screen.getByRole('button', { name });
  const open = async (question) => {
    const user = userEvent.setup();
    renderTab();
    if (question) await pressControl(user, await screen.findByRole('button', { name: question }));
    else await screen.findByText('A question?');
    return user;
  };
  beforeEach(() => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue({ totalStories: 2, totalWords: 8, byTheme: {} });
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyStories.mockResolvedValue([STORY, CHILD]);
    getAutobiographyThemes.mockResolvedValue([THEME]);
    getAutobiographySuggestions.mockResolvedValue([]);
    getAutobiographyPrompt.mockResolvedValue({ id: 'p1', themeId: 'childhood', themeLabel: 'Childhood', text: 'First one?' });
  });

  it('goes into the editor and back to Edit after Cancel, Discard and Save', async () => {
    updateAutobiographyStory.mockResolvedValue({ ...STORY, content: 'Changed' });
    const user = await open(/A question/);
    for (const leave of [['Cancel'], ['Cancel', 'Discard'], ['Save']]) {
      await pressControl(user, button('Edit'));
      const editor = screen.getByLabelText('Edit story');
      expect(editor).toHaveFocus();
      if (leave.join() !== 'Cancel') await user.type(editor, '!');
      for (const name of leave) await pressControl(user, button(name));
      expect(await screen.findByRole('button', { name: 'Edit' })).toHaveFocus();
    }
  });

  it('goes to Write a Story when the form closes, and to Go Deeper after a save', async () => {
    saveAutobiographyStory.mockResolvedValue({ ...STORY, id: 'story-9', wordCount: 1 });
    const user = await open();
    await pressControl(user, button('Write a Story'));
    await pressControl(user, button('Close'));
    expect(button('Write a Story')).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.type(await screen.findByLabelText('Your story'), 'Hello');
    await pressControl(user, button('Save Story'));
    expect(await screen.findByRole('group', { name: 'Go Deeper' })).toHaveFocus();
    await pressControl(user, button('Close'));
    expect(button('Write a Story')).toHaveFocus();
  });

  it('reads the question with the text field, and the next one after Skip', async () => {
    const user = await open();
    await pressControl(user, button('Write a Story'));
    expect(await screen.findByLabelText('Your story')).toHaveAccessibleDescription('First one?');
    getAutobiographyPrompt.mockResolvedValue({ id: 'p2', themeId: 'childhood', themeLabel: 'Childhood', text: 'Second one?' });
    await pressControl(user, button('Skip'));
    expect(await screen.findByText('Second one?')).toHaveAttribute('role', 'status');
    expect(button('Skip')).toHaveFocus();
  });

  it('goes to the new follow-up questions, and to the list after a delete', async () => {
    generateAutobiographyFollowUps.mockResolvedValue({ followUps: ['New question?'], followUpsGeneratedAt: '2026-01-04T00:00:00.000Z' });
    deleteAutobiographyStory.mockResolvedValue({ success: true });
    const user = await open(/A question/);
    await pressControl(user, button('Follow-ups'));
    expect(await screen.findByRole('group', { name: 'Follow-up questions' })).toHaveFocus();
    await pressControl(user, button('Delete'));
    await pressControl(user, screen.getByTitle('Confirm delete'));
    expect(await screen.findByRole('group', { name: 'Stories' })).toHaveFocus();
  });

  it('says that the narrative is woven and keeps the keyboard on the button', async () => {
    weaveAutobiographyNarrative.mockResolvedValue({ narrative: 'Woven text', storyCount: 2, storyIds: ['story-1', 'story-2'], wovenAt: '2026-01-05T00:00:00.000Z', firstStoryId: 'story-1' });
    const user = await open(/A follow-up/);
    await pressControl(user, button('Weave'));
    expect(await screen.findByText('Woven text')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Narrative woven from 2 stories');
    expect(button('Weave again')).toHaveFocus();
  });
});

it('keeps the edited text of one story when Edit is pressed on another, until the user drops it', async () => {
  vi.clearAllMocks();
  getAutobiographyStats.mockResolvedValue(null);
  getAutobiographyConfig.mockResolvedValue(null);
  getAutobiographyThemes.mockResolvedValue([]);
  getAutobiographySuggestions.mockResolvedValue([]);
  getAutobiographyStories.mockResolvedValue([STORY, { ...STORY, id: 'story-2', promptText: 'Another question?', content: 'Later on' }]);
  const user = userEvent.setup();
  renderTab();
  await user.click(await screen.findByText('A question?'));
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.type(screen.getByLabelText('Edit story'), ' more');
  await user.click(screen.getByText('Another question?'));
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.click(screen.getByRole('button', { name: 'Keep them' }));
  await user.click(screen.getByText('A question?'));
  expect(screen.getByLabelText('Edit story')).toHaveValue('Once upon a time more');

  await user.click(screen.getByText('Another question?'));
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.click(screen.getByRole('button', { name: 'Discard' }));
  expect(screen.getByLabelText('Edit story')).toHaveValue('Later on');
});

describe('a saved woven narrative (#26827)', () => {
  const wovenNarrative = { text: 'Woven text', storyIds: ['story-1', 'story-2'], wovenAt: '2026-02-01T00:00:00.000Z' };
  const FIRST = { ...STORY, wovenNarrative };
  const SECOND = { ...STORY, id: 'story-2', promptText: 'A follow-up?', parentStoryId: 'story-1' };
  const open = async (stories, name) => {
    vi.clearAllMocks();
    getAutobiographyStats.mockResolvedValue(null);
    getAutobiographyConfig.mockResolvedValue(null);
    getAutobiographyThemes.mockResolvedValue([]);
    getAutobiographySuggestions.mockResolvedValue([]);
    getAutobiographyStories.mockResolvedValue(stories);
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByText(name));
    return user;
  };

  it.each(['A question?', 'A follow-up?'])('is shown again under each story of its chain: %s', async (name) => {
    await open([FIRST, SECOND], name);
    expect(screen.getByRole('group', { name: 'Woven narrative' })).toHaveTextContent('Woven text');
    expect(screen.queryByText(/Out of date/)).toBeNull();
    expect(weaveAutobiographyNarrative).not.toHaveBeenCalled();
  });

  it.each([
    ['a story was edited', [FIRST, { ...SECOND, updatedAt: '2026-02-02T00:00:00.000Z' }]],
    ['a story was added', [FIRST, SECOND, { ...SECOND, id: 'story-3', promptText: 'Deeper?', parentStoryId: 'story-2' }]],
  ])('says that it is out of date after %s', async (_change, stories) => {
    await open(stories, 'A question?');
    expect(screen.getByText('Out of date: the stories changed')).toBeInTheDocument();
  });

  it('stays current when a story outside its chain changes', async () => {
    await open([FIRST, SECOND, { ...STORY, id: 'other', promptText: 'Another?', updatedAt: '2026-03-01T00:00:00.000Z' }], 'A question?');
    expect(screen.queryByText(/Out of date/)).toBeNull();
  });

  it('goes with a deleted story, and the question says so', async () => {
    deleteAutobiographyStory.mockResolvedValue({ success: true });
    const user = await open([FIRST, SECOND], 'A follow-up?');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText('Delete this story and the narrative woven from it? This cannot be undone.')).toBeInTheDocument();
    await user.click(screen.getByTitle('Confirm delete'));
    await user.click(await screen.findByText('A question?'));
    expect(screen.queryByText('Woven text')).toBeNull();
  });
});
