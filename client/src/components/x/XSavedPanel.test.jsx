import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getXSaved: vi.fn(), updateXSavedWatch: vi.fn(), checkXSaved: vi.fn(), addXSaved: vi.fn(),
  updateXSavedPost: vi.fn(), refreshXSavedPost: vi.fn(), runXSavedAction: vi.fn(),
}));
vi.mock('../../services/apiX.js', () => api);
const brainApi = vi.hoisted(() => ({ createBrainLink: vi.fn() }));
vi.mock('../../services/apiBrain.js', () => brainApi);
vi.mock('../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn(async () => [{ id: 'mb-1', name: 'Neon nights' }]) }));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
const clipboard = vi.hoisted(() => ({ copyToClipboard: vi.fn() }));
vi.mock('../../lib/clipboard.js', () => clipboard);
vi.mock('../../services/socket', () => ({ default: socket }));

const { default: XSavedPanel } = await import('./XSavedPanel.jsx');

const account = { id: '00000000-0000-4000-8000-000000000001', username: 'example_user' };
const signalsVersion = 2;
const watch = { enabled: false, sources: ['like', 'bookmark'], intervalMinutes: 30, triage: 'agent', checkedAt: null, lastError: '' };
const videoPost = {
  accountId: account.id, remoteId: '42', sources: ['like'], sourceUrl: 'https://x.com/example_author/status/42',
  authorHandle: 'example_author', body: 'a short film', state: 'new', note: '', decidedBy: '', actions: [], firstSeenAt: '2026-01-01T00:00:00Z',
  signals: { v: signalsVersion, readable: true, partialText: false, hasVideo: true, imageCount: 0, repos: [], software: false },
  suggestions: [{ action: 'download-video', reason: 'The post has a video.' }],
};
const renderPanel = (entry = '/') => render(<MemoryRouter initialEntries={[entry]}><XSavedPanel account={account} /></MemoryRouter>);

describe('XSavedPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getXSaved.mockResolvedValue({ watch, posts: [videoPost], counts: { pending: 1, baseline: 1, done: 0, all: 2 } });
  });

  it('shows posts needing a decision with their signals, and runs a chosen action', async () => {
    const user = userEvent.setup();
    api.runXSavedAction.mockResolvedValue({
      post: { ...videoPost, actions: [{ action: 'download-video', status: 'done', actor: 'operator', at: '2026-01-01T00:01:00Z', ref: { videoId: 'job-1' } }] },
      result: { status: 'done' },
    });
    renderPanel();
    expect(await screen.findByText('a short film')).toBeInTheDocument();
    expect(screen.getByText('Video')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open on X' })).toHaveAttribute('href', videoPost.sourceUrl);
    expect(screen.queryByText('Partial preview')).not.toBeInTheDocument();
    expect(screen.getAllByText('Needs a decision (1)').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Download the video' }));
    expect(api.runXSavedAction).toHaveBeenCalledWith(account.id, '42', { action: 'download-video' }, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open video downloads' })).toHaveAttribute('href', '/devtools/video-download');
  });

  it('links the tab to sign in on when a check finds X signed out', async () => {
    const user = userEvent.setup();
    api.checkXSaved.mockRejectedValue(Object.assign(new Error('Sign in to X in the PortOS browser'), { context: { livePath: '/browser/live/TAB1' } }));
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in to X in the PortOS browser');
    expect(screen.getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
  });

  it('records manual creator examples without changing triage or requesting X actions', async () => {
    const user = userEvent.setup();
    api.updateXSavedPost.mockImplementation(async (_account, _post, { creatorReference }) => ({ ...videoPost, creatorReference }));
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Add creator reference' }));
    await user.selectOptions(screen.getByLabelText('Audience relevance'), 'relevant');
    await user.type(screen.getByLabelText('Observed views'), '5000');
    await user.type(screen.getByLabelText('Observed author followers'), '500');
    await user.type(screen.getByLabelText('Community, technique or reference notes'), 'Indie animation community');
    await user.click(screen.getByRole('button', { name: 'Save creator reference' }));
    expect(api.updateXSavedPost).toHaveBeenCalledWith(account.id, '42', { creatorReference: {
      relevance: 'relevant', source: 'x-public', approximate: true, views: 5000, followers: 500,
      note: 'Indie animation community', publishedAt: null, observedAt: expect.any(String),
    } }, { silent: true });
    expect(await screen.findByText(/Views\/followers: 10×/)).toBeInTheDocument();
    expect(screen.getByText(/Creator reference · Relevant to my audience/)).toBeInTheDocument();
    expect(api.runXSavedAction).not.toHaveBeenCalled();
    expect(api.refreshXSavedPost).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Remove reference' }));
    await user.click(screen.getByRole('button', { name: 'Confirm remove reference' }));
    expect(api.updateXSavedPost).toHaveBeenLastCalledWith(account.id, '42', { creatorReference: null }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Add creator reference' })).toBeInTheDocument();
  });

  it('uses server-wide filters for creator relevance, observation age and ratio', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('a short film');
    await user.selectOptions(screen.getByLabelText('Creator references'), 'adjacent');
    await user.selectOptions(screen.getByLabelText('Post age at observation'), '24-72h');
    await user.selectOptions(screen.getByLabelText('Views / author followers'), '5');
    await waitFor(() => expect(api.getXSaved).toHaveBeenLastCalledWith(account.id,
      { reference: 'adjacent', ageBand: '24-72h', minRatio: '5' }, { silent: true, signal: expect.any(AbortSignal) }));
  });

  it('shows a screening hold without hiding the preview or manual review controls', async () => {
    const post = { ...videoPost, signals: { ...videoPost.signals, screeningHold: { code: 'security-guard-low-confidence' } } };
    api.getXSaved.mockResolvedValueOnce({ watch, posts: [post], signalsVersion });
    renderPanel();
    expect(await screen.findByText(/Automation held by Abuse Guard .*security-guard-low-confidence/)).toBeInTheDocument();
    expect(screen.getByText(videoPost.body)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh preview' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Mark done' })).toBeEnabled();
  });

  it('requests each tab once, appends older rows, and preserves account-wide badges', async () => {
    const user = userEvent.setup();
    const counts = { pending: 30, baseline: 250, done: 1, all: 281 };
    const nextBefore = '2026-01-02T00:00:00.000900Z/1051';
    const baseline = { ...videoPost, state: 'baseline', remoteId: '1051', body: 'First baseline page' };
    api.getXSaved.mockResolvedValueOnce({ watch, posts: [videoPost], counts, nextBefore: null })
      .mockResolvedValueOnce({ watch, posts: [baseline], counts, nextBefore })
      .mockResolvedValueOnce({ watch, posts: [{ ...baseline, remoteId: '1050', body: 'Older baseline post' }], counts, nextBefore: null });

    renderPanel();
    const previous = await screen.findByRole('button', { name: 'Saved before watching (250)' });
    expect(screen.getByRole('button', { name: 'Needs a decision (30)' })).toBeInTheDocument();
    await user.click(previous);
    await user.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('Older baseline post')).toBeInTheDocument();
    expect(screen.getByText('First baseline page')).toBeInTheDocument();
    expect(screen.queryByText('a short film')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument();
    expect(api.getXSaved.mock.calls).toEqual([
      [account.id, { state: 'pending' }, { silent: true, signal: expect.any(AbortSignal) }],
      [account.id, { state: 'baseline' }, { silent: true, signal: expect.any(AbortSignal) }],
      [account.id, { state: 'baseline', before: nextBefore }, { silent: true, signal: expect.any(AbortSignal) }],
    ]);
  });

  it('restores tab, search and filters from the URL and offers to clear them when nothing matches', async () => {
    const user = userEvent.setup();
    api.getXSaved.mockResolvedValue({ watch, posts: [], counts: { pending: 0, baseline: 0, done: 0, all: 0 } });
    renderPanel('/?state=done&q=100%25_off&media=video&source=bookmark');
    expect(await screen.findByText(/No saved posts match these filters/)).toBeInTheDocument();
    expect(api.getXSaved.mock.calls[0]).toEqual([
      account.id, { state: 'done', q: '100%_off', media: 'video', source: 'bookmark' }, { silent: true, signal: expect.any(AbortSignal) },
    ]);
    expect(screen.getByRole('searchbox', { name: 'Search saved posts' })).toHaveValue('100%_off');
    expect(screen.getByRole('checkbox', { name: 'With video' })).toBeChecked();
    await user.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    await waitFor(() => expect(api.getXSaved.mock.calls.at(-1)[1]).toEqual({ state: 'done' }));
    expect(screen.getByRole('searchbox', { name: 'Search saved posts' })).toHaveValue('');
  });

  it('debounces the search into one query-wide request', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('a short film');
    await user.type(screen.getByRole('searchbox', { name: 'Search saved posts' }), 'film');
    await waitFor(() => expect(api.getXSaved.mock.calls.at(-1)[1]).toEqual({ state: 'pending', q: 'film' }));
    expect(api.getXSaved.mock.calls.filter(([, query]) => query.q).length).toBe(1);
  });

  it('replaces the search field when the URL query changes outside the panel', async () => {
    const user = userEvent.setup();
    let navigate;
    const NavProbe = () => { navigate = useNavigate(); return null; };
    render(<MemoryRouter initialEntries={['/?q=film']}><NavProbe /><XSavedPanel account={account} /></MemoryRouter>);
    const search = await screen.findByRole('searchbox', { name: 'Search saved posts' });
    expect(search).toHaveValue('film');
    act(() => navigate('/?q=robots'));
    await waitFor(() => expect(search).toHaveValue('robots'));
    await waitFor(() => expect(api.getXSaved.mock.calls.at(-1)[1]).toEqual({ state: 'pending', q: 'robots' }));
    act(() => navigate('/'));
    await waitFor(() => expect(search).toHaveValue(''));
    await user.type(search, 'cats');
    await waitFor(() => expect(api.getXSaved.mock.calls.at(-1)[1]).toEqual({ state: 'pending', q: 'cats' }));
    expect(search).toHaveValue('cats');
  });

  it('ignores a late response after switching to another tab', async () => {
    const user = userEvent.setup();
    const counts = { pending: 1, baseline: 1, done: 1, all: 3 };
    const delayed = Promise.withResolvers();
    api.getXSaved.mockResolvedValueOnce({ watch, posts: [videoPost], counts })
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce({ watch, posts: [{ ...videoPost, state: 'done', body: 'Reviewed post' }], counts });

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Saved before watching (1)' }));
    await user.click(screen.getByRole('button', { name: 'Done (1)' }));
    expect(await screen.findByText('Reviewed post')).toBeInTheDocument();
    await act(async () => delayed.resolve({ watch, posts: [{ ...videoPost, state: 'baseline', body: 'Stale baseline' }], counts }));
    expect(screen.getByText('Reviewed post')).toBeInTheDocument();
    expect(screen.queryByText('Stale baseline')).not.toBeInTheDocument();
  });

  it('shows a pending download as in progress and offers a retry on the latest failed one', async () => {
    const user = userEvent.setup();
    const download = (status, extra = {}) => ({ action: 'download-video', actor: 'agent', at: '2026-01-01T00:01:00Z', ref: { videoId: `job-${status}` }, status, ...extra });
    const failed = download('failed', { error: 'ERROR: No video could be found in this post' });
    api.getXSaved.mockResolvedValue({ watch, posts: [{ ...videoPost, actions: [download('done', { at: '2026-01-01T00:00:00Z' }), failed] }, { ...videoPost, remoteId: '43', actions: [failed, download('pending')] }] });
    api.runXSavedAction.mockResolvedValue({ post: { ...videoPost, actions: [failed, download('pending')] }, result: { status: 'pending' } });
    renderPanel();
    expect(await screen.findByText('In progress')).toBeInTheDocument();
    expect(screen.getAllByText('ERROR: No video could be found in this post')).toHaveLength(2);
    // Only the post whose latest download failed offers a retry; a failed entry links nowhere.
    expect(screen.getAllByRole('link', { name: 'Open video downloads' })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(api.runXSavedAction).toHaveBeenCalledWith(account.id, '42', { action: 'download-video' }, { silent: true });
    expect(await screen.findByText(/started\. It shows Done once the video is in the library/)).toBeInTheDocument();
  });

  it('shows pending software research and updates its receipt after a saved-post event', async () => {
    const user = userEvent.setup();
    const pending = {
      action: 'research-software', status: 'pending', actor: 'operator', at: '2026-01-01T00:01:00Z',
      ref: { taskId: 'task-research' },
    };
    api.runXSavedAction.mockResolvedValue({ post: { ...videoPost, actions: [pending] }, result: pending });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Research the software for PortOS' }));
    expect(await screen.findByText('Pending')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open agent task' })).toHaveAttribute('href', '/cos/tasks?task=task-research');
    expect(screen.getByText('Research the software for PortOS: Agent task queued.')).toBeInTheDocument();

    api.getXSaved.mockResolvedValue({ watch, posts: [{ ...videoPost, actions: [{ ...pending, status: 'done' }] }] });
    const onChanged = socket.on.mock.calls.find(([name]) => name === 'x:saved:changed')[1];
    await act(async () => onChanged({ accountId: account.id }));
    expect(within(screen.getByRole('listitem')).getByText('Done')).toBeInTheDocument();
  });

  it('shows the YouTube provider and suggestion reason for a saved player card, with quoted cards shown in context', async () => {
    const externalVideo = { provider: 'youtube', url: 'https://www.youtube.com/watch?v=Ab1_cD2-eF3' };
    const cardPost = {
      ...videoPost,
      signals: { readable: true, hasVideo: false, externalVideo },
      suggestions: [{ action: 'download-video', reason: 'The post has a YouTube video card.' }],
    };
    const quotePost = {
      ...videoPost,
      remoteId: '43',
      signals: { readable: true, hasVideo: false, quotedPost: { url: 'https://x.com/i/status/42', externalVideo } },
      suggestions: [{ action: 'just-liked', reason: 'The YouTube video card belongs to the quoted post.' }],
    };
    api.getXSaved.mockResolvedValue({ watch, posts: [cardPost, quotePost] });
    renderPanel();

    expect(await screen.findByText('YouTube video card')).toBeInTheDocument();
    expect(screen.getByText('Suggested: The post has a YouTube video card.')).toBeInTheDocument();
    expect(screen.getByText('Quoted YouTube card')).toBeInTheDocument();
    expect(screen.getByText('Suggested: The YouTube video card belongs to the quoted post.')).toBeInTheDocument();
    expect(screen.queryByText('Video')).not.toBeInTheDocument();
  });

  it('adds a post to an existing mood board through the picker', async () => {
    const user = userEvent.setup();
    api.runXSavedAction.mockResolvedValue({ post: videoPost, result: { status: 'done' } });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Add to a mood board' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Neon nights' })).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Existing mood board'), 'mb-1');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(api.runXSavedAction).toHaveBeenCalledWith(account.id, '42', { action: 'add-to-mood-board', boardId: 'mb-1' }, { silent: true });
  });

  it('offers local renders only for Mind triage and leaves them off until selected', async () => {
    const user = userEvent.setup();
    api.getXSaved.mockResolvedValue({ watch: { ...watch, triage: 'mind' }, posts: [] });
    api.updateXSavedWatch.mockResolvedValue({ ...watch, triage: 'mind', allowMindRenders: true });
    renderPanel();
    const renders = await screen.findByRole('checkbox', { name: /Let Mind queue local draft renders/i });
    expect(renders).not.toBeChecked();
    await user.click(renders);
    expect(api.updateXSavedWatch).toHaveBeenCalledExactlyOnceWith(account.id, { allowMindRenders: true }, { silent: true });
    await waitFor(() => expect(renders).toBeChecked());
  });

  it('defaults to source posts and persists opting in to all replies', async () => {
    const user = userEvent.setup();
    const updated = { ...watch, replyLikes: 'all', ignoreReplyLikes: false, ignoreOwnReplyLikes: false };
    api.updateXSavedWatch.mockResolvedValue(updated);
    api.getXSaved.mockResolvedValueOnce({ watch, posts: [] }).mockResolvedValue({ watch: updated, posts: [] });
    renderPanel();
    const likedPosts = await screen.findByRole('combobox', { name: 'Which liked posts to watch' });
    expect(likedPosts).toHaveValue('source');
    await user.selectOptions(likedPosts, 'all');
    expect(api.updateXSavedWatch).toHaveBeenCalledExactlyOnceWith(account.id, { replyLikes: 'all' }, { silent: true });
    await waitFor(() => expect(likedPosts).toHaveValue('all'));
  });

  it('keeps other posts interactive while one post action is in flight', async () => {
    const user = userEvent.setup();
    const deferred = Promise.withResolvers();
    const otherPost = { ...videoPost, remoteId: '43', body: 'second post' };
    api.getXSaved.mockResolvedValue({ watch, posts: [videoPost, otherPost] });
    api.runXSavedAction.mockReturnValueOnce(deferred.promise);
    renderPanel();
    const cards = await screen.findAllByRole('article');
    await user.click(within(cards[0]).getByRole('button', { name: 'Download the video' }));
    expect(within(cards[0]).getByRole('button', { name: 'Download the video' })).toBeDisabled();
    expect(within(cards[1]).getByRole('button', { name: 'Download the video' })).toBeEnabled();
    await act(async () => deferred.resolve({ post: videoPost, result: { status: 'done' } }));
  });

  it('sends an optional note when marking a post done', async () => {
    const user = userEvent.setup();
    api.updateXSavedPost.mockResolvedValue({ ...videoPost, state: 'done', note: 'Saved for later' });
    renderPanel();
    const noteField = await screen.findByPlaceholderText('Optional note…');
    await user.type(noteField, 'Saved for later');
    await user.click(screen.getByRole('button', { name: 'Mark done' }));
    expect(api.updateXSavedPost).toHaveBeenCalledWith(account.id, '42', { state: 'done', note: 'Saved for later' }, { silent: true });
  });

  it('saves a repository chip to Brain and links to an existing record on duplicate', async () => {
    const user = userEvent.setup();
    const repoPost = {
      ...videoPost,
      signals: { ...videoPost.signals, repos: [{ forge: 'github', slug: 'acme/demo' }] },
    };
    api.getXSaved.mockResolvedValue({ watch, posts: [repoPost] });
    brainApi.createBrainLink
      .mockResolvedValueOnce({ id: 'link-1' })
      .mockRejectedValueOnce(Object.assign(new Error('Duplicate'), { status: 409, code: 'DUPLICATE_URL', context: { existingId: 'link-9' } }));

    const { unmount } = renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Save to Brain' }));
    expect(brainApi.createBrainLink).toHaveBeenCalledWith({ url: 'https://github.com/acme/demo', autoClone: false }, { silent: true });
    expect(await screen.findByRole('link', { name: 'Saved' })).toHaveAttribute('href', '/brain/links?link=link-1');
    unmount();

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Save to Brain' }));
    expect(await screen.findByRole('link', { name: 'Already in Brain' })).toHaveAttribute('href', '/brain/links?link=link-9');
  });

  it('keeps older loaded rows when x:saved:changed reconciles page one', async () => {
    const user = userEvent.setup();
    const nextBefore = '2026-01-02T00:00:00.000900Z/42';
    const olderPost = { ...videoPost, remoteId: '41', body: 'older loaded post' };
    api.getXSaved
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts: { pending: 2, baseline: 0, done: 0, all: 2 }, nextBefore })
      .mockResolvedValueOnce({ watch, posts: [olderPost], counts: { pending: 2, baseline: 0, done: 0, all: 2 }, nextBefore: null })
      .mockResolvedValueOnce({ watch, posts: [{ ...videoPost, body: 'updated first post' }], counts: { pending: 2, baseline: 0, done: 0, all: 2 }, nextBefore });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('older loaded post')).toBeInTheDocument();
    const onChanged = socket.on.mock.calls.find(([name]) => name === 'x:saved:changed')[1];
    await act(async () => onChanged({ accountId: account.id }));
    expect(await screen.findByText('updated first post')).toBeInTheDocument();
    expect(screen.getByText('older loaded post')).toBeInTheDocument();
  });

  it('saves watch settings as they change', async () => {
    const user = userEvent.setup();
    api.updateXSavedWatch.mockResolvedValue({ ...watch, enabled: true });
    renderPanel();
    await user.click(await screen.findByLabelText('Watch automatically'));
    expect(api.updateXSavedWatch).toHaveBeenCalledWith(account.id, { enabled: true }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Watch automatically')).toBeChecked());
  });

  it('keeps a completed legacy preview on refresh failure, then updates the same card on retry', async () => {
    const user = userEvent.setup();
    const legacy = { ...videoPost, state: 'done', signals: { readable: true, quotesPost: true }, note: 'Reviewed already' };
    const refresh = Promise.withResolvers();
    api.getXSaved.mockResolvedValueOnce({ watch, signalsVersion, posts: [] }).mockResolvedValue({ watch, signalsVersion, posts: [legacy] });
    api.refreshXSavedPost.mockRejectedValueOnce(new Error('Check whether the post is still public on X and try again.'))
      .mockReturnValueOnce(refresh.promise);

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Done' }));
    await user.click(await screen.findByRole('button', { name: 'Refresh preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('try again');
    expect(screen.getByText('a short film')).toBeInTheDocument();
    expect(screen.getByText('Reviewed already')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refresh preview' }));
    expect(screen.getByRole('button', { name: 'Refreshing preview…' })).toBeDisabled();
    refresh.resolve({
      ...legacy,
      signals: { v: signalsVersion, readable: true, partialText: false, quotesPost: true, quotedPost: { url: 'https://x.com/i/status/9001', text: 'Updated quote' } },
    });
    expect(await screen.findByText('Updated quote')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /refresh.*preview/i })).not.toBeInTheDocument();
    expect(api.refreshXSavedPost).toHaveBeenCalledWith(account.id, '42', { silent: true });
  });

  it('offers refresh for an unreadable current preview, but not a readable current preview with missing fields', async () => {
    api.getXSaved.mockResolvedValue({ watch, signalsVersion, posts: [
      { ...videoPost, signals: { v: signalsVersion, readable: true, quotesPost: true } },
      { ...videoPost, remoteId: '43', signals: { v: signalsVersion, readable: false } },
    ] });
    renderPanel();
    expect(await screen.findByText('Could not inspect this post')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Refresh preview' })).toHaveLength(1);
  });

  it('labels a readable legacy preview as partial after refresh and links to the full post', async () => {
    const user = userEvent.setup();
    const body = 'Fog hid the far bank, but we could hear';
    const legacy = { ...videoPost, body, signals: { v: signalsVersion - 1, readable: true }, suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }] };
    api.getXSaved.mockResolvedValue({ watch, signalsVersion, posts: [legacy] });
    api.refreshXSavedPost.mockResolvedValue({ ...legacy, signals: { v: signalsVersion, readable: true, partialText: true }, suggestions: [] });

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Refresh preview' }));
    expect(await screen.findByText('Partial preview')).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Read full post on X' })).toHaveAttribute('href', legacy.sourceUrl);
    expect(screen.queryByText('Could not inspect this post')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Just liked, no action' })).not.toHaveAttribute('title');
  });

  it('renders embedded reply-parent context, id-only parents, and older rows without parent metadata', async () => {
    const replyWithVideoParent = {
      ...videoPost,
      remoteId: '50',
      body: 'Wait until the ending',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        replyParent: {
          statusId: '9001',
          url: 'https://x.com/i/status/9001',
          authorHandle: 'parent_creator',
          text: 'Original demo video thread',
          hasVideo: true,
          imageCount: 0,
        },
      },
      suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
    };
    const idOnlyReply = {
      ...videoPost,
      remoteId: '51',
      body: 'Exactly this',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        replyParent: {
          statusId: '9002',
          url: 'https://x.com/i/status/9002',
        },
      },
      suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
    };
    const olderRowWithoutParent = {
      ...videoPost,
      remoteId: '52',
      body: 'Standalone older row',
      signals: { readable: true, hasVideo: false, imageCount: 0, repos: [], software: false },
      suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
    };
    api.getXSaved.mockResolvedValue({ watch, posts: [replyWithVideoParent, idOnlyReply, olderRowWithoutParent] });
    renderPanel();

    expect(await screen.findByText('Original demo video thread')).toBeInTheDocument();
    expect(screen.getByText('Replying to @parent_creator')).toBeInTheDocument();
    expect(screen.getByText('Parent video')).toBeInTheDocument();
    expect(screen.queryByText('Video')).not.toBeInTheDocument();

    expect(screen.getByText('Replying to parent post')).toBeInTheDocument();
    const parentLinks = screen.getAllByRole('link', { name: /View parent on X/ });
    expect(parentLinks).toHaveLength(2);
    expect(parentLinks[0]).toHaveAttribute('href', 'https://x.com/i/status/9001');
    expect(parentLinks[1]).toHaveAttribute('href', 'https://x.com/i/status/9002');
    expect(screen.getByText('Standalone older row')).toBeInTheDocument();

    const card = (body) => within(screen.getByText(body).closest('article'));
    const study = { name: 'Study the style and test an original video' };
    expect(card('Wait until the ending').getByRole('button', study)).toBeEnabled();
    expect(card('Wait until the ending').getByText(/use the video from the post this replies to/)).toBeInTheDocument();
    expect(card('Standalone older row').getByRole('button', study)).toBeDisabled();
    expect(card('Standalone older row').getByText(/No video to download on this post/)).toBeInTheDocument();
  });

  it('renders quoted-post software and media context, older boolean-only rows, and ignores invalid quote URLs', async () => {
    const reactionToSoftwareDemo = {
      ...videoPost,
      remoteId: '60',
      body: 'Need this in my workflow',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        quotesPost: true,
        quotedPost: {
          statusId: '8001',
          url: 'https://x.com/i/status/8001',
          authorHandle: 'tool_builder',
          text: 'Open-source CLI tool demo',
          hasVideo: true,
          imageCount: 0,
          links: [],
          repos: [],
          software: true,
        },
      },
      suggestions: [{ action: 'research-software', reason: 'The quoted post looks like it is about software or models.' }],
    };
    const quoteWithRepo = {
      ...videoPost,
      remoteId: '61',
      body: 'Saving this repo',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        quotesPost: true,
        quotedPost: {
          statusId: '8002',
          url: 'https://x.com/i/status/8002',
          authorHandle: 'repo_author',
          text: 'Source code is live',
          hasVideo: false,
          imageCount: 1,
          links: [{ url: 'https://github.com/example-org/example-tool', host: 'github.com' }],
          repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
          software: true,
        },
      },
      suggestions: [{ action: 'research-software', reason: 'The quoted post links example-org/example-tool.' }],
    };
    const legacyQuoteBooleanOnly = {
      ...videoPost,
      remoteId: '62',
      body: 'Legacy quote reaction',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        quotesPost: true,
      },
      suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
    };
    const invalidQuoteUrl = {
      ...videoPost,
      remoteId: '63',
      body: 'Bad quote metadata',
      signals: {
        readable: true,
        hasVideo: false,
        imageCount: 0,
        repos: [],
        software: false,
        quotesPost: false,
        quotedPost: {
          statusId: 'bad',
          url: 'https://evil.example/status/8004',
          text: 'Should not render',
        },
      },
      suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
    };
    api.getXSaved.mockResolvedValue({
      watch,
      posts: [reactionToSoftwareDemo, quoteWithRepo, legacyQuoteBooleanOnly, invalidQuoteUrl],
    });
    renderPanel();

    expect(await screen.findByText('Open-source CLI tool demo')).toBeInTheDocument();
    expect(screen.getByText('Quoting @tool_builder')).toBeInTheDocument();
    expect(screen.getByText('Quoted video')).toBeInTheDocument();
    expect(screen.getByText('Quoted software')).toBeInTheDocument();
    expect(screen.queryByText('Video')).not.toBeInTheDocument();

    expect(screen.getByText('Quoting @repo_author')).toBeInTheDocument();
    expect(screen.getByText('Quoted example-org/example-tool')).toBeInTheDocument();
    expect(screen.getByText('Quoted 1 image')).toBeInTheDocument();

    const quoteLinks = screen.getAllByRole('link', { name: /View quoted post on X/ });
    expect(quoteLinks).toHaveLength(2);
    expect(quoteLinks[0]).toHaveAttribute('href', 'https://x.com/i/status/8001');
    expect(quoteLinks[1]).toHaveAttribute('href', 'https://x.com/i/status/8002');

    expect(screen.getByText('Quotes another post (details not captured)')).toBeInTheDocument();
    expect(screen.queryByText('Should not render')).not.toBeInTheDocument();
  });

  it.each([
    ['image', 'Proposed image'],
    ['video', 'Proposed video'],
  ])('links the Mind %s proposal to its Review action', async (kind, label) => {
    const actions = [{ action: `propose-${kind}`, status: 'done', actor: 'mind', ref: { kind, proposalId: 'proposal-1' } }];
    api.getXSaved.mockResolvedValue({ watch, posts: [{ ...videoPost, actions }] });
    renderPanel();
    const row = within((await screen.findByText(label)).closest('li'));
    expect(row.getByRole('link', { name: 'Review proposal' })).toHaveAttribute('href', '/review/media%3Aproposal-1?view=all');
  });

  it.each([
    [{ backend: 'fal' }, 'fal.ai image draft'],
    [{ backend: 'local' }, 'Local image draft'],
    [{}, 'Image draft'],
  ])('labels queued draft receipts with backend metadata %j', async (metadata, label) => {
    const actions = [{ action: 'render-image', status: 'done', actor: 'mind', ref: { mediaJobId: 'job-1', kind: 'image', ...metadata } }];
    api.getXSaved.mockResolvedValue({ watch, posts: [{ ...videoPost, actions }] });
    renderPanel();
    const row = within((await screen.findByText(label)).closest('li'));
    expect(row.getByText('Queued')).toBeInTheDocument();
    expect(row.getByRole('link', { name: 'Open Media History' })).toHaveAttribute('href', '/media/history');
  });

  it('explains that a queued style study follows its CoS task', async () => {
    const user = userEvent.setup();
    const result = { action: 'study-video-style', status: 'pending', actor: 'operator', ref: { taskId: 'task-1', studyId: 'study-1' } };
    api.runXSavedAction.mockResolvedValue({ post: { ...videoPost, actions: [result] }, result });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Study the style and test an original video' }));
    expect(await screen.findByText(/study task queued\. The entry updates when the task finishes\./)).toBeInTheDocument();
  });

  it('shows each style study attempt with its own state, and a finished one with its prompt and exact task and render links', async () => {
    const user = userEvent.setup();
    const at = '2026-01-01T00:01:00Z';
    const studyAction = (status, extra) => ({ action: 'study-video-style', status, actor: 'agent', at, ...extra });
    const actions = [
      studyAction('done', { ref: { taskId: 'task-legacy' } }),
      studyAction('done', { ref: { taskId: 'sys-task-1', studyId: 'study-1' }, study: { prompt: 'Grainy handheld night footage', videoHistoryId: 'render-1' } }),
      studyAction('blocked', { ref: { taskId: 'task-2', studyId: 'study-2' }, error: 'No default video model is configured' }),
      studyAction('failed', { ref: { taskId: 'task-3', studyId: 'study-3' }, error: 'The study finished without reporting its reusable prompt and render.' }),
      studyAction('pending', { ref: { taskId: 'task-4', studyId: 'study-4' } }),
      studyAction('failed', { error: 'The study task could not be queued' }),
    ];
    api.getXSaved.mockResolvedValue({ watch, posts: [{ ...videoPost, actions }] });
    renderPanel();
    const items = within(await screen.findByRole('article')).getAllByRole('listitem');
    expect(items.map((item) => item.firstChild.textContent)).toEqual(['Done', 'Done', 'Blocked', 'Failed', 'In progress', 'Failed']);
    expect(within(items[0]).getByRole('link', { name: 'Open agent task' })).toHaveAttribute('href', '/cos/tasks?task=task-legacy');
    expect(within(items[0]).queryByRole('link', { name: 'Open test render' })).toBeNull();
    expect(within(items[1]).getByRole('link', { name: 'Open agent task' })).toHaveAttribute('href', '/cos/tasks?task=sys-task-1&source=internal');
    expect(within(items[1]).getByRole('link', { name: 'Open test render' })).toHaveAttribute('href', '/media/history?preview=video%3Arender-1');
    expect(within(items[1]).getByText('Prompt: Grainy handheld night footage')).toBeInTheDocument();
    await user.click(within(items[1]).getByRole('button', { name: 'Copy prompt' }));
    expect(clipboard.copyToClipboard).toHaveBeenCalledWith('Grainy handheld night footage', 'Prompt copied');
    expect(within(items[2]).getByText('No default video model is configured')).toBeInTheDocument();
    expect(within(items[5]).queryByRole('link', { name: 'Open agent task' })).toBeNull();
    for (const item of items.slice(2)) expect(within(item).queryByRole('link', { name: 'Open test render' })).toBeNull();
  });

  it('preserves doneNote and renders the error inline in the failing card when marking done fails', async () => {
    const user = userEvent.setup();
    const otherPost = { ...videoPost, remoteId: '43', body: 'second post' };
    api.getXSaved.mockResolvedValue({ watch, posts: [videoPost, otherPost] });
    api.updateXSavedPost
      .mockRejectedValueOnce(new Error('Could not save status'))
      .mockResolvedValueOnce({ ...videoPost, state: 'done', note: 'Keep this note' });

    renderPanel();
    const cards = await screen.findAllByRole('article');
    const firstCard = within(cards[0]);
    const secondCard = within(cards[1]);
    const noteField = firstCard.getByPlaceholderText('Optional note…');

    await user.type(noteField, 'Keep this note');
    await user.click(firstCard.getByRole('button', { name: 'Mark done' }));

    expect(await firstCard.findByRole('alert')).toHaveTextContent('Could not save status');
    expect(secondCard.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(noteField).toHaveValue('Keep this note');

    await user.click(firstCard.getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(screen.queryByText('a short film')).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps MoodBoardPicker open with typed input on failure and disables controls with Adding… while in flight', async () => {
    const user = userEvent.setup();
    const firstAttempt = Promise.withResolvers();
    api.runXSavedAction
      .mockReturnValueOnce(firstAttempt.promise)
      .mockResolvedValueOnce({ post: videoPost, result: { status: 'done' } });

    renderPanel();
    const card = within(await screen.findByRole('article'));
    await user.click(card.getByRole('button', { name: 'Add to a mood board' }));
    const boardInput = card.getByLabelText('New mood board name');
    const boardSelect = card.getByLabelText('Existing mood board');
    await user.type(boardInput, 'Cyberpunk lighting');
    await user.click(card.getByRole('button', { name: 'Add' }));

    expect(boardSelect).toBeDisabled();
    expect(boardInput).toBeDisabled();
    expect(card.getByRole('button', { name: 'Adding…' })).toBeDisabled();
    expect(card.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => firstAttempt.reject(new Error('Mood board service unavailable')));

    expect(await card.findByRole('alert')).toHaveTextContent('Mood board service unavailable');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(card.getByLabelText('New mood board name')).toHaveValue('Cyberpunk lighting');
    expect(card.getByRole('button', { name: 'Add' })).toBeEnabled();

    await user.click(card.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(card.queryByLabelText('New mood board name')).not.toBeInTheDocument());
    expect(card.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears a card error when a subsequent action starts or when the post leaves the current filter', async () => {
    const user = userEvent.setup();
    const retryDeferred = Promise.withResolvers();
    api.getXSaved
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts: { pending: 1, baseline: 0, done: 0, all: 1 } })
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts: { pending: 1, baseline: 0, done: 0, all: 1 } })
      .mockResolvedValueOnce({ watch, posts: [], counts: { pending: 1, baseline: 0, done: 0, all: 1 } })
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts: { pending: 1, baseline: 0, done: 0, all: 1 } });
    api.runXSavedAction
      .mockRejectedValueOnce(new Error('Download failed'))
      .mockReturnValueOnce(retryDeferred.promise);

    renderPanel();
    const card = within(await screen.findByRole('article'));
    await user.click(card.getByRole('button', { name: 'Download the video' }));
    expect(await card.findByRole('alert')).toHaveTextContent('Download failed');

    // Switching to a tab where the post is absent clears its stale card error.
    await user.click(screen.getByRole('button', { name: 'Done (0)' }));
    await screen.findByText('No posts here.');
    await user.click(screen.getByRole('button', { name: 'Needs a decision (1)' }));
    const reloadedCard = within(await screen.findByRole('article'));
    expect(reloadedCard.queryByRole('alert')).not.toBeInTheDocument();

    // Starting a new action clears an existing card error immediately while in flight.
    api.runXSavedAction.mockReset();
    api.runXSavedAction
      .mockRejectedValueOnce(new Error('Temporary error'))
      .mockReturnValueOnce(retryDeferred.promise);
    api.getXSaved.mockResolvedValue({ watch, posts: [videoPost], counts: { pending: 1, baseline: 0, done: 0, all: 1 } });

    await user.click(reloadedCard.getByRole('button', { name: 'Download the video' }));
    expect(await reloadedCard.findByRole('alert')).toHaveTextContent('Temporary error');

    await user.click(reloadedCard.getByRole('button', { name: 'Download the video' }));
    expect(reloadedCard.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => retryDeferred.resolve({ post: videoPost, result: { status: 'done' } }));
  });

  it('shows inline creator reference errors and scoped Saving… and Removing… labels only for its own mutations', async () => {
    const user = userEvent.setup();
    const saveDeferred = Promise.withResolvers();
    const removeDeferred = Promise.withResolvers();
    const downloadDeferred = Promise.withResolvers();
    const savedRef = {
      relevance: 'relevant', source: 'x-public', approximate: true, views: 5000, followers: 500,
      note: 'Great pacing', publishedAt: null, observedAt: '2026-01-02T00:00:00.000Z',
    };
    api.updateXSavedPost
      .mockReturnValueOnce(saveDeferred.promise)
      .mockResolvedValueOnce({ ...videoPost, creatorReference: savedRef })
      .mockReturnValueOnce(removeDeferred.promise);
    api.runXSavedAction.mockReturnValueOnce(downloadDeferred.promise);

    renderPanel();
    const card = within(await screen.findByRole('article'));
    const refSection = within(card.getByRole('region', { name: 'Creator reference' }));

    await user.click(refSection.getByRole('button', { name: 'Add creator reference' }));
    await user.type(refSection.getByLabelText('Community, technique or reference notes'), 'Great pacing');

    // Another action on the same card disables the form without showing Saving….
    await user.click(card.getByRole('button', { name: 'Download the video' }));
    expect(refSection.getByRole('button', { name: 'Save creator reference' })).toBeDisabled();
    expect(refSection.queryByRole('button', { name: 'Saving…' })).not.toBeInTheDocument();
    await act(async () => downloadDeferred.resolve({ post: videoPost, result: { status: 'done' } }));

    // Saving shows Saving… and renders inline error inside the Creator reference region on failure.
    await user.click(refSection.getByRole('button', { name: 'Save creator reference' }));
    expect(refSection.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => saveDeferred.reject(new Error('Could not save creator reference')));

    expect(await refSection.findByRole('alert')).toHaveTextContent('Could not save creator reference');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(refSection.getByLabelText('Community, technique or reference notes')).toHaveValue('Great pacing');
    expect(refSection.getByRole('button', { name: 'Save creator reference' })).toBeEnabled();

    // Retry succeeds, then removing shows Removing… and disables Cancel while in flight.
    await user.click(refSection.getByRole('button', { name: 'Save creator reference' }));
    await refSection.findByRole('button', { name: 'Remove reference' });
    await user.click(refSection.getByRole('button', { name: 'Remove reference' }));
    await user.click(refSection.getByRole('button', { name: 'Confirm remove reference' }));

    expect(refSection.getByRole('button', { name: 'Removing…' })).toBeDisabled();
    expect(refSection.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => removeDeferred.resolve({ ...videoPost, creatorReference: null }));
    expect(await refSection.findByRole('button', { name: 'Add creator reference' })).toBeInTheDocument();
  });

  it('keeps an older loaded card, its draft inputs, and its inline error after a per-card failure recovery read', async () => {
    const user = userEvent.setup();
    const nextBefore = '2026-01-02T00:00:00.000900Z/42';
    const olderPost = { ...videoPost, remoteId: '41', body: 'older loaded post' };
    const counts = { pending: 2, baseline: 0, done: 0, all: 2 };
    const doneRecovery = Promise.withResolvers();
    const boardRecovery = Promise.withResolvers();
    api.getXSaved
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts, nextBefore })
      .mockResolvedValueOnce({ watch, posts: [olderPost], counts, nextBefore: null })
      .mockReturnValueOnce(doneRecovery.promise)
      .mockReturnValueOnce(boardRecovery.promise);
    api.updateXSavedPost.mockRejectedValueOnce(new Error('Could not mark older post done'));
    api.runXSavedAction.mockRejectedValueOnce(new Error('Mood board service unavailable'));

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('older loaded post')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument();

    const cards = screen.getAllByRole('article');
    const firstCard = within(cards[0]);
    const olderCard = within(cards[1]);
    const noteField = olderCard.getByPlaceholderText('Optional note…');

    await user.type(noteField, 'Keep older note');
    await user.click(olderCard.getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(api.getXSaved).toHaveBeenCalledTimes(3));
    await act(async () => doneRecovery.resolve({ watch, posts: [videoPost], counts, nextBefore }));

    expect(screen.getByText('older loaded post')).toBeInTheDocument();
    expect(screen.getByText('a short film')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument();
    expect(olderCard.getByPlaceholderText('Optional note…')).toHaveValue('Keep older note');
    expect(olderCard.getByRole('alert')).toHaveTextContent('Could not mark older post done');
    expect(firstCard.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(olderCard.getByRole('button', { name: 'Add to a mood board' }));
    await user.type(olderCard.getByLabelText('New mood board name'), 'Older board draft');
    await user.click(olderCard.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(api.getXSaved).toHaveBeenCalledTimes(4));
    await act(async () => boardRecovery.resolve({ watch, posts: [videoPost], counts, nextBefore }));

    expect(screen.getByText('older loaded post')).toBeInTheDocument();
    expect(olderCard.getByLabelText('New mood board name')).toHaveValue('Older board draft');
    expect(olderCard.getByRole('alert')).toHaveTextContent('Mood board service unavailable');
    expect(firstCard.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('prunes a failing older card and its error when the recovery read shows it left the collection', async () => {
    const user = userEvent.setup();
    const nextBefore = '2026-01-02T00:00:00.000900Z/42';
    const olderPost = { ...videoPost, remoteId: '41', body: 'older loaded post' };
    const recovery = Promise.withResolvers();
    api.getXSaved
      .mockResolvedValueOnce({ watch, posts: [videoPost], counts: { pending: 2, baseline: 0, done: 0, all: 2 }, nextBefore })
      .mockResolvedValueOnce({ watch, posts: [olderPost], counts: { pending: 2, baseline: 0, done: 0, all: 2 }, nextBefore: null })
      .mockReturnValueOnce(recovery.promise);
    api.updateXSavedPost.mockRejectedValueOnce(new Error('Already moved'));

    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('older loaded post')).toBeInTheDocument();

    const olderCard = within(screen.getAllByRole('article')[1]);
    await user.click(olderCard.getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(api.getXSaved).toHaveBeenCalledTimes(3));
    await act(async () => recovery.resolve({ watch, posts: [videoPost], counts: { pending: 1, baseline: 0, done: 1, all: 2 }, nextBefore: null }));

    await waitFor(() => expect(screen.queryByText('older loaded post')).not.toBeInTheDocument());
    expect(screen.getByText('a short film')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

