import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PublishCopyCard from './PublishCopyCard.jsx';

const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  previewMusicVideoPublishCopy: vi.fn(async (_id, body) => ({
    prompt: `Example copy prompt: ${body.notes}`,
    promptAdditions: [{ id: 'publish-lyrics', label: 'Lyrics', text: 'Example lyrics' }, { id: 'publish-lyrics-shortened', label: 'Lyrics shortened to 4000 characters', text: 'Cut.' }],
  })),
}));

const PROJECT = { id: 'mv-1', name: 'Test Song', publishKit: {} };

describe('PublishCopyCard', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  });

  it('shows the notes count and the exact prompt with its labeled additions before Draft', async () => {
    const { previewMusicVideoPublishCopy } = await import('../../../services/apiMusicVideo.js');
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={{ ...PROJECT, publishKit: { notes: 'My story' } }} publishKit={publishKit} enabledTargets={['youtube']} />);
    expect(screen.getByText(/8 \/ 8,000 characters/)).toBeTruthy();
    fireEvent.click(screen.getByText('What Draft copy will send'));
    expect(await screen.findByRole('button', { name: '+ Lyrics shortened to 4000 characters' })).toBeTruthy();
    expect(previewMusicVideoPublishCopy).toHaveBeenCalledWith('mv-1', expect.objectContaining({ notes: 'My story' }), { silent: true });
    expect(publishKit.draftCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('Example copy prompt: My story')).toBeTruthy();
  });

  it('refreshes the prompt and unedited shared title after a release rename without replacing an edited shared title', async () => {
    const { previewMusicVideoPublishCopy } = await import('../../../services/apiMusicVideo.js');
    previewMusicVideoPublishCopy.mockResolvedValueOnce({ prompt: 'Original title', promptAdditions: [] });
    previewMusicVideoPublishCopy.mockResolvedValueOnce({ prompt: 'New release title', promptAdditions: [] });
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    const original = { ...PROJECT, source: { timelineId: 'example' } };
    const { rerender } = render(<PublishCopyCard project={original} publishKit={publishKit} enabledTargets={['youtube']} />);
    fireEvent.click(screen.getByText('What Draft copy will send'));
    fireEvent.click(await screen.findByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('Original title')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Use a shared title and copy'));
    expect(screen.getByLabelText('Shared title')).toHaveValue(PROJECT.name);
    rerender(<PublishCopyCard project={{ ...original, name: 'New release title' }} publishKit={publishKit} enabledTargets={['youtube']} />);
    expect(screen.queryByText('Original title')).toBeNull();
    expect(screen.getByText('Loading the prompt…')).toBeVisible();
    expect(screen.getByLabelText('Shared title')).toHaveValue('New release title');
    fireEvent.click(await screen.findByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('New release title')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Shared title'), { target: { value: 'My shared draft title' } });
    rerender(<PublishCopyCard project={{ ...original, name: 'Another release title' }} publishKit={publishKit} enabledTargets={['youtube']} />);
    expect(screen.getByLabelText('Shared title')).toHaveValue('My shared draft title');
    expect(publishKit.saveCopy).not.toHaveBeenCalled();
    expect(publishKit.draftCopy).not.toHaveBeenCalled();
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    const { unmount } = render(
      <PublishCopyCard project={PROJECT} publishKit={publishKit} enabledTargets={['youtube']} />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/i }));
    await waitFor(() => expect(publishKit.draftCopy).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'llm', model: 'model-a', effort: 'high' }),
      expect.any(Function),
    ));
    unmount();

    publishKit.draftCopy.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<PublishCopyCard project={PROJECT} publishKit={publishKit} enabledTargets={['youtube']} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/i }));
    await waitFor(() => expect(publishKit.draftCopy).toHaveBeenCalledTimes(1));
    expect(publishKit.draftCopy.mock.calls[0][0]).not.toHaveProperty('providerId');
    expect(publishKit.draftCopy.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('fills shared text once, respecting limits, finished posts and per-platform overrides', async () => {
    const project = { ...PROJECT, publishKit: { posts: { facebook: { url: 'https://example.org/post' } }, copy: { youtube: { title: 'Mine' } } } };
    const publishKit = { saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['youtube', 'facebook', 'reddit', 'x']} />);
    fireEvent.click(screen.getByLabelText('Use a shared title and copy'));
    fireEvent.change(screen.getByLabelText('Shared copy'), { target: { value: 'a'.repeat(300) } });
    expect(publishKit.saveCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Fill empty fields' }));
    expect(await screen.findByText('Filled 4 fields. Left 1 that already had text.')).toBeVisible();
    expect(publishKit.saveCopy).toHaveBeenCalledWith({
      youtube: { description: 'a'.repeat(300) }, reddit: { title: 'Test Song', body: 'a'.repeat(300) }, x: { hook: 'a'.repeat(300) },
    });
  });

  it('copies the notes into empty posts only, including the complete long X main post with no model call', async () => {
    const notes = 'x'.repeat(300);
    const project = { id: 'mv-1', name: 'Test Song', publishKit: { notes, copy: { facebook: { post: 'mine' } } } };
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['youtube', 'x', 'facebook', 'tiktok']} />);
    fireEvent.click(await screen.findByRole('button', { name: /Release copy/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use my notes as the posts' }));
    await waitFor(() => expect(publishKit.saveCopy).toHaveBeenCalledTimes(1));
    expect(publishKit.saveCopy).toHaveBeenCalledWith({ youtube: { description: notes }, x: { hook: notes }, tiktok: { caption: notes } });
    expect(publishKit.draftCopy).not.toHaveBeenCalled();
    expect(screen.getByText('Filled 3 posts. Left 1 that already had text.')).toBeInTheDocument();
  });
  it('shows and updates live release title defaults without writing them, preserves explicit and posted titles, and allows shared overrides', async () => {
    const original = { id: 'mp-release', name: 'Example Film', source: { timelineId: 'cut' }, publishKit: {
      copy: { youtube: { title: 'Custom YouTube title' }, shorts: { title: ' ' }, substack: { title: 'Already posted' } },
      posts: { substack: { postedAt: '2026-01-01' } },
    } };
    const publishKit = { saveCopy: vi.fn(async () => true), draftCopy: vi.fn() };
    const enabledTargets = ['youtube', 'shorts', 'reddit', 'stackerNews', 'substack'];
    const { rerender } = render(<PublishCopyCard project={original} publishKit={publishKit} enabledTargets={enabledTargets} />);
    const titleFor = platform => within(screen.getByRole('group', { name: platform })).getByLabelText('Title');
    expect(titleFor('YouTube')).toHaveValue('Custom YouTube title');
    for (const platform of ['YouTube Shorts', 'Reddit', 'Stacker News']) expect(titleFor(platform)).toHaveValue(original.name);
    expect(titleFor('Substack')).toHaveValue('Already posted');
    rerender(<PublishCopyCard project={{ ...original, name: 'Renamed Film' }} publishKit={publishKit} enabledTargets={enabledTargets} />);
    expect(titleFor('YouTube')).toHaveValue('Custom YouTube title');
    for (const platform of ['YouTube Shorts', 'Reddit', 'Stacker News']) expect(titleFor(platform)).toHaveValue('Renamed Film');
    expect(titleFor('Substack')).toHaveValue('Already posted');
    expect(publishKit.saveCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Release copy/ }));
    fireEvent.click(screen.getByLabelText('Use a shared title and copy'));
    expect(screen.getByLabelText('Shared title')).toHaveValue('Renamed Film');
    fireEvent.click(screen.getByRole('button', { name: 'Fill empty fields' }));
    expect(publishKit.saveCopy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Shared title'), { target: { value: 'Explicit shared heading' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill empty fields' }));
    await waitFor(() => expect(publishKit.saveCopy).toHaveBeenCalledExactlyOnceWith({
      shorts: { title: 'Explicit shared heading' }, reddit: { title: 'Explicit shared heading' }, stackerNews: { title: 'Explicit shared heading' },
    }));
  });

  it('keeps the whole notes and the separately configured X reply when filling its main hook', async () => {
    const notes = 'A real excerpt from the director. '.repeat(10).trim();
    const original = { ...PROJECT, publishKit: { notes, copy: { x: { story: 'An existing reply' } }, postOptions: { x: { xFollowup: true, xFollowupText: 'An independent follow-up' } } } };
    const publishKit = { saveCopy: vi.fn(async () => true), draftCopy: vi.fn() };
    render(<PublishCopyCard project={original} publishKit={publishKit} enabledTargets={['x']} />);
    fireEvent.click(screen.getByRole('button', { name: /Release copy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Use my notes as the posts' }));
    await waitFor(() => expect(publishKit.saveCopy).toHaveBeenCalledTimes(1));
    const patch = publishKit.saveCopy.mock.calls[0][0];
    expect(Object.keys(patch)).toEqual(['x']);
    expect(Object.keys(patch.x)).toEqual(['hook']);
    expect(patch.x.hook).toBe(notes);
    expect(screen.getByLabelText(/Making-of notes/)).toHaveValue(notes);
    expect(screen.getByLabelText('Story reply')).toHaveValue('An existing reply');
    expect(screen.getByText(/Turn off Follow-up to see it/)).toBeVisible();
  });

  it('accepts and persists the full long main post and reply independently with informational eligibility notices', async () => {
    const hook = 'Main post. '.repeat(80).trim();
    const story = 'Reply. '.repeat(80).trim();
    const project = { ...PROJECT, publishKit: { copy: { x: { hook, story } } } };
    const publishKit = { saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['x']} />);
    const main = screen.getByLabelText('Hook post (no links)');
    const reply = screen.getByLabelText('Story reply');
    expect(main).toHaveValue(hook);
    expect(reply).toHaveValue(story);
    expect(screen.getAllByText(/Longer-post support may be required/)).toHaveLength(2);
    const edited = hook + '\n\nNew paragraph.';
    fireEvent.change(main, { target: { value: edited } });
    fireEvent.blur(main);
    await waitFor(() => expect(publishKit.saveCopy).toHaveBeenCalledExactlyOnceWith({ x: { hook: edited } }));
    expect(reply).toHaveValue(story);
  });

  it('keeps a previously edited or shortened X hook and explains how to replace it with the full notes', async () => {
    const notes = 'Original director’s notes. '.repeat(30).trim();
    const project = { ...PROJECT, publishKit: { notes, copy: { x: { hook: 'Existing X post', story: 'Existing reply' } } } };
    const publishKit = { saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['x']} />);
    fireEvent.click(screen.getByRole('button', { name: /Release copy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Use my notes as the posts' }));
    await act(async () => {});
    expect(screen.getByText(/Existing X main post kept. Clear it and fill again/)).toBeVisible();
    expect(screen.getByLabelText('Hook post (no links)')).toHaveValue('Existing X post');
    expect(publishKit.saveCopy).not.toHaveBeenCalled();
  });

  // Catches a typed post or note dropped on a stage switch, and a blur-then-unmount saving twice.
  it('saves pending copy and notes when the card unmounts, once after a blur', async () => {
    const project = { id: 'mv-1', name: 'Test Song', publishKit: { notes: 'old notes', copy: { youtube: { title: 'Old' } } } };
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    const { unmount } = render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['youtube']} />);
    fireEvent.click(await screen.findByRole('button', { name: /Release copy/ }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'New title' } });
    fireEvent.change(screen.getByLabelText(/Making-of notes/), { target: { value: 'new notes' } });
    unmount();
    expect(publishKit.saveCopy).toHaveBeenCalledTimes(2);
    expect(publishKit.saveCopy).toHaveBeenCalledWith({ youtube: { title: 'New title' } });
    expect(publishKit.saveCopy).toHaveBeenCalledWith({ notes: 'new notes' });

    publishKit.saveCopy.mockClear();
    const second = render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['youtube']} />);
    fireEvent.click(await screen.findByRole('button', { name: /Release copy/ }));
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Blurred' } });
    fireEvent.blur(title);
    second.unmount();
    expect(publishKit.saveCopy).toHaveBeenCalledTimes(1);
  });
});
