/**
 * Publish stage panel (#9281): the kit builds only from a final render, the
 * copy draft carries the director's notes and valid links, an edited field
 * saves on blur (tags as a list), and a tapped image makes the YouTube thumbnail.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { useState } from 'react';
import * as apiCore from '../../../services/apiCore.js';
import { MockEventSource, lastEventSource } from '../../../test/mockEventSource.js';
import useMusicVideoPublishKit from '../stages/useMusicVideoPublishKit.js';

vi.mock('../../../hooks/useDefaultModel', () => ({
  default: () => ({ mode: 'auto', providerId: '', model: '', effort: '', activeProvider: null, loading: false }),
  defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }),
}));
vi.mock('../../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../../media/VideoUpscaleDrawer.jsx', () => ({
  default: ({ item, onUpscaled }) => item && <button type="button" onClick={() => onUpscaled({ filename: 'result.mp4' })}>Finish upscale for {item.id}</button>,
}));
vi.mock('../../media/MediaJobsQueue.jsx', () => ({ default: () => null }));
// The thumbnail card reads the remembered lettering choice; unanswered unless a test needs it.
const settingsApi = vi.hoisted(() => ({ getSettings: () => new Promise(() => {}) }));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: () => settingsApi.getSettings(),
}));

import PublishKitPanel from './PublishKitPanel.jsx';

// Publish cards and platform rows fold when done; open everything so a test sees the whole page.
const expandAll = () => { for (let b = screen.queryAllByRole('button', { expanded: false }); b.length; b = screen.queryAllByRole('button', { expanded: false })) b.forEach((x) => fireEvent.click(x)); };

const hook = (over = {}) => ({
  building: false, progress: 0, build: vi.fn(), drafting: false, saving: false,
  draftCopy: vi.fn(async () => null), saveCopy: vi.fn(async () => null), composingThumbnail: false, composeThumbnail: vi.fn(async () => null), clearThumbnail: vi.fn(async () => null),
  composing: false, composeCover: vi.fn(async () => null), designing: false, designCover: vi.fn(async () => null), generateCover: vi.fn(async () => null), ...over,
});
const built = {
  builtAt: '2026-01-01T00:00:00.000Z', master: { filename: 'master.mp4' },
  exports: [{ kind: 'x-1080p', label: 'X / social 1080p (12 Mbps)', filename: 'x.mp4' }],
  thumbnails: ['t1.jpg', 't2.jpg'], thumbnail: 't1.jpg', captionsFilename: 'c.srt',
  chapters: [{ startSec: 0, label: 'Opening line' }, { startSec: 30, label: 'Chorus' }, { startSec: 72, label: 'Outro' }],
  copy: { youtube: { title: 'A title', description: '', tags: ['music'] } }, copyDraftedAt: '2026-01-01T00:00:00.000Z',
};

describe('PublishKitPanel (#9281)', () => {
  it('merges live updates into untouched copy and draft settings, keeping the active edit', async () => {
    const k = hook();
    const panel = kit => <PublishKitPanel project={{ id: 'mv-1', publishKit: kit }} publishKit={k} enabledTargets={['youtube']} />;
    const { rerender } = render(panel(built));
    expandAll();
    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'Local description' } });

    rerender(panel({ ...built, notes: 'Updated notes', links: { youtube: 'https://example.com/full', song: 'https://example.com/song' },
      draftOptions: { length: 'full', include: { hashtags: true } },
      copy: { youtube: { title: 'Updated title', description: 'Other description', tags: [] } } }));
    expect(screen.getByLabelText('Title')).toHaveValue('Updated title');
    expect(screen.getByLabelText('Tags (comma-separated)')).toHaveValue('');
    expect(description).toHaveValue('Local description');
    expect(screen.getByLabelText(/Making-of notes/)).toHaveValue('Updated notes');
    expect(screen.getByLabelText(/Full video URL/)).toHaveValue('https://example.com/full');
    expect(screen.getByLabelText(/Song URL/)).toHaveValue('https://example.com/song');
    expect(screen.getByLabelText(/Hashtags and YouTube tags/)).toBeChecked();
    expect(screen.getByLabelText('Full making-of')).toBeChecked();
    expect(k.saveCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Redraft copy' }));
    expect(k.draftCopy).toHaveBeenCalledWith(expect.objectContaining({
      notes: 'Updated notes', links: { youtube: 'https://example.com/full', song: 'https://example.com/song' },
      length: 'full', include: expect.objectContaining({ hashtags: true }),
    }), expect.any(Function));
    fireEvent.blur(description);
    expect(k.saveCopy).toHaveBeenCalledWith({ youtube: { description: 'Local description' } });
    await act(async () => {});
  });

  it('opens the current final render for a separate upscale and clears it when the render changes', () => {
    const k = hook();
    const { rerender } = render(<PublishKitPanel project={{ id: 'mv-1' }} publishKit={k} />);
    expandAll();
    expect(screen.queryByRole('button', { name: 'Upscale final render' })).toBeNull();
    rerender(<PublishKitPanel project={{ id: 'mv-1', renderHistoryId: 'render-1' }} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: 'Upscale final render' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish upscale for render-1' }));
    expect(screen.getByRole('link', { name: 'Download upscaled video' })).toHaveAttribute('href', '/data/videos/result.mp4');
    rerender(<PublishKitPanel project={{ id: 'mv-1', renderHistoryId: 'render-2' }} publishKit={k} />);
    expect(screen.queryByRole('link', { name: 'Download upscaled video' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Upscale final render' }));
    expect(screen.getByRole('button', { name: 'Finish upscale for render-2' })).toBeInTheDocument();
  });
  it.each([[1280, 720], [1920, 1080]])('shows the measured %i × %i social export beside its download', (width, height) => {
    render(<PublishKitPanel project={{ id: 'mv-1', publishKit: { ...built, exports: [{ ...built.exports[0], width, height }] } }} publishKit={hook()} />);
    expandAll();
    expect(screen.getByText(`X / social up to 1080p (12 Mbps) · ${width} × ${height}`)).toBeTruthy();
  });

  it('builds only once there is a final render', () => {
    const k = hook();
    const { rerender } = render(<PublishKitPanel project={{ id: 'mv-1' }} publishKit={k} />);
    expandAll();
    expect(screen.getByRole('button', { name: /Build publishing kit/ })).toBeDisabled();
    rerender(<PublishKitPanel project={{ id: 'mv-1', renderHistoryId: 'rh-1' }} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /Build publishing kit/ }));
    expect(k.build).toHaveBeenCalledOnce();
  });

  it('names the platform on repeated copy actions and offers a touch-sized build cancel', () => {
    const cancelBuild = vi.fn();
    const k = hook({ building: true, cancelBuild });
    render(<PublishKitPanel project={{ id: 'mv-1', renderHistoryId: 'rh-1', publishKit: built }} publishKit={k} />);
    expandAll();
    for (const name of ['Copy Title for YouTube', 'Copy Title for YouTube Shorts', 'Copy Description for YouTube',
      'Copy Description for YouTube Shorts', 'Copy Caption for TikTok', 'Copy Caption for Instagram Reels']) {
      expect(screen.getByRole('button', { name })).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    }
    const cancel = screen.getByRole('button', { name: 'Cancel build' });
    expect(cancel).toHaveClass('min-h-11', 'min-w-11');
    fireEvent.click(cancel);
    expect(cancelBuild).toHaveBeenCalledOnce();
  });

  it('requests Web mastering from the build control and reads delivered loudness beside its download', async () => {
    const original = { id: 'mv-web', renderHistoryId: 'render-web' };
    const completed = { ...original, publishKit: { ...built, exports: [
      { ...built.exports[0], loudness: { integratedLufs: -17.4, truePeakDb: -2, targetLufs: -14 } },
      { kind: 'preview-720p', filename: 'preview.mp4' },
    ] } };
    const request = vi.spyOn(apiCore, 'request').mockImplementation(async (path) => {
      if (path === '/music-video/mv-web/publish-kit/build') return { jobId: 'mvpk-web' };
      if (path === '/music-video/mv-web') return completed;
      throw new Error(`Unexpected request to ${path}`);
    });
    MockEventSource.reset();
    vi.stubGlobal('EventSource', MockEventSource);
    function PublishRelease() {
      const [project, replaceProject] = useState(original);
      const publishKit = useMusicVideoPublishKit({ project, replaceProject });
      return <PublishKitPanel project={project} publishKit={publishKit} enabledTargets={[]} />;
    }
    try {
      render(<PublishRelease />);
      const preset = screen.getByLabelText('Copy loudness');
      expect(preset).toHaveValue('as-mixed');
      fireEvent.change(preset, { target: { value: 'web' } });
      fireEvent.click(screen.getByRole('button', { name: 'Build publishing kit' }));
      expect(request).toHaveBeenCalledWith('/music-video/mv-web/publish-kit/build', { method: 'POST', silent: true, body: '{"loudnessPreset":"web"}' });
      await waitFor(() => expect(lastEventSource()?.url).toBe('/api/music-video/publish-kit/mvpk-web/events'));
      act(() => lastEventSource().emit({ type: 'complete', result: { projectId: original.id } }));
      const readout = await screen.findByText('-17.4 LUFS, peak -2 dB');
      expect(readout.closest('li').querySelector('a')).toHaveAttribute('href', '/data/videos/x.mp4');
      expect(screen.getAllByText(/LUFS, peak/)).toHaveLength(1);
    } finally {
      request.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each(['1:1', '9:16'])('offers only the vertical length for a %s release and builds with the choice', async (aspectRatio) => {
    const request = vi.spyOn(apiCore, 'request').mockResolvedValue({ jobId: 'kit-job' });
    vi.stubGlobal('EventSource', MockEventSource);
    function Harness() {
      const project = { id: 'mp-1', renderHistoryId: 'r1', source: { timelineId: 't1' }, treatment: { brief: { aspectRatio } } };
      const publishKit = useMusicVideoPublishKit({ project, replaceProject: vi.fn() });
      return <PublishKitPanel project={project} publishKit={publishKit} enabledTargets={['shorts']} />;
    }
    const view = render(<Harness />);
    expandAll();
    expect(screen.queryByLabelText('Vertical 9:16 layout')).not.toBeInTheDocument();
    const length = screen.getByLabelText('Vertical length');
    expect(length).toHaveValue('full');
    fireEvent.change(length, { target: { value: 'hook' } });
    fireEvent.change(length, { target: { value: 'full' } });
    fireEvent.click(screen.getByRole('button', { name: /build publishing kit/i }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('/music-video/mp-1/publish-kit/build',
      expect.objectContaining({ body: expect.stringContaining('"span":"full"') })));
    view.unmount();
    request.mockRestore();
    vi.unstubAllGlobals();
  });

  it('drafts copy from the notes, only well-formed links and only what is ticked', async () => {
    const k = hook();
    const project = { id: 'mv-1', name: 'Example Song', renderHistoryId: 'rh-1', lyricCues: [{ text: 'a line', startSec: 1 }, { text: 'untimed' }], productionRuns: [{ usage: { spentUsd: 4.5 } }] };
    render(<PublishKitPanel project={project} publishKit={k} />);
    expandAll();
    fireEvent.change(screen.getByLabelText(/Making-of notes/), { target: { value: 'hummed it in the car' } });
    fireEvent.change(screen.getByLabelText(/Full video URL/), { target: { value: 'https://example.com/v' } });
    fireEvent.change(screen.getByLabelText(/Song URL/), { target: { value: 'not a url' } });
    // By default only the song title goes in, kept to a sentence or two, with no hashtags.
    expect(screen.getByLabelText(/Song title/)).toBeChecked();
    expect(screen.getByLabelText(/Hashtags and YouTube tags/)).not.toBeChecked();
    expect(screen.getByLabelText('A sentence or two')).toBeChecked();
    expect(screen.getByText(/1 timed line$/)).toBeTruthy(); // the untimed cue never reaches the writer
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/ }));
    const none = { title: true, lyrics: false, chapters: false, spend: false, hashtags: false };
    expect(k.draftCopy).toHaveBeenLastCalledWith({ notes: 'hummed it in the car', links: { youtube: 'https://example.com/v' }, include: none, length: 'short' }, expect.any(Function));

    fireEvent.click(screen.getByLabelText(/Song title/));
    fireEvent.click(screen.getByLabelText(/Lyrics/));
    fireEvent.click(screen.getByLabelText(/Generation spend/));
    fireEvent.click(screen.getByLabelText(/Hashtags and YouTube tags/));
    fireEvent.click(screen.getByLabelText('Full making-of'));
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/ }));
    expect(k.draftCopy).toHaveBeenLastCalledWith(expect.objectContaining({ include: { ...none, title: false, lyrics: true, spend: true, hashtags: true }, length: 'full' }), expect.any(Function));
    await act(async () => {}); // let the field saves settle
  });

  it('saves notes, links and draft choices as they are edited and says when they are saved', async () => {
    const k = hook({ saveCopy: vi.fn(async () => ({ id: 'mv-1' })) });
    render(<PublishKitPanel project={{ id: 'mv-1', name: 'Example Song', renderHistoryId: 'rh-1', publishKit: { links: { song: 'https://example.com/old' } } }} publishKit={k} />);
    expandAll();
    const notes = screen.getByLabelText(/Making-of notes/);
    fireEvent.change(notes, { target: { value: 'hummed it in the car' } });
    fireEvent.blur(notes);
    expect(k.saveCopy).toHaveBeenLastCalledWith({ notes: 'hummed it in the car' });
    expect(await screen.findByText('All changes saved')).toBeInTheDocument();

    const video = screen.getByLabelText(/Full video URL/);
    fireEvent.change(video, { target: { value: 'not a url' } });
    fireEvent.blur(video);
    expect(k.saveCopy).toHaveBeenCalledTimes(1); // a malformed link is never sent
    const song = screen.getByLabelText(/Song URL/);
    fireEvent.change(song, { target: { value: '' } });
    fireEvent.blur(song);
    expect(k.saveCopy).toHaveBeenLastCalledWith({ links: { song: '' } });

    fireEvent.click(screen.getByLabelText('Full making-of'));
    expect(k.saveCopy).toHaveBeenLastCalledWith({ draftOptions: { length: 'full' } });
    fireEvent.click(screen.getByLabelText(/Hashtags and YouTube tags/));
    expect(k.saveCopy).toHaveBeenLastCalledWith({ draftOptions: { include: { hashtags: true } } });

    k.saveCopy.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByLabelText('A sentence or two'));
    await waitFor(() => expect(screen.getByText(/did not save/)).toBeInTheDocument());
  });

  it('asks before a draft replaces posts edited by hand', () => {
    const k = hook();
    const publishKit = { copy: { x: { hook: 'Mine.' } }, copyDraftedAt: '2026-01-01T00:00:00.000Z', copyEditedAt: '2026-01-02T00:00:00.000Z' };
    render(<PublishKitPanel project={{ id: 'mv-1', name: 'Example Song', publishKit }} publishKit={k} enabledTargets={['x']} />);
    expandAll();
    fireEvent.click(screen.getByRole('button', { name: /Redraft copy/ }));
    expect(k.draftCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(k.draftCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Redraft copy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace them' }));
    expect(k.draftCopy).toHaveBeenCalledWith(expect.objectContaining({ replaceEdited: true }), expect.any(Function));
  });

  it('offers replacement on a draft conflict and preserves text typed while drafting', async () => {
    const project = { id: 'mv-example', name: 'Example Song', publishKit: built };
    const draft = Promise.withResolvers();
    const request = vi.spyOn(apiCore, 'request').mockReturnValueOnce(draft.promise).mockResolvedValueOnce({
      project: { ...project, publishKit: { ...built, copyDraftedAt: '2026-01-02T00:00:00.000Z',
        copy: { youtube: { title: 'Drafted title', description: 'Drafted description' } } } },
    }).mockResolvedValueOnce({ project });
    function PublishRelease() {
      const [record, replaceProject] = useState(project);
      const publishKit = useMusicVideoPublishKit({ project: record, replaceProject });
      return <PublishKitPanel project={record} publishKit={publishKit} enabledTargets={['youtube']} />;
    }
    try {
      const { unmount } = render(<PublishRelease />);
      expandAll();
      fireEvent.click(screen.getByRole('button', { name: 'Redraft copy' }));
      draft.reject(Object.assign(new Error('Copy edited'), { status: 409, code: 'PUBLISH_COPY_EDITED' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Replace them' }));
      fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Pending description' } });
      await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Drafted title'));
      expect(screen.getByLabelText('Description')).toHaveValue('Pending description');
      expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ replaceEdited: true });
      // The text typed during the draft is still unsaved, so leaving the stage saves it.
      unmount();
      expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({ youtube: { description: 'Pending description' } });
    } finally {
      request.mockRestore();
    }
  });

  it('cannot tick lyrics or spend the project does not have, and lets you write a post without drafting', async () => {
    const k = hook();
    render(<PublishKitPanel project={{ id: 'mv-1', name: 'Example Song', renderHistoryId: 'rh-1', lyricCues: [{ text: 'untimed' }] }} publishKit={k} enabledTargets={['x']} />);
    expandAll();
    expect(screen.getByLabelText(/Lyrics/)).toBeDisabled();
    expect(screen.getByLabelText(/Generation spend/)).toBeDisabled();
    const hook_ = screen.getByLabelText('Hook post (no links)');
    fireEvent.change(hook_, { target: { value: 'One sentence of my own.' } });
    fireEvent.blur(hook_);
    expect(k.saveCopy).toHaveBeenCalledWith({ x: { hook: 'One sentence of my own.' } });
    await act(async () => {}); // let the field saves settle
  });

  it('shows the built kit, saves an edited field on blur and makes a thumbnail from a frame', async () => {
    const unanswered = settingsApi.getSettings;
    settingsApi.getSettings = () => Promise.resolve({});
    const k = hook();
    render(<PublishKitPanel project={{ id: 'mv-1', name: 'Example Song', renderHistoryId: 'rh-1', publishKit: built }} publishKit={k} />);
    await act(async () => {});
    expandAll();
    expect(screen.getByText('X / social up to 1080p (12 Mbps) · dimensions unknown')).toBeTruthy();
    expect(screen.getByText(/0:00 Opening line/)).toBeTruthy();
    const tags = screen.getByLabelText('Tags (comma-separated)');
    fireEvent.change(tags, { target: { value: 'music, ai video ,claude' } });
    fireEvent.blur(tags);
    expect(k.saveCopy).toHaveBeenCalledWith({ youtube: { tags: ['music', 'ai video', 'claude'] } });
    fireEvent.click(screen.getByRole('button', { name: 'Make the thumbnail from Video frame 2' }));
    expect(k.composeThumbnail).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'thumbnail', filename: 't2.jpg' }, lettering: true }));
    settingsApi.getSettings = unanswered;
    await act(async () => {}); // let the field saves settle
  });

  it('makes the cover art from a project image with the title, and asks Codex for a new one', () => {
    const k = hook();
    const project = { id: 'mv-1', name: 'Example Song', publishKit: built, castAndSets: { images: { character: { imageId: 'sheet.png' } } } };
    const { rerender } = render(<PublishKitPanel project={project} publishKit={k} />);
    expandAll();
    expect(screen.getByText('No cover yet')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Title on the cover'), { target: { value: 'Example Retitle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make the cover from Cast & Sets: character' }));
    expect(k.composeCover).toHaveBeenCalledWith({ source: { kind: 'image', filename: 'sheet.png' }, title: 'Example Retitle', focusX: 0.5, lettering: true });
    fireEvent.click(screen.getByRole('button', { name: 'Make the cover from Video frame 1' }));
    expect(k.composeCover).toHaveBeenLastCalledWith(expect.objectContaining({ source: { kind: 'thumbnail', filename: 't1.jpg' } }));

    fireEvent.change(screen.getByLabelText(/Style direction for this song/), { target: { value: 'grainy black and white' } });
    fireEvent.click(screen.getByRole('button', { name: /Design the cover/ }));
    expect(k.designCover).toHaveBeenCalledWith({ direction: 'grainy black and white' });
    fireEvent.click(screen.getByRole('button', { name: /Make a new image/ }));
    expect(k.generateCover).toHaveBeenCalledWith({ notes: 'grainy black and white' });

    const art = { filename: 'cover-1.jpg', title: 'Example Song', tag: 'Example Artist', source: { kind: 'image', filename: 'sheet.png' }, pending: { mode: 'codex' }, design: { layout: 'top-center' }, rationale: 'Example reason.' };
    rerender(<PublishKitPanel project={{ ...project, publishKit: { ...built, coverArt: art } }} publishKit={k} />);
    expect(screen.getByAltText('Cover art for Example Song')).toBeTruthy();
    expect(screen.getByText(/Making a cover image on codex/)).toBeTruthy();
    expect(screen.getByText(/This song's look: Example reason/)).toBeTruthy();
    // With a design in place the same box adjusts it, and can start from the current image.
    fireEvent.change(screen.getByLabelText(/Adjust the style or the image/), { target: { value: 'warmer light' } });
    fireEvent.click(screen.getByLabelText('Start from the current image'));
    fireEvent.click(screen.getByRole('button', { name: /Make a new image/ }));
    expect(k.generateCover).toHaveBeenLastCalledWith({ notes: 'warmer light', reference: { kind: 'image', filename: 'sheet.png' } });
    // While a request is in flight (a first design can take a while) a second click cannot start another.
    rerender(<PublishKitPanel project={{ ...project, publishKit: { ...built, coverArt: { ...art, design: null } } }} publishKit={{ ...k, requestingImage: true }} />);
    expect(screen.getByRole('button', { name: /Designing, then queuing/ })).toBeDisabled();
  });
});
