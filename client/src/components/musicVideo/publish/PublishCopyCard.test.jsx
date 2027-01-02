import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    expect(await screen.findByText(/X skipped: 300 characters/)).toBeVisible();
    expect(publishKit.saveCopy).toHaveBeenCalledWith({
      youtube: { description: 'a'.repeat(300) }, reddit: { title: 'Test Song', body: 'a'.repeat(300) },
    });
  });

  it('copies the notes into empty posts only, with no model call, and names what it skipped', async () => {
    const notes = 'x'.repeat(300);
    const project = { id: 'mv-1', name: 'Test Song', publishKit: { notes, copy: { facebook: { post: 'mine' } } } };
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    render(<PublishCopyCard project={project} publishKit={publishKit} enabledTargets={['youtube', 'x', 'facebook', 'tiktok']} />);
    fireEvent.click(await screen.findByRole('button', { name: /Release copy/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use my notes as the posts' }));
    await waitFor(() => expect(publishKit.saveCopy).toHaveBeenCalledTimes(1));
    expect(publishKit.saveCopy).toHaveBeenCalledWith({ youtube: { description: notes }, tiktok: { caption: notes } });
    expect(publishKit.draftCopy).not.toHaveBeenCalled();
    expect(screen.getByText('Filled 2 posts. Left 1 that already had text. X skipped: 300 characters, limit 280.')).toBeInTheDocument();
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
