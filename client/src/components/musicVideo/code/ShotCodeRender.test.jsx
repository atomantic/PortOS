import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { shotCodeVersions } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  cancelMusicVideoShotCodeRender: vi.fn(async () => ({ ok: true })),
  getMusicVideoShotCodeLog: vi.fn(async () => '$ draw shot.mp4\n1/4\n'),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { default: ShotCodeRender } = await import('./ShotCodeRender.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const RUN = 'draw {out}';
const plain = { sceneId: 's1', code: { files: ['scenes/s1/'], run: RUN, note: null } };
const drawn = { ...plain, videoHistoryId: 'clip', codeClip: true, takes: [{ takeId: 't1', kind: 'video', assetId: 'clip', status: 'candidate', code: { version: 'v1' } }] };
const job = (status, more = {}) => ({ id: 'job-1', sceneId: 's1', version: 'v1', status, progress: null, line: null, error: null, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:42.000Z', ...more });

function show({ scene = plain, jobs = [], changed = {}, incomplete = false, unsaved = [], onRender = vi.fn(async () => ({ job: job('queued') })) } = {}) {
  const code = { projectId: 'mv-example', jobs, changed, hearJob: vi.fn() };
  render(<MemoryRouter><ShotCodeRender code={code} scene={scene} version={shotCodeVersions(scene.code)[0]} incomplete={incomplete} unsaved={unsaved} onRender={onRender} /></MemoryRouter>);
  return { code, onRender };
}
const button = () => screen.getByRole('button', { name: 'Render' });

beforeEach(() => vi.clearAllMocks());

describe('drawing a shot from its code', () => {
  it.each([
    ['there is no command', { scene: { ...plain, code: { ...plain.code, run: null } } }, 'Say above how to run the code first.'],
    ['the command does not name the movie', { scene: { ...plain, code: { ...plain.code, run: 'draw' } } }, 'Write {out} above, where the command names its movie.'],
    ['files are missing here', { incomplete: true }, 'Some of its files are not on this machine.'],
    ['a file it reads has unsaved edits', { unsaved: ['scenes/s1/shot.py', 'engine/ink.py'] }, 'Save or discard your changes in shot.py and 1 more first.'],
  ])('waits while %s, and says so', (_case, props, reason) => {
    show(props);
    expect(button()).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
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

  it('gives the reason of a refusal, with the way to the setup when this machine may not run code', async () => {
    const onRender = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('It needs the Trusted local mode'), { code: 'MUSIC_VIDEO_CODE_EXECUTION' }))
      .mockRejectedValueOnce(Object.assign(new Error('Already shown'), { toasted: true }));
    show({ onRender });
    await act(async () => { fireEvent.click(button()); });
    expect(screen.getByRole('alert')).toHaveTextContent('It needs the Trusted local mode');
    expect(screen.getByRole('link', { name: 'Open the setup' })).toHaveAttribute('href', expect.stringContaining('#blender-execution'));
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
