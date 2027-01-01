import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import LaunchVideoPanel from './LaunchVideoPanel';
import { listPipelineMusicLibrary } from '../../services/apiPipeline';
import { createAppLaunchVideo, getAppLaunchVideos, getMotionToolkit, installMotionSkills, publishAppLaunchVideo } from '../../services/apiApps';
vi.mock('../../services/apiApps', () => ({ getAppLaunchVideos: vi.fn(async () => ({ videos: [] })), createAppLaunchVideo: vi.fn(), publishAppLaunchVideo: vi.fn(),
  getMotionToolkit: vi.fn(async () => ({ ffmpeg: true, skillPacks: [] })), installMotionSkills: vi.fn() }));
const exampleTracks = { tracks: [{ filename: 'track-1a2b.wav', title: 'Example track', label: 'Example track', sizeBytes: 2048, updatedAt: '2026-01-01T00:00:00.000Z' }] };
vi.mock('../../services/apiPipeline', () => ({ listPipelineMusicLibrary: vi.fn(async () => exampleTracks) }));
// The shared Film style picker reads the catalog through the api barrel.
vi.mock('../../services/apiCodeAnimation.js', () => ({
  listFilmStyles: vi.fn(async () => [{ id: 'example-style', label: 'Example style', summary: 'A fixture style.', nativeMoves: [] }]),
  getFilmStyle: vi.fn(async () => ({ id: 'example-style', nativeMoves: [] })),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
import socket from '../../services/socket';
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));
// The picker's tool-use annotation fetches from apiLocalLlm; park it unresolved.
vi.mock('../../services/apiLocalLlm', () => ({ getToolUseModels: () => new Promise(() => {}), getVisionModels: async () => ({ models: [] }) }));
const provider = { id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' };
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({
  providers: [provider], selectedProviderId: 'example-provider', selectedModel: 'example-model',
  availableModels: ['example-model'], loading: false, setSelectedProviderId: vi.fn(), setSelectedModel: vi.fn(),
}) }));

const renderPanel = (path = '/') => render(<MemoryRouter initialEntries={[path]}><LaunchVideoPanel app={{ id: 'example' }} /></MemoryRouter>);

it('lets reviewers expand the selected take’s evidence as plain text', async () => {
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [
    { id: 'current', filename: 'composition-current.mp4', caption: 'Current take.',
      scenes: [{ kind: 'ui', evidence: ['src/ProjectView.jsx'] }, { kind: 'brand' }] },
    { id: 'legacy', filename: 'composition-legacy.mp4', caption: 'Legacy take.' },
  ] });
  renderPanel();
  const summary = await screen.findByText('Evidence', { selector: 'summary' });
  expect(summary.parentElement.open).toBe(false);
  fireEvent.click(summary);
  expect(summary.parentElement.open).toBe(true);
  const disclosure = within(summary.parentElement);
  expect(disclosure.getByText('Scene 1 · ui')).toBeTruthy();
  expect(disclosure.getByText('Scene 2 · brand')).toBeTruthy();
  expect(disclosure.getByText('src/ProjectView.jsx')).toBeTruthy();
  expect(disclosure.queryByRole('link')).toBeNull();
});

