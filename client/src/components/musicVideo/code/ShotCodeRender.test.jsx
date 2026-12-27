import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { shotCodeVersions } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { codeDraft, isCodeDraftSaving, setCodeDraft } from './codeDrafts.js';

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  cancelMusicVideoShotCodeRender: vi.fn(async () => ({ ok: true })),
  getMusicVideoShotCodeLog: vi.fn(async () => '$ draw shot.mp4\n1/4\n'),
  saveMusicVideoShotCodeFile: vi.fn(async (_projectId, { path }) => ({ file: { path, revision: '2' } })),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { default: ShotCodeRender } = await import('./ShotCodeRender.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const RUN = 'draw {out}';
const plain = { sceneId: 's1', code: { files: ['scenes/s1/'], run: RUN, note: null } };
const drawn = { ...plain, videoHistoryId: 'clip', codeClip: true, takes: [{ takeId: 't1', kind: 'video', assetId: 'clip', status: 'candidate', code: { version: 'v1' } }] };
const job = (status, more = {}) => ({ id: 'job-1', sceneId: 's1', version: 'v1', status, progress: null, line: null, error: null, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:42.000Z', ...more });

function show({
  scene = plain, jobs = [], changed = {}, execution = null, incomplete = false, unsaved = [],
  onRender = vi.fn(async () => ({ job: job('queued') })), onOpenFile = vi.fn(),
} = {}) {
  const code = { projectId: 'mv-example', jobs, changed, execution, hearJob: vi.fn(), refetch: vi.fn(async () => {}) };
  render(<MemoryRouter><ShotCodeRender code={code} scene={scene} version={shotCodeVersions(scene.code)[0]} incomplete={incomplete} unsaved={unsaved} onRender={onRender} onOpenFile={onOpenFile} /></MemoryRouter>);
  return { code, onRender, onOpenFile };
}
const button = () => screen.getByRole('button', { name: 'Render' });

beforeEach(() => {
  vi.clearAllMocks();
  setCodeDraft('mv-example', 'scenes/s1/shot.py', null);
  setCodeDraft('mv-example', 'engine/ink.py', null);
});

describe('drawing a shot from its code', () => {
  it.each([
    ['there is no command', { scene: { ...plain, code: { ...plain.code, run: null } } }, 'Say above how to run the code first.'],
    ['the command does not name the movie', { scene: { ...plain, code: { ...plain.code, run: 'draw' } } }, 'Write {out} above, where the command names its movie.'],
    ['files are missing here', { incomplete: true }, 'Some of its files are not on this machine.'],
  ])('waits while %s, and says so', (_case, props, reason) => {
    show(props);
    expect(button()).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('shows local execution readiness notice before Render is clicked when Trusted local mode is off', () => {
    show({ execution: { ready: false, executionMode: 'contained' } });
    expect(button()).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(/Local code execution is not enabled yet/);
    expect(screen.getByRole('link', { name: 'Local execution settings' })).toHaveAttribute('href', expect.stringContaining('#blender-execution'));
  });

  it('offers Save and render and clickable dirty-file links when files have unsaved drafts', async () => {
    setCodeDraft('mv-example', 'scenes/s1/shot.py', { text: 'seed = 9\n', baseRevision: '1' });
    setCodeDraft('mv-example', 'engine/ink.py', { text: 'ink = "red"\n', baseRevision: '1' });
    const { code, onRender, onOpenFile } = show({ unsaved: ['scenes/s1/shot.py', 'engine/ink.py'] });

    fireEvent.click(screen.getByRole('button', { name: 'shot.py' }));
    expect(onOpenFile).toHaveBeenCalledWith('scenes/s1/shot.py');
    fireEvent.click(screen.getByRole('button', { name: 'ink.py' }));
    expect(onOpenFile).toHaveBeenCalledWith('engine/ink.py');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save and render' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: 'scenes/s1/shot.py', content: 'seed = 9\n', baseRevision: '1' }, { silent: true });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: 'engine/ink.py', content: 'ink = "red"\n', baseRevision: '1' }, { silent: true });
    expect(codeDraft('mv-example', 'scenes/s1/shot.py')).toBeNull();
    expect(codeDraft('mv-example', 'engine/ink.py')).toBeNull();
    expect(code.refetch).toHaveBeenCalled();
    expect(onRender).toHaveBeenCalledWith(RUN);
    expect(code.hearJob).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
  });

  it('preserves and rebases newer edits made during a delayed Save and render without launching the render', async () => {
    setCodeDraft('mv-example', 'scenes/s1/shot.py', { text: 'seed = 9\n', baseRevision: '1' });
    let resolveSave;
    calls.saveMusicVideoShotCodeFile.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    const { onRender, onOpenFile } = show({ unsaved: ['scenes/s1/shot.py'] });

    fireEvent.click(screen.getByRole('button', { name: 'Save and render' }));
    expect(isCodeDraftSaving('mv-example', 'scenes/s1/shot.py')).toBe(true);

    // Concurrent edit arrives before the save request resolves.
    setCodeDraft('mv-example', 'scenes/s1/shot.py', { text: 'seed = 10\n', baseRevision: '1' });
    await act(async () => {
      resolveSave({ file: { path: 'scenes/s1/shot.py', revision: '2' } });
    });

    expect(isCodeDraftSaving('mv-example', 'scenes/s1/shot.py')).toBe(false);
    expect(onRender).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith('scenes/s1/shot.py');
    expect(codeDraft('mv-example', 'scenes/s1/shot.py')).toEqual({ text: 'seed = 10\n', baseRevision: '2' });
    expect(screen.getByRole('alert')).toHaveTextContent(/Newer unsaved edits remain/);
  });

  it('stops Save and render and opens the conflicting file when saving a draft fails', async () => {
    setCodeDraft('mv-example', 'scenes/s1/shot.py', { text: 'seed = 9\n', baseRevision: '1' });
    calls.saveMusicVideoShotCodeFile.mockRejectedValueOnce(new Error('This file changed on disk'));
    const { onRender, onOpenFile } = show({ unsaved: ['scenes/s1/shot.py'] });

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save and render' })); });
    expect(onRender).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith('scenes/s1/shot.py');
    expect(screen.getByRole('alert')).toHaveTextContent('This file changed on disk');
  });

  it.each([
    [plain, {}, 'Version 1 is not drawn yet.'],
    [{ ...plain, videoHistoryId: 'filmed' }, {}, 'Version 1 is not drawn yet, so the shot still plays the clip it had.'],
    [drawn, {}, 'The new movie takes the place of Version 1\'s clip.'],
    [drawn, { s1: { v1: 'own' } }, 'The code changed after its clip was drawn. Render draws a new one in its place.'],
    [drawn, { s1: { v1: 'shared' } }, 'Files that all shots share changed after its clip was drawn. Render draws a new one in its place.'],
    [drawn, { s1: { other: 'own' }, s2: { v1: 'own' } }, 'The new movie takes the place of Version 1\'s clip.'],
  ])('says what Render does to the clip', (scene, changed, words) => {
    show({ scene, changed });
    expect(button()).toBeEnabled();
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('starts the command it shows and hands on the job', async () => {
    const { code, onRender } = show();
    await act(async () => { fireEvent.click(button()); });
    expect(onRender).toHaveBeenCalledWith(RUN);
    expect(code.hearJob).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
  });

  it('gives the reason of a refusal, with the way to local execution settings when this machine may not run code', async () => {
    const onRender = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('It needs Trusted local execution mode'), { code: 'MUSIC_VIDEO_CODE_EXECUTION' }))
      .mockRejectedValueOnce(Object.assign(new Error('Already shown'), { toasted: true }));
    show({ onRender });
    await act(async () => { fireEvent.click(button()); });
    expect(screen.getByRole('alert')).toHaveTextContent('It needs Trusted local execution mode');
    expect(screen.getByRole('link', { name: 'Local execution settings' })).toHaveAttribute('href', expect.stringContaining('#blender-execution'));
    await act(async () => { fireEvent.click(button()); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button()).toBeEnabled();
  });

  it('shows how far it is with the last line it printed, and can be canceled', async () => {
    show({ jobs: [job('done', { id: 'job-0' }), job('running', { progress: 0.25, line: '1/4', finishedAt: null })] });
    expect(screen.getByText('Drawing Version 1')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'How far the movie is' })).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByText('1/4')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Render' })).toBeNull();
    calls.cancelMusicVideoShotCodeRender.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(calls.cancelMusicVideoShotCodeRender).toHaveBeenCalledWith('mv-example', 'job-1', { silent: true });
    expect(toast.error).toHaveBeenCalledWith('offline');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(screen.getByRole('button', { name: 'Canceling…' })).toBeDisabled();
  });

  it('waits its turn behind another shot without a log to show yet', () => {
    show({ jobs: [job('queued', { startedAt: null, finishedAt: null })] });
    expect(screen.getByText('Waiting for its turn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /log/ })).toBeNull();
  });

  it('keeps the reason of a failure and what the command printed', async () => {
    show({ scene: drawn, jobs: [job('error', { error: 'The command ended with exit code 3' })] });
    expect(screen.getByRole('alert')).toHaveTextContent('The command ended with exit code 3');
    expect(button()).toBeEnabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show log' })); });
    expect(calls.getMusicVideoShotCodeLog).toHaveBeenCalledWith('mv-example', 'job-1', { silent: true });
    expect(screen.getByLabelText('Job log text')).toHaveTextContent('$ draw shot.mp4 1/4');
  });

  it('says how long the clip took, and nothing of the jobs of other versions and shots', () => {
    show({ scene: drawn, jobs: [job('done'), job('error', { id: 'job-2', version: 'a', error: 'not this one' }), job('running', { id: 'job-3', sceneId: 's2' })] });
    expect(screen.getByText(/^Drawn in/)).toHaveTextContent('Drawn in 42s');
    expect(screen.queryByText('not this one')).toBeNull();
    expect(button()).toBeEnabled();
  });
});
