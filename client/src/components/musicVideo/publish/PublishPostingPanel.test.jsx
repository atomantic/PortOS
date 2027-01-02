/**
 * Posting panel (#9282): hidden until the kit is built, fills a draft with the
 * platform's options, shows the filled draft for review, posts only on the
 * explicit Post press, and keeps a sign-in refusal beside its platform.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getTrack } from '../../../services/apiTracks.js';
import PublishPostingPanel, { PUBLISH_TARGETS } from './PublishPostingPanel.jsx';

vi.mock('../../../services/apiTracks.js', () => ({ getTrack: vi.fn() }));

vi.mock('../../imageGen/GalleryImagePicker', () => ({
  default: ({ onSelect }) => <button type="button" onClick={() => onSelect({ filename: 'artwork.png' })}>Pick artwork.png</button>,
}));

// Publish cards and platform rows fold when done; open everything so a test sees the whole page.
const expandAll = () => { for (let b = screen.queryAllByRole('button', { expanded: false }); b.length; b = screen.queryAllByRole('button', { expanded: false })) b.forEach((x) => fireEvent.click(x)); };

const ALL = ['youtube', 'suno', 'sunoHook', 'x', 'linkedin', 'facebook', 'shorts', 'tiktok', 'instagram', 'reddit', 'stackerNews', 'substack', 'substackNotes', 'distrokid'];
const hook = (over = {}) => ({ drafts: {}, busy: {}, errors: {}, prepare: vi.fn(), submit: vi.fn(), discard: vi.fn(), enabledTargets: ALL, platforms: {}, recordPost: vi.fn(async () => null), ...over });
const project = (kit = {}) => ({ id: 'mv-1', publishKit: { builtAt: '2026-01-01T00:00:00.000Z', thumbnails: ['t1.jpg'], ...kit } });
const row = (label) => screen.getAllByRole('listitem').find((li) => li.querySelector('h4 button > span')?.firstChild?.textContent === label);

describe('PublishPostingPanel (#9282)', () => {
  it('defaults Instagram reel sharing on, saves an explicit opt-out, and never prepares Facebook separately', async () => {
    const savePostOptions = vi.fn(async () => true);
    const publishing = hook({ enabledTargets: ['instagram', 'facebook'], savePostOptions });
    const { unmount } = render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const instagram = within(row('Instagram Reels'));
    const choice = instagram.getByLabelText('Also share this reel to Facebook');
    expect(choice).toBeChecked();
    fireEvent.click(instagram.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('instagram', {});
    fireEvent.click(choice);
    expect(choice).not.toBeChecked();
    fireEvent.click(instagram.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('instagram', { instagramShareToFacebook: false });
    unmount();
    expect(savePostOptions).toHaveBeenCalledWith('mv-1', 'instagram', { instagramShareToFacebook: false });
    expect(publishing.prepare.mock.calls.every(([target]) => target === 'instagram')).toBe(true);
    expect(publishing.recordPost).not.toHaveBeenCalled();
    render(<PublishPostingPanel project={project({ postOptions: { instagram: { instagramShareToFacebook: false } } })} publishing={{ ...publishing,
      drafts: { instagram: { summary: { 'Facebook destination': 'Example Page · Public', 'Facebook reel sharing': 'Off for this reel' } } } }} />);
    expandAll();
    const restored = within(row('Instagram Reels'));
    expect(restored.getByLabelText('Also share this reel to Facebook')).not.toBeChecked();
    expect(restored.getByText('Example Page · Public')).toBeVisible();
    expect(restored.getByText('Off for this reel')).toBeVisible();
    expect(within(row('Facebook')).getByText('To do')).toBeVisible();
  });

  it('chooses and previews exact native render per release destination independently', () => {
    const publishing = hook({ enabledTargets: ['youtube', 'shorts'], savePostOptions: vi.fn(async () => true) });
    const current = { ...project(), filmVersion: { canPublish: true, currentRenders: [{ renderHistoryId: 'master', filename: 'master.mp4', timelineId: 'h', width: 1920, height: 1080 }, { renderHistoryId: 'portrait', filename: 'portrait.mp4', timelineId: 'v', width: 1080, height: 1920 }] }, id: 'mp-master', renderHistoryId: 'master',
      source: { timelineId: 'h', filename: 'master.mp4' },
      renderMedia: { width: 1920, height: 1080, durationSec: 100 },
      nativeRenders: [{ renderHistoryId: 'portrait', kind: 'native', source: { timelineId: 'v', filename: 'portrait.mp4' }, width: 1080, height: 1920, durationSec: 80 }] };
    const { unmount } = render(<PublishPostingPanel project={current} publishing={publishing} />);
    expandAll();
    const short = within(row('YouTube Shorts'));
    const youtube = within(row('YouTube'));
    fireEvent.change(short.getByLabelText('Video format and render'), { target: { value: 'portrait' } });
    expect(short.getByLabelText('Selected native video')).toHaveAttribute('src', '/data/videos/portrait.mp4');
    expect(youtube.getByLabelText('Video format and render')).toHaveValue('');
    fireEvent.change(youtube.getByLabelText('Video format and render'), { target: { value: 'master' } });
    expect(youtube.getByLabelText('Selected native video')).toHaveAttribute('src', '/data/videos/master.mp4');
    fireEvent.click(short.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('shorts', { releaseRenderId: 'portrait' });
    unmount();
    expect(publishing.savePostOptions).toHaveBeenCalledWith('mp-master', 'shorts', { releaseRenderId: 'portrait' });
  });

  it('requires a new-format receipt action and does not remove the old linkless mark', async () => {
    const master = { renderHistoryId: 'master', kind: 'master', source: { timelineId: 'h', filename: 'master.mp4' }, width: 1920, height: 1080, durationSec: 100 };
    const portrait = { renderHistoryId: 'portrait', kind: 'native', source: { timelineId: 'v', filename: 'portrait.mp4' }, width: 1080, height: 1920, durationSec: 100 };
    const publishing = hook({ enabledTargets: ['x'], recordPost: vi.fn(async () => ({ postedAt: '2026-02-01' })), removePost: vi.fn() });
    const current = { ...project({ posts: { x: { postedAt: '2026-01-01', preparedRender: master } } }), id: 'mp-master', renderHistoryId: 'master',
      source: master.source, renderMedia: master, nativeRenders: [portrait], filmVersion: { canPublish: true,
        currentRenders: [master, portrait].map(render => ({ ...render, filename: render.source.filename, timelineId: render.source.timelineId })) } };
    render(<PublishPostingPanel project={current} publishing={publishing} />);
    expandAll();
    const x = within(row('X thread'));
    fireEvent.change(x.getByLabelText('Video format and render'), { target: { value: 'portrait' } });
    expect(x.getByText(/receipt is for another render/)).toBeInTheDocument();
    expect(x.queryByRole('button', { name: 'Mark X thread done' })).toBeNull();
    fireEvent.click(x.getByRole('button', { name: 'Record new format…' }));
    await act(async () => fireEvent.click(x.getByRole('button', { name: 'Mark X thread done' })));
    expect(publishing.recordPost).toHaveBeenCalledWith('x', { posted: true, releaseRenderId: 'portrait' });
    expect(publishing.removePost).not.toHaveBeenCalled();
  });

  it('stays hidden until the publishing kit is built', () => {
    const { container } = render(<PublishPostingPanel project={{ id: 'mv-1', publishKit: {} }} publishing={hook()} />);
    expandAll();
    expect(container).toBeEmptyDOMElement();
  });

  it('lists every platform, full video first, with recorded posts linked', () => {
    render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://youtu.be/abc', postedAt: '2026-01-02T00:00:00.000Z' } } })} publishing={hook()} />);
    expandAll();
    expect(screen.getAllByRole('listitem')).toHaveLength(PUBLISH_TARGETS.length);
    expect(PUBLISH_TARGETS[0].target).toBe('youtube');
    expect(within(row('YouTube')).getByRole('link', { name: /Posted.*youtu.be/ })).toHaveAttribute('href', 'https://youtu.be/abc');
  });

  it('does not mark a rating-only record as posted, but preserves explicit mark-done and link receipts', () => {
    const publishing = hook({ enabledTargets: ['youtube', 'distrokid', 'reddit'] });
    render(<PublishPostingPanel project={project({ posts: {
      youtube: { reception: 'good' }, distrokid: { postedAt: '2026-01-01' }, reddit: { url: 'https://example.org/post' },
    } })} publishing={publishing} />);
    expandAll();
    expect(within(row('YouTube')).getByText('To do')).toBeVisible();
    expect(within(row('YouTube')).getByRole('button', { name: 'Fill draft' })).toBeVisible();
    expect(within(row('YouTube')).getByRole('button', { name: 'Mark YouTube done' })).toBeVisible();
    expect(within(row('DistroKid')).getByText('Done')).toBeVisible();
    expect(within(row('Reddit')).getByText('Done')).toBeVisible();
  });

  it.each([['YouTube', 'youtube'], ['YouTube Shorts', 'shorts']])('saves and fills an explicit disclosure only for %s', (label, target) => {
    const savePostOptions = vi.fn(async () => true);
    const publishing = hook({ savePostOptions });
    const { unmount } = render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const platform = within(row(label));
    const choice = platform.getByLabelText('AI disclosure');
    expect(choice).toHaveValue('studio');
    fireEvent.click(platform.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith(target, {});
    fireEvent.change(choice, { target: { value: 'yes' } });
    fireEvent.click(platform.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith(target, { youtubeAiDisclosure: 'yes' });
    unmount();
    expect(savePostOptions).toHaveBeenCalledWith('mv-1', target, { youtubeAiDisclosure: 'yes' });

    render(<PublishPostingPanel project={project({ postOptions: { [target]: { youtubeAiDisclosure: 'no' } } })} publishing={publishing} />);
    expandAll();
    const other = label === 'YouTube' ? 'YouTube Shorts' : 'YouTube';
    expect(within(row(label)).getByLabelText('AI disclosure')).toHaveValue('no');
    expect(within(row(other)).getByLabelText('AI disclosure')).toHaveValue('studio');
  });

  it('prefills both Suno forms from the linked audio and never saves the derived URL as an override', async () => {
    const songId = '0a1b2c3d-1111-4222-8333-444455556666';
    const songUrl = `https://suno.com/song/${songId}`;
    getTrack.mockResolvedValueOnce({ audioFilename: 'master.wav', renders: [{ source: 'suno', audioFilename: 'master.wav', sunoSongId: songId }] });
    const savePostOptions = vi.fn(async () => true);
    const publishing = hook({ savePostOptions });
    const current = { ...project(), trackId: 'suno-track' };
    const { rerender } = render(<PublishPostingPanel project={current} publishing={publishing} />);
    expandAll();
    const input = () => screen.getByLabelText('Song URL (the take to publish)');
    await waitFor(() => expect(input()).toHaveValue(songUrl));
    expect(screen.getByLabelText('Song URL (the take the Hook plays)')).toHaveValue(songUrl);
    expect(savePostOptions).not.toHaveBeenCalled();

    fireEvent.click(within(row('Suno')).getByLabelText('Pin to profile'));
    fireEvent.blur(input());
    await waitFor(() => expect(savePostOptions).toHaveBeenCalledWith(current.id, 'suno', { pin: false }));
    fireEvent.click(within(row('Suno')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('suno', { pin: false });

    getTrack.mockResolvedValueOnce({ audioFilename: 'local.wav', renders: [{ source: 'suno', audioFilename: 'master.wav', sunoSongId: songId }] });
    rerender(<PublishPostingPanel project={{ ...current, trackId: 'local-track' }} publishing={publishing} />);
    expect(input()).toHaveValue('');
    await waitFor(() => expect(getTrack).toHaveBeenCalledWith('local-track', { silent: true }));
    expect(screen.getByLabelText('Song URL (the take the Hook plays)')).toHaveValue('');
  });

  it('shows the Suno song page a pasted share link resolved to once the draft is filled', () => {
    const song = 'https://suno.com/song/0a1b2c3d-1111-4222-8333-444455556666';
    const { rerender } = render(<PublishPostingPanel project={project()} publishing={hook()} />);
    expandAll();
    const field = () => within(row('Suno')).getByLabelText('Song URL (the take to publish)');
    fireEvent.change(field(), { target: { value: 'https://suno.com/s/AbCdEf123' } });
    rerender(<PublishPostingPanel project={project()} publishing={hook({ drafts: { suno: { draftId: 'd1', summary: {}, songUrl: song } } })} />);
    expect(field()).toHaveValue(song);
  });

  it('shows the answers saved on a row after a reload, and saves each edit with the project', () => {
    vi.useFakeTimers();
    try {
      const savePostOptions = vi.fn(async () => true);
      const publishing = hook({ savePostOptions });
      const saved = project({ links: { song: 'https://suno.com/s/KitSong' }, thumbnails: ['t1.jpg', 't2.jpg'], postOptions: { suno: { songUrl: 'https://suno.com/s/AbCdEf123', pin: false }, x: { storyImage: 't2.jpg' } } });
      const { unmount } = render(<PublishPostingPanel project={saved} publishing={publishing} />);
      expandAll();
      const suno = row('Suno');
      expect(within(suno).getByLabelText('Song URL (the take to publish)')).toHaveValue('https://suno.com/s/AbCdEf123');
      expect(within(suno).getByLabelText('Pin to profile')).not.toBeChecked();
      expect(within(row('X thread')).getByRole('radio', { name: 'Video frame 2' })).toHaveAttribute('aria-checked', 'true');
      expect(savePostOptions).not.toHaveBeenCalled();

      fireEvent.click(within(row('X thread')).getByRole('radio', { name: 'Video frame 1' }));
      act(() => { vi.advanceTimersByTime(700); });
      expect(savePostOptions).toHaveBeenCalledWith('mv-1', 'x', { storyImage: 't1.jpg' });

      // A field typed just before the page goes away still saves.
      fireEvent.change(within(suno).getByLabelText('Song URL (the take to publish)'), { target: { value: 'https://suno.com/s/Other999' } });
      unmount();
      expect(savePostOptions).toHaveBeenLastCalledWith('mv-1', 'suno', { songUrl: 'https://suno.com/s/Other999', pin: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('folds a platform as soon as it is marked done, with a green Done label', () => {
    const { rerender } = render(<PublishPostingPanel project={project()} publishing={hook()} />);
    expandAll();
    expect(row('Reddit').querySelector('h4 button')).toHaveAttribute('aria-expanded', 'true');
    rerender(<PublishPostingPanel project={project({ posts: { reddit: { posted: true, postedAt: '2026-01-02T00:00:00.000Z' } } })} publishing={hook()} />);
    const toggle = row('Reddit').querySelector('h4 button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(toggle).getByText('Done')).toHaveClass('text-port-success');
  });

  it('saves the new DistroKid songwriter role, not the one it replaced', async () => {
    const savePostOptions = vi.fn(async () => true);
    render(<PublishPostingPanel project={project({ postOptions: { distrokid: { songwriterRole: 'music' } } })} publishing={hook({ savePostOptions, setPlatform: vi.fn(async () => null) })} />);
    expandAll();
    fireEvent.change(within(row('DistroKid')).getByLabelText('Songwriter wrote'), { target: { value: 'lyrics' } });
    await act(async () => {});
    expect(savePostOptions).toHaveBeenCalledTimes(1);
    expect(savePostOptions.mock.calls[0][2]).toMatchObject({ songwriterRole: 'lyrics' });
  });

  // Catches Fill draft preparing the browser draft from stale server copy while a copy save is in flight.
  it('holds Fill draft while the release copy is still saving', () => {
    const publishing = hook();
    const { rerender } = render(<PublishPostingPanel project={project()} publishing={publishing} copySaving />);
    expandAll();
    const fillButton = () => within(row('Reddit')).getByRole('button', { name: 'Fill draft' });
    expect(fillButton()).toBeDisabled();
    fireEvent.click(fillButton());
    expect(publishing.prepare).not.toHaveBeenCalled();
    rerender(<PublishPostingPanel project={project()} publishing={publishing} copySaving={false} />);
    fireEvent.click(fillButton());
    expect(publishing.prepare).toHaveBeenCalledTimes(1);
  });

  it('fills a Reddit draft with the subreddit and post type, dropping blanks', () => {
    const publishing = hook();
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const reddit = row('Reddit');
    fireEvent.change(within(reddit).getByLabelText('Subreddit'), { target: { value: 'SunoAI' } });
    fireEvent.change(within(reddit).getByLabelText('Post type'), { target: { value: 'link' } });
    fireEvent.click(within(reddit).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('reddit', { subreddit: 'SunoAI', kind: 'link' });
  });

  it('offers Substack Notes separately, with vertical or link-only handoff', () => {
    const publishing = hook({ enabledTargets: ['substackNotes'] });
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    const notes = row('Substack Notes');
    expect(within(notes).getByLabelText('Note format')).toHaveValue('video');
    fireEvent.change(within(notes).getByLabelText('Note format'), { target: { value: 'link' } });
    fireEvent.click(within(notes).getByRole('button', { name: 'Open Note composer' }));
    expect(publishing.prepare).toHaveBeenCalledWith('substackNotes', { substackNotesFormat: 'link' });
  });

  it('fills a Substack draft on the publication typed, else the one under Where you post', () => {
    const publishing = hook({ platforms: { substack: { enabled: true, account: 'example' } } });
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const substack = row('Substack');
    expect(within(substack).getByLabelText('Publication')).toHaveAttribute('placeholder', 'example');
    expect(within(substack).getByLabelText('Post format')).toHaveValue('video');
    fireEvent.click(within(substack).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('substack', {});
    fireEvent.change(within(substack).getByLabelText('Publication'), { target: { value: 'other' } });
    fireEvent.click(within(substack).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('substack', { publication: 'other' });
    fireEvent.change(within(substack).getByLabelText('Post format'), { target: { value: 'article' } });
    fireEvent.click(within(substack).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('substack', { publication: 'other', substackFormat: 'article' });
  });

  it.each([['LinkedIn', 'linkedin'], ['Facebook', 'facebook']])('fills a %s draft with the links comment on, unless the director turns it off', (label, target) => {
    const publishing = hook();
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const card = row(label);
    const format = within(card).getByLabelText('Post format');
    expect(format).toHaveValue('youtube');
    expect(within(card).queryByRole('checkbox', { name: /first comment/ })).toBeNull();
    fireEvent.change(format, { target: { value: 'native' } });
    const links = within(card).getByLabelText('Put the links (full video, song, other posts) in a first comment');
    expect(links).toBeChecked();
    fireEvent.click(within(card).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith(target, { socialFormat: 'native' });
    fireEvent.click(links);
    fireEvent.click(within(card).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith(target, { socialFormat: 'native', linksComment: false });
  });

  it('offers generated YouTube chapters as an opt-in for this release', () => {
    const publishing = hook();
    render(<PublishPostingPanel project={project({ chapters: [{ startSec: 0, label: 'Intro' }] })} publishing={publishing} />);
    expandAll();
    const card = within(row('YouTube'));
    const chapters = card.getByRole('checkbox', { name: 'Add chapters to the YouTube description' });
    expect(chapters).not.toBeChecked();
    fireEvent.click(chapters);
    fireEvent.click(card.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('youtube', { includeChapters: true });
  });

  it.each([['facebook', 'Facebook'], ['tiktok', 'TikTok'], ['instagram', 'Instagram Reels']])('applies %s AI labels only after opt-in, preserving intentional saved true', (target, name) => {
    const publishing = hook();
    const { rerender } = render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const card = row(name);
    if (target === 'facebook') fireEvent.change(within(card).getByLabelText('Post format'), { target: { value: 'native' } });
    const label = within(card).getByRole('checkbox', { name: 'Apply the creator AI label when filling' });
    expect(label).not.toBeChecked();
    expect(within(card).getByText(/realistic AI content/)).toBeInTheDocument();
    fireEvent.click(label);
    expect(label).toBeChecked();
    fireEvent.click(within(card).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith(target, expect.objectContaining({ aiLabel: true }));
    rerender(<PublishPostingPanel project={project({ postOptions: { [target]: { aiLabel: true, ...(target === 'facebook' && { socialFormat: 'native' }) } } })} publishing={publishing} />);
    expect(within(row(name)).getByRole('checkbox', { name: 'Apply the creator AI label when filling' })).toBeChecked();
  });

  it('fills a scheduled 9:16 follow-up after recording the original X post', () => {
    const publishing = hook({ enabledTargets: ['x'] });
    const p = { ...project({ posts: { x: { url: 'https://example.com/original' } } }),
      excerpts: [{ id: 'portrait', filename: 'portrait.mp4', aspect: '9:16', startSec: 0, endSec: 180, status: 'complete', dependencyState: { status: 'current' } }] };
    render(<PublishPostingPanel project={p} publishing={publishing} />);
    expandAll();
    fireEvent.change(screen.getByLabelText('X video format'), { target: { value: '9:16' } });
    fireEvent.change(screen.getByLabelText('Vertical cut to post'), { target: { value: 'portrait' } });
    fireEvent.click(screen.getByLabelText('Prepare a separate X follow-up'));
    expect(screen.getByText('Fill follow-up…')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Follow-up caption'), { target: { value: 'Another angle' } });
    fireEvent.change(screen.getByLabelText(/Schedule in X/), { target: { value: '2099-01-01T08:00' } });
    fireEvent.click(screen.getByText('Fill follow-up…'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm posting to X thread again' }));
    expect(publishing.prepare).toHaveBeenCalledWith('x', { again: true, singlePost: true, xFollowup: true, xFollowupText: 'Another angle',
      xAspect: '9:16', cutId: 'portrait', xScheduleAt: new Date(2099, 0, 1, 8).toISOString() });
    expect(publishing.recordPost).not.toHaveBeenCalled();
  });

  it('switches to a single schedulable X video and keeps thread options for later', () => {
    const publishing = hook({ enabledTargets: ['x'] });
    render(<PublishPostingPanel project={project({ postOptions: { x: { prompt: 'A reply' } } })} publishing={publishing} />);
    const single = screen.getByLabelText('Single video post (no replies)');
    fireEvent.click(single);
    expect(screen.queryByDisplayValue('A reply')).toBeNull();
    const when = screen.getByLabelText(/Schedule in X/);
    fireEvent.change(when, { target: { value: '2000-01-01T09:30' } });
    expect(screen.getByRole('button', { name: 'Fill draft' })).toBeDisabled();
    fireEvent.change(when, { target: { value: '2099-01-01T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('x', { singlePost: true, prompt: 'A reply', xScheduleAt: new Date(2099, 0, 1, 9, 30).toISOString() });
    fireEvent.click(single);
    expect(screen.getByDisplayValue('A reply')).toBeVisible();
  });

  it('allows a long single post manually and requires explicitly clearing an unsupported schedule', () => {
    const publishing = hook({ enabledTargets: ['x'] });
    const longHook = 'Long main post. '.repeat(50).trim();
    render(<PublishPostingPanel project={project({ copy: { x: { hook: longHook, story: 'Keep this reply' } },
      postOptions: { x: { singlePost: true, xScheduleAt: '2099-01-01T09:30:00Z' } } })} publishing={publishing} />);
    const fill = screen.getByRole('button', { name: 'Fill draft' });
    expect(fill).toBeDisabled();
    expect(screen.getByText(/X does not currently schedule longer posts/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Clear schedule for manual posting' }));
    expect(fill).toBeEnabled();
    fireEvent.click(fill);
    expect(publishing.prepare).toHaveBeenCalledWith('x', { singlePost: true });
    expect(publishing.recordPost).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Single video post (no replies)'));
    fireEvent.click(screen.getByLabelText('Prepare a separate X follow-up'));
    const followup = 'An independent long follow-up. '.repeat(30).trim();
    fireEvent.change(screen.getByLabelText('Follow-up caption'), { target: { value: followup } });
    expect(screen.getByLabelText('Follow-up caption')).toHaveValue(followup);
    expect(screen.getByText(/Longer-post support may be required/)).toBeVisible();
    fireEvent.click(fill);
    expect(publishing.prepare).toHaveBeenLastCalledWith('x', { singlePost: true, xFollowup: true, xFollowupText: followup });
  });

  it('picks the X story image from thumbnails, with No image as the default', () => {
    const publishing = hook();
    render(<PublishPostingPanel project={project({ thumbnails: ['t1.jpg', 't2.jpg'] })} publishing={publishing} />);
    expandAll();
    const picker = within(row('X thread')).getByRole('radiogroup', { name: 'Image on the story reply (optional)' });
    expect(within(picker).getByRole('radio', { name: 'No image' })).toBeChecked();
    expect(within(picker).getByRole('radio', { name: 'Video frame 2' }).querySelector('img')).toHaveAttribute('src', '/data/video-poster-thumbnails/t2.webp');
    fireEvent.click(within(picker).getByRole('radio', { name: 'Video frame 2' }));
    expect(within(picker).getByRole('radio', { name: 'Video frame 2' })).toBeChecked();
    fireEvent.click(within(row('X thread')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('x', { storyImage: 't2.jpg' });
    fireEvent.click(within(picker).getByRole('radio', { name: 'No image' }));
    fireEvent.click(within(row('X thread')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('x', {});
    // Any gallery image (or an upload) instead of a frame; picking a frame again clears it.
    fireEvent.click(within(row('X thread')).getByRole('button', { name: 'Gallery image…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick artwork.png' }));
    expect(within(picker).getByRole('radio', { name: 'Gallery image' }).querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/artwork.webp');
    fireEvent.click(within(row('X thread')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('x', { storyImageFile: 'artwork.png' });
    fireEvent.click(within(picker).getByRole('radio', { name: 'Video frame 1' }));
    expect(within(picker).queryByRole('radio', { name: 'Gallery image' })).toBeNull();
    fireEvent.click(within(row('X thread')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('x', { storyImage: 't1.jpg' });
  });

  it('imports and pins one full edit for the three video destinations while preserving disclosure and the Suno Hook', async () => {
    const saveDestinations = vi.fn(async () => true);
    const uploadVertical = vi.fn(async () => 'full');
    const publishing = hook({ enabledTargets: ['shorts', 'tiktok', 'instagram', 'sunoHook'], saveDestinations, uploadVertical });
    const clip = { status: 'complete', aspect: '9:16', filename: 'hook.mp4', id: 'hook', startSec: 30, endSec: 60, dependencyState: { status: 'current' } };
    const p = { ...project({ postOptions: { shorts: { youtubeAiDisclosure: 'yes' }, sunoHook: { cutId: 'hook' } } }),
      audioAnalysis: { durationSec: 180 }, excerpts: [clip] };
    const view = render(<PublishPostingPanel project={p} publishing={publishing} />);
    expandAll();
    const file = new File(['sample'], 'vertical.mp4', { type: 'video/mp4' });
    await act(async () => fireEvent.change(screen.getByLabelText(/Import full edit/), { target: { files: [file] } }));
    expect(uploadVertical).toHaveBeenCalledWith(file);
    const full = { ...clip, id: 'full', startSec: 0, endSec: 180, filename: 'portrait.mp4' };
    view.rerender(<PublishPostingPanel project={{ ...p, excerpts: [clip, full] }} publishing={publishing} />);
    expect(screen.getByLabelText('Shared vertical cut')).toHaveValue('full');
    expect(screen.getByText('Preview cut')).toHaveAttribute('href', '/data/videos/portrait.mp4');
    await act(async () => fireEvent.click(screen.getByText('Apply to destinations')));
    expect(saveDestinations).toHaveBeenCalledWith('mv-1', { shorts: { cutId: 'full', youtubeAiDisclosure: 'yes' }, tiktok: { cutId: 'full' }, instagram: { cutId: 'full' } });
    expect(publishing.prepare).not.toHaveBeenCalled();
    for (const label of ['YouTube Shorts', 'TikTok', 'Instagram Reels']) {
      expect(within(row(label)).getByLabelText('Vertical cut to post')).toHaveValue('full');
    }
    expect(within(row('Suno Hook')).getByLabelText('Vertical cut to post')).toHaveValue('hook');
    fireEvent.click(within(row('TikTok')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('tiktok', { cutId: 'full' });
  });

  it('asks for either length when the final differs from the song, and names each cut by what it covers', () => {
    const publishing = hook({ enabledTargets: ['shorts'], saveDestinations: vi.fn(), uploadVertical: vi.fn() });
    const cut = { status: 'complete', aspect: '9:16', startSec: 0, dependencyState: { status: 'current' } };
    const p = { ...project(), renderHistoryId: 'final', audioAnalysis: { durationSec: 180 },
      excerpts: [{ ...cut, id: 'whole', filename: 'whole.mp4', endSec: 222, leadSec: 12 }, { ...cut, id: 'song', filename: 'song.mp4', endSec: 180 }] };
    p.publishKit.master = { renderHistoryId: 'final', durationSec: 222 };
    render(<PublishPostingPanel project={p} publishing={publishing} />);
    expandAll();
    expect(screen.getByLabelText(/Import full edit/).closest('label')).toHaveTextContent('the whole video 3:42, or the song alone 3:00');
    const options = within(screen.getByLabelText('Shared vertical cut')).getAllByRole('option').map(o => o.textContent);
    expect(options).toEqual(expect.arrayContaining([expect.stringMatching(/^Full video · Social cut 0:00-3:42/), expect.stringMatching(/^Song only · Social cut 0:00-3:00/)]));
  });

  it('defaults Shorts to the eligible original master and allows an explicit vertical cut', () => {
    const publishing = hook({ enabledTargets: ['shorts', 'tiktok'] });
    const p = { ...project({ master: { filename: 'main.mp4', renderHistoryId: 'r1' }, exports: [{ kind: 'vertical-9x16', filename: 'v.mp4', layout: 'crop', startSec: 0, endSec: 30 }] }),
      source: { timelineId: 't1', filename: 'main.mp4' }, renderHistoryId: 'r1', renderMedia: { width: 1080, height: 1080, durationSec: 112 } };
    render(<PublishPostingPanel project={p} publishing={publishing} />);
    expandAll();
    const shorts = within(row('YouTube Shorts'));
    const select = shorts.getByLabelText('Video to post');
    expect(within(select).getByRole('option', { name: 'Original master · 1080 × 1080 · no crop (default)' }).selected).toBe(true);
    expect(select).toHaveValue('');
    fireEvent.click(shorts.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('shorts', {});
    fireEvent.change(select, { target: { value: 'kit-vertical' } });
    fireEvent.click(shorts.getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('shorts', { cutId: 'kit-vertical' });
    expect(within(row('TikTok')).queryByLabelText('Video to post')).toBeNull();
  });

  it.each([[undefined, 'fit'], ['crop', 'custom crop']])('lets the director pick the %s 9:16 kit cut for Shorts', (layout, label) => {
    const publishing = hook();
    const p = { ...project({ master: { renderHistoryId: 'r1' }, exports: [{ kind: 'vertical-9x16', filename: 'v.mp4', startSec: 10, endSec: 40, layout }] }),
      renderHistoryId: 'r1', excerpts: [{ id: 'ex-1', status: 'complete', aspect: '9:16', filename: 'e.mp4', startSec: 60, endSec: 90 }, { id: 'ex-2', status: 'complete', aspect: '16:9', filename: 'w.mp4' }] };
    render(<PublishPostingPanel project={p} publishing={publishing} />);
    expandAll();
    const shorts = row('YouTube Shorts');
    const select = within(shorts).getByLabelText('Vertical cut to post');
    expect(within(select).getAllByRole('option').map((o) => o.value)).toEqual(['', 'ex-1', 'kit-vertical']);
    expect(within(select).getByRole('option', { name: `Kit vertical (${label}) 0:10-0:40` })).toHaveValue('kit-vertical');
    fireEvent.change(select, { target: { value: 'kit-vertical' } });
    fireEvent.click(within(shorts).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('shorts', { cutId: 'kit-vertical' });
  });

  // A settings store like the server's: setPlatform merges a platform's change, as PUT /publish/platforms does.
  const settingsStore = (platforms) => {
    const store = { platforms };
    store.setPlatform = vi.fn(async (target, change) => {
      const current = store.platforms[target] || {};
      store.platforms = { ...store.platforms, [target]: { ...current, ...change, ...(change.defaults ? { defaults: { ...current.defaults, ...change.defaults } } : {}) } };
      return store.platforms;
    });
    return store;
  };

  it('fills a DistroKid release with the songwriter and AI parts, and keeps the songwriter in settings for every device', () => {
    const store = settingsStore({ distrokid: { enabled: true, account: 'Example Artist', defaults: {} } });
    const p = { ...project(), autonomousRun: { output: { lyrics: 'la la' } } };
    const { unmount } = render(<PublishPostingPanel project={p} publishing={hook({ platforms: store.platforms, setPlatform: store.setPlatform })} />);
    expandAll();
    const dk = row('DistroKid');
    expect(within(dk).getByLabelText('Artist name')).toHaveAttribute('placeholder', 'Example Artist');
    expect(dk).toHaveTextContent('as Example Artist');
    expect(dk).not.toHaveTextContent('@Example Artist');
    expect(within(dk).getByLabelText('Instrumental')).toBeChecked(); // no lyric cues
    const first = within(dk).getByLabelText('Songwriter legal first name');
    fireEvent.change(first, { target: { value: 'Alice' } });
    fireEvent.blur(first);
    expect(store.setPlatform).toHaveBeenLastCalledWith('distrokid', { defaults: { songwriterFirst: 'Alice' } });
    const last = within(dk).getByLabelText('Songwriter legal last name');
    fireEvent.change(last, { target: { value: 'Example' } });
    fireEvent.blur(last);
    fireEvent.click(within(dk).getByLabelText('Explicit lyrics'));
    const publishing = hook({ platforms: store.platforms });
    fireEvent.click(within(dk).getByRole('button', { name: 'Fill draft' }));
    unmount();
    // Another project (or device) reads the same settings and starts filled in.
    render(<PublishPostingPanel project={project()} publishing={hook({ platforms: store.platforms, setPlatform: store.setPlatform })} />);
    expandAll();
    expect(within(row('DistroKid')).getByLabelText('Songwriter legal first name')).toHaveValue('Alice');
    expect(within(row('DistroKid')).getByLabelText('Songwriter legal last name')).toHaveValue('Example');
    expect(publishing.prepare).not.toHaveBeenCalled();
  });

  it('stores the mandatory checkboxes preference on DistroKid across releases', async () => {
    const store = settingsStore({ distrokid: { enabled: true, account: 'Example Artist', defaults: {} } });
    const panel = () => render(<PublishPostingPanel project={project()} publishing={hook({ platforms: store.platforms, setPlatform: store.setPlatform })} />);
    const first = panel();
    expandAll();
    const checks = () => within(row('DistroKid')).getByLabelText('Fill the five mandatory DistroKid checkboxes');
    expect(checks()).not.toBeChecked();
    expect(within(row('DistroKid')).getByLabelText('Performer role')).toHaveAttribute('placeholder', 'Other instrument');
    await act(async () => { fireEvent.click(checks()); });
    expect(store.setPlatform).toHaveBeenCalledWith('distrokid', { fillMandatoryChecks: true });
    first.unmount();
    panel();
    expandAll();
    expect(checks()).toBeChecked();
    await act(async () => { fireEvent.click(checks()); });
    expect(store.setPlatform).toHaveBeenLastCalledWith('distrokid', { fillMandatoryChecks: false });
  });

  it('sends the typed songwriter with the AI parts, and editing the artist name renames the DistroKid account', () => {
    const store = settingsStore({ distrokid: { enabled: true, account: 'Example Artist', defaults: { songwriterFirst: 'Alice', songwriterLast: 'Example' } } });
    const publishing = hook({ platforms: store.platforms, setPlatform: store.setPlatform });
    render(<PublishPostingPanel project={{ ...project(), autonomousRun: { output: { lyrics: 'la la' } } }} publishing={publishing} />);
    expandAll();
    const dk = row('DistroKid');
    fireEvent.click(within(dk).getByLabelText('Explicit lyrics'));
    fireEvent.click(within(dk).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenCalledWith('distrokid', { songwriterFirst: 'Alice', songwriterLast: 'Example', aiLyrics: true, explicit: true });
    const artist = within(dk).getByLabelText('Artist name');
    fireEvent.change(artist, { target: { value: 'New Name' } });
    fireEvent.blur(artist);
    expect(store.setPlatform).toHaveBeenLastCalledWith('distrokid', { account: 'New Name' });
  });

  it('hands songwriter answers this device remembered before settings kept them over once', async () => {
    localStorage.setItem('portos.musicVideo.distrokidSongwriter', JSON.stringify({ first: 'Alice', last: 'Example', language: 'Spanish' }));
    const store = settingsStore({ distrokid: { enabled: true, account: null, defaults: {} } });
    render(<PublishPostingPanel project={project()} publishing={hook({ platforms: store.platforms, setPlatform: store.setPlatform })} />);
    expandAll();
    expect(within(row('DistroKid')).getByLabelText('Songwriter legal first name')).toHaveValue('Alice');
    expect(store.setPlatform).toHaveBeenCalledWith('distrokid', { defaults: { songwriterFirst: 'Alice', songwriterLast: 'Example', language: 'Spanish' } });
    await act(async () => {});
    expect(localStorage.getItem('portos.musicVideo.distrokidSongwriter')).toBeNull();
  });

  it('suggests a genre from the song and keeps only the answers that repeat across releases', () => {
    const store = settingsStore({ distrokid: { enabled: true, account: 'Example Artist', defaults: {} } });
    const p = { ...project(), autonomousRun: { output: { sunoStyle: 'dark synthwave, pop hooks' } } };
    const { unmount } = render(<PublishPostingPanel project={p} publishing={hook({ platforms: store.platforms, setPlatform: store.setPlatform })} />);
    expandAll();
    const dk = row('DistroKid');
    expect(within(dk).getByLabelText('Genre')).toHaveDisplayValue('Electronic (from the song\'s style)');
    expect(within(dk).getByLabelText('Secondary genre (optional)')).toHaveDisplayValue('Pop (from the song\'s style)');
    fireEvent.change(within(dk).getByLabelText('Genre'), { target: { value: 'Rock' } });
    const language = within(dk).getByLabelText('Language');
    fireEvent.change(language, { target: { value: 'Spanish' } });
    fireEvent.blur(language);
    fireEvent.click(within(dk).getByLabelText('First release as this artist (new store profiles)'));
    unmount();
    const later = hook({ platforms: store.platforms, setPlatform: store.setPlatform });
    render(<PublishPostingPanel project={project()} publishing={later} />);
    expandAll();
    const again = row('DistroKid');
    expect(within(again).getByLabelText('Language')).toHaveValue('Spanish');
    // New store profiles and the genre are asked per release, never carried to the next one.
    expect(within(again).getByLabelText('First release as this artist (new store profiles)')).not.toBeChecked();
    expect(within(again).getByLabelText('Genre')).toHaveValue('');
    fireEvent.click(within(again).getByRole('button', { name: 'Fill draft' }));
    expect(later.prepare.mock.calls[0][1]).not.toHaveProperty('newArtistProfile');
  });

  it('shows what each platform will post, or what is missing, before Fill draft', async () => {
    vi.useFakeTimers();
    const preview = vi.fn(async (target) => (target === 'x'
      ? { ready: true, parts: [{ label: 'Post · with the 1080p video', text: 'The hook' }, { label: 'Reply 1', text: 'My story, with https://youtu.be/example' }] }
      : { ready: false, problem: 'Write the TikTok caption first' }));
    render(<PublishPostingPanel project={project()} publishing={hook({ enabledTargets: ['x', 'tiktok'], preview })} />);
    expandAll();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    vi.useRealTimers();
    expect(preview).toHaveBeenCalledWith('x', {});
    expect(within(row('X thread')).getByText('What gets posted to X thread')).toBeInTheDocument();
    expect(within(row('X thread')).getByText('My story, with https://youtu.be/example')).toBeInTheDocument();
    expect(within(row('X thread')).getByText(/No links or extra replies are added/)).toBeInTheDocument();
    expect(within(row('TikTok')).getByRole('status')).toHaveTextContent('Not ready to fill: Write the TikTok caption first');
  });


  it('offers optional editorial checks and actual recorded notes without gating draft fill', async () => {
    vi.useFakeTimers();
    try {
      const preview = vi.fn(async () => ({ ready: true, parts: [{ label: 'Post', text: 'The opening line' }] }));
      const publishing = hook({ enabledTargets: ['x'], preview });
      const current = { ...project({ notes: 'Author source note' }), makingOfStory: { items: [{ id: 'note-1', label: 'Test process', note: 'Recorded development detail' }] } };
      render(<PublishPostingPanel project={current} publishing={publishing} />);
      expandAll();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const platform = within(row('X thread'));
      const details = platform.getByText('Editorial preflight (optional)').closest('details');
      expect(details.open).toBe(false);
      fireEvent.click(platform.getByRole('button', { name: 'Fill draft' }));
      expect(publishing.prepare).toHaveBeenCalledWith('x', {});
      fireEvent.click(platform.getByText('Editorial preflight (optional)'));
      expect(platform.getByLabelText(/Opening visual/)).not.toBeChecked();
      expect(platform.getByLabelText(/Specificity/)).not.toBeChecked();
      fireEvent.click(platform.getByLabelText(/Evidence/));
      expect(platform.getByLabelText(/Evidence/)).toBeChecked();
      expect(platform.getByText('Author source note')).toBeInTheDocument();
      expect(platform.getByText('Recorded development detail')).toBeInTheDocument();
      expect(publishing.prepare).toHaveBeenCalledTimes(1);
      expect(preview).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the preview when an unset Substack or DistroKid account fallback changes', async () => {
    vi.useFakeTimers();
    try {
      const preview = vi.fn(async () => ({ ready: true, parts: [] }));
      const platforms = { substack: { account: 'first-publication' }, distrokid: { account: 'First Artist' } };
      const publishing = hook({ enabledTargets: ['substack', 'distrokid'], platforms, preview });
      const { rerender } = render(<PublishPostingPanel project={project()} publishing={publishing} />);
      expandAll();
      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
      await settle();
      expect(preview).toHaveBeenCalledTimes(2);

      const updated = { substack: { account: 'second-publication' }, distrokid: { account: 'Second Artist' } };
      rerender(<PublishPostingPanel project={project()} publishing={hook({ enabledTargets: ['substack', 'distrokid'], platforms: updated, preview })} />);
      await settle();
      expect(preview).toHaveBeenCalledTimes(4);
      expect(preview.mock.calls.slice(2).map(([target]) => target).sort()).toEqual(['distrokid', 'substack']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not refresh the preview for account changes masked by row options or without an account option', async () => {
    vi.useFakeTimers();
    try {
      const preview = vi.fn(async () => ({ ready: true, parts: [] }));
      const enabledTargets = ['substack', 'distrokid', 'x'];
      const platforms = { substack: { account: 'first-publication' }, distrokid: { account: 'First Artist' }, x: { account: '@first' } };
      const publishing = hook({ enabledTargets, platforms, preview });
      const p = project({ postOptions: { substack: { publication: 'custom-publication' }, distrokid: { artistName: 'Custom Artist' } } });
      const { rerender } = render(<PublishPostingPanel project={p} publishing={publishing} />);
      expandAll();
      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
      await settle();
      expect(preview).toHaveBeenCalledTimes(3);

      const updated = { substack: { account: 'second-publication' }, distrokid: { account: 'Second Artist' }, x: { account: '@second' } };
      rerender(<PublishPostingPanel project={p} publishing={hook({ enabledTargets, platforms: updated, preview })} />);
      await settle();
      expect(preview).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks before filling a second draft for a platform already posted to', () => {
    const publishing = hook();
    render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://www.youtube.com/watch?v=example' } } })} publishing={publishing} />);
    expandAll();
    const yt = row('YouTube');
    expect(within(yt).queryByRole('button', { name: 'Fill draft' })).toBeNull();
    fireEvent.click(within(yt).getByRole('button', { name: 'Post again…' }));
    expect(publishing.prepare).not.toHaveBeenCalled();
    fireEvent.click(within(yt).getByRole('button', { name: 'Confirm posting to YouTube again' }));
    expect(publishing.prepare).toHaveBeenCalledWith('youtube', { again: true });
    // A platform not yet posted fills straight away, on its own.
    fireEvent.click(within(row('TikTok')).getByRole('button', { name: 'Fill draft' }));
    expect(publishing.prepare).toHaveBeenLastCalledWith('tiktok', {});
  });

  it('shows no cut picker when there is only one 9:16 cut', () => {
    render(<PublishPostingPanel project={project()} publishing={hook()} />);
    expandAll();
    expect(within(row('TikTok')).queryByLabelText('Vertical cut to post')).toBeNull();
  });

  it('shows the filled draft and requires manual platform publication', () => {
    const publishing = hook({ drafts: { stackerNews: { draftId: 'd1', summary: { title: 'Song', territory: 'art' }, screenshot: 'data:image/jpeg;base64,AA' } } });
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const sn = row('Stacker News');
    expect(within(sn).getByAltText('Stacker News draft as filled')).toBeInTheDocument();
    expect(within(sn).getByText('Song')).toBeInTheDocument();
    expect(publishing.submit).not.toHaveBeenCalled();
    expect(within(sn).queryByRole('button', { name: /Post to Stacker News/ })).toBeNull();
    expect(within(sn).getByRole('button', { name: /Discard/ })).toBeInTheDocument();
    fireEvent.click(within(sn).getByRole('button', { name: /Discard/ }));
    expect(publishing.discard).not.toHaveBeenCalled();
    fireEvent.click(within(sn).getByRole('button', { name: /Confirm discard Stacker News draft/ }));
    expect(publishing.discard).toHaveBeenCalledWith('stackerNews');
  });

  it('keeps a sign-in refusal beside its platform', () => {
    const publishing = hook({ errors: { tiktok: { message: 'Sign in to TikTok in the PortOS Browser', code: 'PUBLISH_LOGIN_REQUIRED', url: 'https://www.tiktok.com/login', livePath: '/browser/live/TAB1' } } });
    render(<MemoryRouter><PublishPostingPanel project={project()} publishing={publishing} /></MemoryRouter>);
    expandAll();
    const alert = within(row('TikTok')).getByRole('alert');
    expect(alert).toHaveTextContent('Sign in to TikTok');
    expect(alert).toHaveTextContent('https://www.tiktok.com/login');
    expect(within(alert).getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
  });

  it('offers Upload again anyway beside a partial-fill refusal, and sends uploadAgain', () => {
    const publishing = hook({ errors: { youtube: { message: 'The video was uploaded to YouTube as a Private draft. Finish it in the open tab, or delete it in Studio before filling again.', code: 'PUBLISH_PARTIAL_FILL' } } });
    render(<PublishPostingPanel project={project()} publishing={publishing} />);
    expandAll();
    const yt = row('YouTube');
    expect(within(yt).getByRole('alert')).toHaveTextContent('uploaded to YouTube as a Private draft');
    expect(publishing.prepare).not.toHaveBeenCalled();
    fireEvent.click(within(yt).getByRole('button', { name: 'Upload again anyway' }));
    expect(publishing.prepare).toHaveBeenCalledWith('youtube', { uploadAgain: true });
    expect(within(row('TikTok')).queryByRole('button', { name: 'Upload again anyway' })).toBeNull();
  });

  it('offers only the platforms turned on, with the account posted as', () => {
    render(<PublishPostingPanel project={project()} publishing={hook({ enabledTargets: ['x', 'youtube'], platforms: { x: { enabled: true, account: 'antic' } } })} />);
    expandAll();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByText('Reddit', { selector: 'div' })).toBeNull();
    expect(screen.getByText('as @antic')).toBeInTheDocument();
  });

  it('asks for platforms when none are on', () => {
    render(<PublishPostingPanel project={project()} publishing={hook({ enabledTargets: [] })} />);
    expandAll();
    expect(screen.getByText(/Turn on the platforms you use/)).toBeInTheDocument();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('corrects a saved YouTube link without removing the post or submitting a draft', async () => {
    const publishing = hook({ enabledTargets: ['youtube'] });
    const url = 'https://suno.com/s/example';
    render(<PublishPostingPanel project={project({ posts: { youtube: { url } } })} publishing={publishing} />);
    expandAll();
    const input = screen.getByLabelText('Link to the YouTube post');
    const update = screen.getByRole('button', { name: 'Update link' });
    expect(input).toHaveValue(url);
    fireEvent.change(input, { target: { value: 'https://suno.com/s/another' } });
    expect(update).toBeDisabled();
    expect(screen.getByText(/Paste a YouTube video link/)).toBeVisible();
    fireEvent.change(input, { target: { value: ' https://youtu.be/AbCdEf12345 ' } });
    await act(async () => { fireEvent.click(update); });
    expect(publishing.recordPost).toHaveBeenCalledWith('youtube', { url: 'https://youtu.be/AbCdEf12345' });
    expect(publishing.submit).not.toHaveBeenCalled();
    expect(input).toHaveValue(' https://youtu.be/AbCdEf12345 ');
  });

  it('rates a posted post and records a post made by hand', async () => {
    const publishing = hook({ enabledTargets: ['youtube', 'x'], recordPost: vi.fn(async () => ({ url: 'saved' })) });
    render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://youtu.be/abc', reception: 'good' } } })} publishing={publishing} />);
    expandAll();
    const yt = row('YouTube');
    expect(within(yt).getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(yt).getByRole('button', { name: 'Poor' }));
    expect(publishing.recordPost).toHaveBeenCalledWith('youtube', { reception: 'poor' });
    const notes = within(yt).getByLabelText('Notes on the YouTube post');
    fireEvent.change(notes, { target: { value: 'slow start' } });
    fireEvent.blur(notes);
    expect(publishing.recordPost).toHaveBeenCalledWith('youtube', { notes: 'slow start' });

    const x = row('X thread');
    const record = within(x).getByRole('button', { name: /Record/ });
    expect(record).toBeDisabled();
    fireEvent.change(within(x).getByLabelText('Link to the X thread post'), { target: { value: 'https://x.com/antic/status/1' } });
    await act(async () => { fireEvent.click(record); });
    expect(publishing.recordPost).toHaveBeenCalledWith('x', { url: 'https://x.com/antic/status/1' });
    expect(within(x).getByLabelText('Link to the X thread post')).toHaveValue('');
  });

  it('renders an expanded posted destination without duplicate React keys', () => {
    const duplicateKeyError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://youtu.be/abc' } } })} publishing={hook({ enabledTargets: ['youtube'] })} />);
      expandAll();
      expect(within(row('YouTube')).getByLabelText('Link to the YouTube post')).toHaveValue('https://youtu.be/abc');
      expect(duplicateKeyError.mock.calls.flat().join(' ')).not.toContain('Encountered two children with the same key');
    } finally {
      duplicateKeyError.mockRestore();
    }
  });

  it('folds a done platform with its status, marks one done without a link, and undoes a mark', async () => {
    localStorage.clear();
    const publishing = hook({ enabledTargets: ['youtube', 'distrokid'], recordPost: vi.fn(async () => ({ postedAt: '2026-01-03T00:00:00.000Z' })), removePost: vi.fn(async () => true) });
    const { unmount } = render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://youtu.be/abc', postedAt: '2026-01-02T00:00:00.000Z' } } })} publishing={publishing} />);
    expect(screen.getByText('1 of 2 done')).toBeInTheDocument();
    const yt = row('YouTube');
    expect(within(yt).getByRole('button', { name: /YouTube.*Done/ })).toHaveAttribute('aria-expanded', 'false');
    expect(within(yt).queryByRole('button', { name: 'Post again…' })).not.toBeInTheDocument();
    expect(within(yt).getByRole('link')).toHaveAttribute('href', 'https://youtu.be/abc');
    const dk = row('DistroKid');
    expect(within(dk).getByRole('button', { name: /DistroKid.*To do/ })).toHaveAttribute('aria-expanded', 'true');
    await act(async () => { fireEvent.click(within(dk).getByRole('button', { name: 'Mark DistroKid done' })); });
    expect(publishing.recordPost).toHaveBeenCalledWith('distrokid', { posted: true });
    unmount();

    render(<PublishPostingPanel project={project({ posts: { distrokid: { postedAt: '2026-01-03T00:00:00.000Z' } } })} publishing={publishing} />);
    const done = row('DistroKid');
    expect(within(done).getByText(/Marked done/)).toBeInTheDocument();
    fireEvent.click(within(done).getByRole('button', { name: /DistroKid.*Done/ }));
    // a link can still be added later, and the mark undone behind a confirm
    expect(within(done).getByLabelText('Link to the DistroKid post')).toBeInTheDocument();
    expect(within(done).queryByRole('button', { name: 'Mark DistroKid done' })).not.toBeInTheDocument();
    fireEvent.click(within(done).getByRole('button', { name: 'Not done…' }));
    fireEvent.click(within(done).getByRole('button', { name: 'Confirm marking DistroKid not done' }));
    expect(publishing.removePost).toHaveBeenCalledWith('distrokid');
  });

  it('keeps a platform row reachable by its anchor while the card and row are folded', () => {
    localStorage.setItem('portos.musicVideo.publishCards', JSON.stringify({ 'mv-1': { posting: false } }));
    render(<PublishPostingPanel project={project({ posts: { youtube: { url: 'https://youtu.be/abc' } } })} publishing={hook({ enabledTargets: ['youtube', 'distrokid'] })} />);
    expect(screen.getByRole('button', { name: /Publish manually/ })).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('mv-post-distrokid')).not.toBeNull();
    expect(document.getElementById('mv-post-youtube')).not.toBeNull();
    localStorage.clear();
  });

  it('flags a fitted Hook cut and renders a native 9:16 one of the same window (#10860)', () => {
    const fittedKit = { master: { renderHistoryId: null }, exports: [{ kind: 'vertical-9x16', filename: 'v.mp4', startSec: 20, endSec: 50, layout: 'fit', fitReason: 'changed' }] };
    const excerpts = { startExcerpt: vi.fn(), occupied: false, rendering: false, progress: 0 };
    const p = { ...project(fittedKit), composition: { mode: 'document' } };
    const { unmount } = render(<PublishPostingPanel project={p} publishing={hook({ enabledTargets: ['sunoHook'] })} excerpts={excerpts} />);
    expandAll();
    const card = row('Suno Hook');
    expect(within(card).getByRole('status')).toHaveTextContent(/fitted.*reads as a square.*composition changed after the final render/);
    fireEvent.click(within(card).getByRole('button', { name: 'Render a native 9:16 cut of 0:20-0:50' }));
    expect(excerpts.startExcerpt).toHaveBeenCalledWith(20, 50, { aspect: '9:16', fade: true });
    unmount();

    // Once a native cut exists it is the default pick, and the warning goes.
    const native = { ...p, excerpts: [{ id: 'e1', status: 'complete', aspect: '9:16', filename: 'n.mp4', startSec: 20, endSec: 50, dependencyState: { status: 'current' } }] };
    render(<PublishPostingPanel project={native} publishing={hook({ enabledTargets: ['sunoHook'] })} excerpts={excerpts} />);
    expandAll();
    expect(within(row('Suno Hook')).queryByRole('status')).not.toBeInTheDocument();
  });

  it('skips a native cut the server would refuse (made before a change, or of unknown inputs) when picking the default', () => {
    const fittedKit = { master: { renderHistoryId: null }, exports: [{ kind: 'vertical-9x16', filename: 'v.mp4', startSec: 20, endSec: 50, layout: 'fit' }] };
    for (const status of ['stale', 'unknown']) {
      const p = { ...project(fittedKit), excerpts: [{ id: 'e1', status: 'complete', aspect: '9:16', filename: 'n.mp4', startSec: 20, endSec: 50, dependencyState: { status } }] };
      const { unmount } = render(<PublishPostingPanel project={p} publishing={hook({ enabledTargets: ['sunoHook'] })} />);
      expandAll();
      expect(within(row('Suno Hook')).getByRole('status')).toHaveTextContent(/fitted/);
      unmount();
    }
  });

  it('skips a platform for this release and lets the director undo it', () => {
    localStorage.clear();
    const setTargetSkipped = vi.fn(async () => true);
    render(
      <PublishPostingPanel
        project={project({ skippedTargets: ['linkedin'] })}
        publishing={hook({ enabledTargets: ['x'], skippedTargets: ['linkedin'], setTargetSkipped })}
      />
    );
    expandAll();
    fireEvent.click(screen.getByRole('button', { name: 'Skip for this release' }));
    expect(setTargetSkipped).toHaveBeenCalledWith('x', true);
    expect(screen.getByText(/Skipped for this release:/)).toHaveTextContent(/LinkedIn/);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(setTargetSkipped).toHaveBeenCalledWith('linkedin', false);
  });

  it('asks for a new preview when a cross-link, the thumbnail, the soundtrack or a finished cut changes', async () => {
    vi.useFakeTimers();
    const preview = vi.fn(async () => ({ ready: true, parts: [] }));
    const publishing = hook({ enabledTargets: ['x'], preview });
    const cut = { id: 'cut-1', status: 'rendering', aspect: '9:16', startSec: 0, endSec: 10 };
    const base = { ...project(), songTitle: 'Song', trackId: 'track-1', excerpts: [cut] };
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const { rerender } = render(<PublishPostingPanel project={base} publishing={publishing} />);
    expandAll();
    await settle();
    expect(preview).toHaveBeenCalledTimes(1);

    const changes = [
      { ...base, publishKit: { ...base.publishKit, crossLinks: false } },
      { ...base, publishKit: { ...base.publishKit, youtubeThumbnail: { filename: 'thumb.jpg' } } },
      { ...base, songTitle: 'Other song' },
      { ...base, excerpts: [{ ...cut, status: 'complete', filename: 'cut-1.mp4' }] },
    ];
    for (const [i, next] of changes.entries()) {
      rerender(<PublishPostingPanel project={next} publishing={publishing} />);
      await settle();
      expect(preview).toHaveBeenCalledTimes(i + 2);
    }

    rerender(<PublishPostingPanel project={{ ...changes.at(-1), publishKit: { ...changes.at(-1).publishKit, postOptions: { x: { storyImage: null } } } }} publishing={publishing} />);
    await settle();
    expect(preview).toHaveBeenCalledTimes(changes.length + 1);
    vi.useRealTimers();
  });
});