describe('launch video drawer', () => {
  it('keeps the whole over-limit direction and refuses to queue the video', async () => {
    await act(async () => { renderPanel('/?launchVideo=true'); });
    const direction = screen.getByLabelText('Direction (optional)');
    const text = 'x'.repeat(2_001);
    fireEvent.change(direction, { target: { value: text } });
    expect(direction).toHaveValue(text);
    expect(direction).toHaveAccessibleDescription('2,001 / 2,000 · 1 character over the limit');
    expect(screen.getByRole('button', { name: 'Queue launch video' })).toBeDisabled();
    await act(async () => { fireEvent.submit(direction.closest('form')); });
    expect(createAppLaunchVideo).not.toHaveBeenCalled();
  });

  it('submits options with the agent pin once and leaves the run active on close', async () => {
    let finish;
    createAppLaunchVideo.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Make launch video' }));
    const tone = screen.getByLabelText('Tone');
    expect(tone).toHaveAccessibleDescription('Let the agent pick the tone that best fits the app’s audience.');
    fireEvent.change(tone, { target: { value: 'cinematic' } });
    expect(tone).toHaveAccessibleDescription('Longer holds, weighty movement and occasional dissolves.');
    // One frame keeps the original single `format` request.
    fireEvent.click(screen.getByLabelText('Vertical 9:16'));
    fireEvent.click(screen.getByLabelText('Landscape 16:9'));
    fireEvent.change(screen.getByLabelText('Duration (15–120 seconds)'), { target: { value: '22' } });
    fireEvent.click(screen.getByLabelText('Include music'));
    // Each track is identifiable by name + file and audible before choosing it.
    const choice = await screen.findByRole('radio', { name: /Example track/ });
    expect(screen.getByText(/track-1a2b\.wav/)).toBeTruthy();
    expect(screen.getByLabelText('Preview Example track').getAttribute('src')).toBe('/data/music/track-1a2b.wav');
    fireEvent.click(choice);
    fireEvent.click(screen.getByRole('button', { name: 'Queue launch video' }));
    expect(screen.getByRole('button', { name: 'Queuing…' }).disabled).toBe(true);
    expect(createAppLaunchVideo).toHaveBeenCalledTimes(1);
    expect(createAppLaunchVideo).toHaveBeenCalledWith('example', {
      tone: 'cinematic', direction: '', format: 'vertical', targetDurationSec: 22, motionStyle: 'walkthrough', critiqueRounds: 2, musicTrack: 'track-1a2b.wav',
      provider: 'example-provider', model: 'example-model',
    }, { silent: true });
    finish({ taskId: 'task-example' });
    await waitFor(() => expect(screen.getByText('Launch video queued. Closing this drawer leaves the run active.')).toBeTruthy());
    expect(screen.getByRole('link', { name: /Follow or cancel the run in Chief of Staff → Tasks/ }).getAttribute('href')).toBe('/cos/tasks?task=task-example');
    fireEvent.click(screen.getByRole('button', { name: /Close/ }));
    expect(screen.queryByText('Launch video queued. Closing this drawer leaves the run active.')).toBeNull();
    expect(createAppLaunchVideo).toHaveBeenCalledTimes(1);
  });

  it('keeps a written brief through Escape, an outside click and Close, and starts empty after the run is queued', async () => {
    createAppLaunchVideo.mockReset().mockResolvedValue({ taskId: 'task-example' });
    renderPanel();
    const direction = () => screen.getByLabelText('Direction (optional)');
    fireEvent.click(screen.getByRole('button', { name: 'Make launch video' }));
    fireEvent.change(direction(), { target: { value: 'Open on the empty state' } });
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(direction()).toHaveValue('Open on the empty state');
    fireEvent.click(screen.getByRole('dialog').previousElementSibling);
    expect(direction()).toHaveValue('Open on the empty state');
    fireEvent.click(screen.getByRole('button', { name: /Close/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Make launch video' }));
    expect(direction()).toHaveValue('Open on the empty state');

    fireEvent.click(screen.getByRole('button', { name: 'Queue launch video' }));
    await screen.findByText(/^Launch video queued/);
    fireEvent.click(screen.getByRole('button', { name: /Close/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Make launch video' }));
    expect(direction()).toHaveValue('');
    await act(async () => {});
  });

  it('installs and enables motion skills from the form', async () => {
    installMotionSkills.mockResolvedValue({ skillPacks: [{ id: 'hyperframes', label: 'HyperFrames', found: ['motion-graphics'], installed: true }] });
    getMotionToolkit.mockResolvedValueOnce({ ffmpeg: true, skillPacks: [{ id: 'hyperframes', label: 'HyperFrames', found: [], installed: false }] });
    renderPanel('/?launchVideo=true');
    fireEvent.click(await screen.findByRole('button', { name: 'Install and enable motion skills' }));
    await waitFor(() => expect(screen.getByLabelText('Consult motion skills').checked).toBe(true));
    expect(installMotionSkills).toHaveBeenCalledWith({ silent: true });
  });

  it('reports a failed motion-toolkit read with Retry instead of "skills are not installed"', async () => {
    getMotionToolkit.mockRejectedValueOnce(new Error('toolkit unreachable'));
    getMotionToolkit.mockResolvedValueOnce({ ffmpeg: true, skillPacks: [{ id: 'hyperframes', label: 'HyperFrames', found: ['motion-graphics'], installed: true }] });
    renderPanel('/?launchVideo=true');

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load installed motion skills.*toolkit unreachable/i);
    expect(screen.queryByText(/skills are not installed/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Technique guides from HyperFrames.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getMotionToolkit).toHaveBeenCalledTimes(2);
  });

  it.each(['agent', 'service'])('queues %s music without requiring a library track or installed engine', async musicMethod => {
    createAppLaunchVideo.mockReset().mockResolvedValue({ taskId: 'task-generated' });
    getMotionToolkit.mockResolvedValueOnce({ ffmpeg: true, skillPacks: [{ id: 'hyperframes', label: 'HyperFrames', found: ['motion-graphics'] }] });
    renderPanel('/?launchVideo=true');
    fireEvent.change(screen.getByLabelText('Motion style'), { target: { value: 'ui-morph' } });
    fireEvent.change(screen.getByLabelText('Critique rounds'), { target: { value: '3' } });
    await waitFor(() => expect(screen.getByLabelText('Consult motion skills').disabled).toBe(false));
    fireEvent.click(screen.getByLabelText('Consult motion skills'));
    fireEvent.change(screen.getByLabelText('Duration (15–120 seconds)'), { target: { value: '90' } });
    fireEvent.click(screen.getByLabelText('Landscape 16:9'));
    expect(screen.getByRole('button', { name: 'Queue launch video' }).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Square 1:1'));
    fireEvent.click(screen.getByLabelText('Vertical 9:16'));
    fireEvent.click(screen.getByLabelText('Include music'));
    expect(screen.getByLabelText('Generate original music').checked).toBe(false);
    fireEvent.click(screen.getByLabelText('Generate original music'));
    expect(screen.getByLabelText('Music creation').value).toBe('agent');
    fireEvent.change(screen.getByLabelText('Music creation'), { target: { value: musicMethod } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue launch video' }));
    await waitFor(() => expect(createAppLaunchVideo).toHaveBeenCalledWith('example', expect.objectContaining({ formats: ['vertical', 'square'], targetDurationSec: 90, generateMusic: true, musicMethod, motionStyle: 'ui-morph', critiqueRounds: 3, motionSkills: true }), { silent: true }));
    expect(createAppLaunchVideo.mock.calls[0][1].musicTrack).toBeUndefined();
    expect(createAppLaunchVideo.mock.calls[0][1].format).toBeUndefined();
  });

  it('reports a failed music-library read with Retry instead of "Add a track first"', async () => {
    listPipelineMusicLibrary.mockRejectedValueOnce(new Error('library unreachable'));
    renderPanel('/?launchVideo=true');
    fireEvent.click(screen.getByLabelText('Include music'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load the music library.*library unreachable/i);
    expect(screen.queryByText(/Add a track to the Music library first/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('radio', { name: /Example track/ })).toBeTruthy();
  });

  it('sends the chosen film style grammar with the launch video and omits it when None', async () => {
    createAppLaunchVideo.mockResolvedValue({ taskId: 'task-1' });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Make launch video' }));
    const select = screen.getByLabelText(/^film style/i);
    await screen.findByRole('option', { name: 'Example style' });
    fireEvent.change(select, { target: { value: 'example-style' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue launch video' }));
    await waitFor(() => expect(createAppLaunchVideo).toHaveBeenCalledTimes(1));
    expect(createAppLaunchVideo.mock.calls.at(-1)[1]).toMatchObject({ styleGrammarId: 'example-style', motionStyle: 'walkthrough' });
  });

  it('previews the URL-selected take and offers it for download', async () => {
    getAppLaunchVideos.mockResolvedValueOnce({ videos: [
      { id: 'newest', filename: 'composition-newest.mp4', thumbnail: 'newest.jpg', createdAt: '2026-01-02T00:00:00.000Z', durationSec: 20, caption: 'Newest caption.' },
      { id: 'older', filename: 'composition-older.mp4', thumbnail: 'older.jpg', createdAt: '2026-01-01T00:00:00.000Z', durationSec: 18, caption: 'Older caption.' },
    ] });
    renderPanel('/?video=older');
    expect(await screen.findByText('Older caption.')).toBeTruthy();
    expect(screen.getByLabelText('Selected launch video').getAttribute('src')).toBe('/data/videos/composition-older.mp4');
    const download = screen.getByRole('link', { name: 'Download' });
    expect(download.getAttribute('href')).toBe('/data/videos/composition-older.mp4');
    expect(download.hasAttribute('download')).toBe(true);
    const takes = screen.getByRole('list', { name: 'Launch video takes' });
    fireEvent.click(takes.querySelectorAll('button')[0]);
    expect(await screen.findByText('Newest caption.')).toBeTruthy();
  });
});


it('groups a multi-format run into one take with a download per format', async () => {
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [
    { id: 'run-a-landscape', runId: 'run-a', format: 'landscape', filename: 'a-landscape.mp4', thumbnail: 'a-landscape.jpg', createdAt: '2026-01-02T00:00:00.000Z', caption: 'Run A.' },
    { id: 'run-a-vertical', runId: 'run-a', format: 'vertical', filename: 'a-vertical.mp4', thumbnail: 'a-vertical.jpg', createdAt: '2026-01-02T00:00:00.000Z', caption: 'Run A.' },
    { id: 'run-b', runId: 'run-b', format: 'square', filename: 'b.mp4', thumbnail: 'b.jpg', createdAt: '2026-01-01T00:00:00.000Z', caption: 'Run B.' },
  ] });
  renderPanel('/?video=run-a-vertical');
  expect(await screen.findByText('Run A.')).toBeTruthy();
  expect(screen.getByLabelText('Selected launch video').getAttribute('src')).toBe('/data/videos/a-vertical.mp4');
  // Two takes, not three videos; the run's tile names its format count.
  const takes = screen.getByRole('list', { name: 'Launch video takes' });
  expect(takes.querySelectorAll('button')).toHaveLength(2);
  expect(takes.textContent).toContain('2 formats');
  expect(screen.getByRole('link', { name: 'Download Landscape 16:9' }).getAttribute('href')).toBe('/data/videos/a-landscape.mp4');
  expect(screen.getByRole('link', { name: 'Download Vertical 9:16' }).getAttribute('href')).toBe('/data/videos/a-vertical.mp4');
  const switcher = screen.getByRole('group', { name: 'Formats in this take' });
  fireEvent.click(within(switcher).getByRole('button', { name: 'Landscape 16:9' }));
  await waitFor(() => expect(screen.getByLabelText('Selected launch video').getAttribute('src')).toBe('/data/videos/a-landscape.mp4'));
  fireEvent.click(takes.querySelectorAll('button')[1]);
  expect(await screen.findByText('Run B.')).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Formats in this take' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('/data/videos/b.mp4');
});


it('places the takes list above the selected player so a take press changes the visible video', async () => {
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [
    { id: 'newest', filename: 'composition-newest.mp4', thumbnail: 'newest.jpg', createdAt: '2026-01-03T00:00:00.000Z', caption: 'Newest caption.' },
    { id: 'middle', filename: 'composition-middle.mp4', thumbnail: 'middle.jpg', createdAt: '2026-01-02T00:00:00.000Z', caption: 'Middle caption.' },
    { id: 'oldest', filename: 'composition-oldest.mp4', thumbnail: 'oldest.jpg', createdAt: '2026-01-01T00:00:00.000Z', caption: 'Oldest caption.' },
  ] });
  renderPanel('/');
  expect(await screen.findByText('Newest caption.')).toBeTruthy();
  const takes = screen.getByRole('list', { name: 'Launch video takes' });
  const player = screen.getByLabelText('Selected launch video');
  expect(takes.compareDocumentPosition(player) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('publishes the URL-selected take once and exposes the queued workflow', async () => {
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [
    { id: 'newest', filename: 'newest.mp4', createdAt: '2026-01-02' },
    { id: 'older', filename: 'older.mp4', createdAt: '2026-01-01' },
  ] });
  let finish;
  publishAppLaunchVideo.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  renderPanel('/?video=older');
  const formatSelect = await screen.findByLabelText('README media format');
  expect(within(formatSelect).getByRole('option', { name: /GitHub repo — inline player/i })).toBeTruthy();
  expect(screen.getByText(/MP4 requires a GitHub repository.*GitHub user-attachments/i)).toBeTruthy();
  expect(screen.queryByText(/clickable poster|not an inline README player/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Publish to README and merge PR' }));
  expect(screen.getByRole('button', { name: 'Queuing publication…' }).disabled).toBe(true);
  expect(publishAppLaunchVideo).toHaveBeenCalledExactlyOnceWith('example', {
    videoId: 'older', format: 'mp4', provider: 'example-provider', model: 'example-model',
  }, { silent: true });
  finish({ taskId: 'task-publish' });
  expect((await screen.findByRole('status')).textContent).toContain('README publication queued');
  expect(screen.getByRole('link', { name: /Follow the render/ }).getAttribute('href')).toBe('/cos/tasks?task=task-publish');
});


it('revises the selected older take with feedback and a model pin, without duplicate submission', async () => {
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [
    { id: 'newest', filename: 'newest.mp4', createdAt: '2026-01-02' },
    { id: 'older', filename: 'older.mp4', createdAt: '2026-01-01' },
  ] });
  let finish;
  createAppLaunchVideo.mockReset().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  renderPanel('/?video=older');
  const feedback = await screen.findByLabelText('Feedback');
  expect(screen.getByRole('button', { name: 'Revise as new version' }).disabled).toBe(true);
  fireEvent.change(feedback, { target: { value: '  Enlarge the closing headline  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Revise as new version' }));
  expect(screen.getByRole('button', { name: 'Queuing revision…' }).disabled).toBe(true);
  expect(createAppLaunchVideo).toHaveBeenCalledExactlyOnceWith('example', {
    sourceVideoId: 'older', feedback: 'Enlarge the closing headline', provider: 'example-provider', model: 'example-model',
  }, { silent: true });
  finish({ taskId: 'task-revise' });
  expect((await screen.findByRole('status')).textContent).toContain('Revision queued');
  expect(screen.getByRole('link', { name: /Follow the revision/ }).getAttribute('href')).toBe('/cos/tasks?task=task-revise');
  expect(screen.getByLabelText('Selected launch video').getAttribute('src')).toBe('/data/videos/older.mp4');
});

it('keeps the selected video and the typed feedback when a newer video arrives, and falls back when it is deleted', async () => {
  const older = { id: 'older', filename: 'older.mp4', createdAt: '2026-01-01', caption: 'Older caption.' };
  const newer = { id: 'newer', filename: 'newer.mp4', createdAt: '2026-01-02', caption: 'Newer caption.' };
  const shown = () => screen.getByLabelText('Selected launch video').getAttribute('src');
  const listener = socket.on.mock.calls.length;
  getAppLaunchVideos.mockResolvedValueOnce({ videos: [older] });
  renderPanel();
  fireEvent.change(await screen.findByLabelText('Feedback'), { target: { value: 'Slow the ending' } });
  const finished = socket.on.mock.calls.slice(listener).find(([event]) => event === 'video-gen:completed')[1];

  getAppLaunchVideos.mockResolvedValueOnce({ videos: [newer, older] });
  await act(async () => { finished({ appId: 'example' }); });
  const takes = await screen.findByRole('list', { name: 'Launch video takes' });
  expect(shown()).toBe('/data/videos/older.mp4');
  expect(screen.getByLabelText('Feedback')).toHaveValue('Slow the ending');

  fireEvent.click(within(takes).getAllByRole('button')[0]);
  expect(shown()).toBe('/data/videos/newer.mp4');
  expect(screen.getByLabelText('Feedback')).toHaveValue('');
  fireEvent.click(within(takes).getAllByRole('button')[1]);
  expect(screen.getByLabelText('Feedback')).toHaveValue('Slow the ending');

  getAppLaunchVideos.mockResolvedValueOnce({ videos: [newer] });
  await act(async () => { finished({ appId: 'example' }); });
  await waitFor(() => expect(shown()).toBe('/data/videos/newer.mp4'));
});
