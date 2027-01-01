import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { clearCodeLocation, requestCodeLocation } from '../code/codeDrafts.js';

const api = vi.hoisted(() => ({ files: [], jobs: undefined, handlers: new Map() }));
vi.mock('../../../services/socket', () => ({ default: { on: (event, handler) => api.handlers.set(event, handler), off: (event) => api.handlers.delete(event) } }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listMusicVideoShotCode: vi.fn(async () => ({ files: api.files, jobs: api.jobs })),
  getMusicVideoShotCodeFile: vi.fn(),
  saveMusicVideoShotCodeFile: vi.fn(),
  uploadMusicVideoShotCodeFile: vi.fn(async () => ({})),
  deleteMusicVideoShotCode: vi.fn(async () => ({})),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
const shotCodeSpies = vi.hoisted(() => ({}));
vi.mock('../../../../../server/lib/musicVideo/musicVideoShotCode.js', async (importOriginal) => {
  const actual = await importOriginal();
  shotCodeSpies.indexShotCodeFiles = vi.fn((files) => actual.indexShotCodeFiles(files));
  shotCodeSpies.resolveShotCode = vi.fn((c, files) => actual.resolveShotCode(c, files));
  shotCodeSpies.shotCodeUses = vi.fn((scenes, files) => actual.shotCodeUses(scenes, files));
  shotCodeSpies.sharedShotCodeFiles = vi.fn((files, uses) => actual.sharedShotCodeFiles(files, uses));
  shotCodeSpies.shotCodeFiles = vi.fn((c, files) => actual.shotCodeFiles(c, files));
  return {
    ...actual,
    indexShotCodeFiles: shotCodeSpies.indexShotCodeFiles,
    resolveShotCode: shotCodeSpies.resolveShotCode,
    shotCodeUses: shotCodeSpies.shotCodeUses,
    sharedShotCodeFiles: shotCodeSpies.sharedShotCodeFiles,
    shotCodeFiles: shotCodeSpies.shotCodeFiles,
  };
});

const { default: SceneCode } = await import('./SceneCode.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const file = (path, revision = '1') => ({ path, bytes: 12, mtime: '2026-01-01T00:00:00.000Z', revision });
const other = { sceneId: 's2', code: { files: ['engine/', 'scenes/s2/'], run: null, note: null } };
const code = { files: ['scenes/s1/', 'engine/', 'gone.py'], run: 'python scenes/s1/shot.py', note: null };

// The page keeps the edited shot; a save answers like the server, field by field, and `actions(save)` puts its answer on the page.
function Shot({ start, saveShot, actions }) {
  const [scene, setScene] = useState(start);
  const [given] = useState(() => actions?.((patch) => { setScene((current) => ({ ...current, ...patch })); return { scene: { ...start, ...patch } }; }));
  return (
    <SceneCode project={{ id: 'mv-example', scenes: [scene, other] }} scene={scene} shotName="Verse 1" fieldId={(name) => `field-${name}`}
      onEditLocal={(_id, patch) => setScene((current) => ({ ...current, ...patch }))} saveShot={saveShot} actions={given} />
  );
}
const open = (scene, saveShot = vi.fn(async () => true), actions = undefined) => {
  window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  render(<MemoryRouter initialEntries={['/music-video/mv-example/board?shots=fix']}><Shot start={{ sceneId: 's1', ...scene }} saveShot={saveShot} actions={actions} /></MemoryRouter>);
  return saveShot;
};

beforeEach(() => {
  vi.clearAllMocks();
  clearCodeLocation('mv-example');
  api.jobs = undefined;
  api.files = ['engine/draw.py', 'notes.md', 'scenes/s1/data.npz', 'scenes/s1/shot.py', 'scenes/s2/shot.py'].map((path) => file(path));
});

describe('the code of a shot', () => {
  it('shows its folders and files, what is missing here, and how much the shots share', async () => {
    open({ code });
    const own = await screen.findByRole('button', { name: /^scenes\/s1\/.*2 files/ });
    expect(screen.getByRole('button', { name: /^engine\/.*1 file/ })).toBeInTheDocument();
    expect(screen.getByText('gone.py').parentElement).toHaveTextContent('Not on this machine: gone.py');
    expect(screen.getByText(/1 file is shared by all shots/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All code of this project' })).toHaveAttribute('href', '/music-video/mv-example/board?shots=fix&mvPanel=code');
    expect(screen.getByRole('link', { name: 'Review this code' })).toHaveAttribute('href', '/music-video/mv-example/board?shots=fix&review=s1');
    fireEvent.click(own);
    expect(screen.getByRole('button', { name: /^shot\.py/ })).toBeInTheDocument();
  });

  it('reads a file in place and saves an edit against the version it opened', async () => {
    calls.getMusicVideoShotCodeFile.mockImplementation(async (_id, path) => ({ ...file(path), content: 'seed = 1\n', unreadable: null }));
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file('scenes/s1/shot.py', '2') });
    open({ code });
    fireEvent.click(await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ }));
    fireEvent.click(screen.getByRole('button', { name: /^shot\.py/ }));
    const editor = await screen.findByRole('textbox', { name: 'scenes/s1/shot.py' });
    fireEvent.change(editor, { target: { value: 'seed = 7\n' } });
    expect(screen.getByText('unsaved')).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(editor, { key: 's', metaKey: true }); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: 'scenes/s1/shot.py', content: 'seed = 7\n', baseRevision: '1' }, { silent: true });
    await waitFor(() => expect(screen.queryByText('unsaved')).toBeNull());
  });

  it('keeps typed text when the file changed on this machine, and replaces that version only on a second save', async () => {
    let now = { ...file('scenes/s1/shot.py', '1'), content: 'old', unreadable: null };
    calls.getMusicVideoShotCodeFile.mockImplementation(async () => now);
    calls.saveMusicVideoShotCodeFile
      .mockRejectedValueOnce(Object.assign(new Error('This file changed after you opened it'), { code: 'MUSIC_VIDEO_CODE_CHANGED' }))
      .mockResolvedValueOnce({ file: file('scenes/s1/shot.py', '3') });
    open({ code });
    fireEvent.click(await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ }));
    fireEvent.click(screen.getByRole('button', { name: /^shot\.py/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'scenes/s1/shot.py' }), { target: { value: 'mine' } });
    now = { ...now, revision: '2', content: 'from an agent' };
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This file changed while you were editing it');
    expect(screen.getByRole('textbox', { name: 'scenes/s1/shot.py' })).toHaveValue('mine');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.saveMusicVideoShotCodeFile).toHaveBeenLastCalledWith('mv-example', { path: 'scenes/s1/shot.py', content: 'mine', baseRevision: '2' }, { silent: true }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('offers a download for a file that is not text', async () => {
    calls.getMusicVideoShotCodeFile.mockResolvedValue({ ...file('scenes/s1/data.npz'), content: null, unreadable: 'binary' });
    open({ code });
    fireEvent.click(await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ }));
    fireEvent.click(screen.getByRole('button', { name: /^data\.npz/ }));
    expect(await screen.findByText(/not a text file/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Download/ })).toHaveAttribute('href', '/api/music-video/mv-example/shot-code/download?path=scenes%2Fs1%2Fdata.npz');
  });

  it('saves only what changed: a file taken off the shot, the commands, the note', async () => {
    const saveShot = open({ code });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove gone.py from this shot' }));
    expect(saveShot).toHaveBeenLastCalledWith('s1', { code: { files: ['scenes/s1/', 'engine/'] } });
    const run = screen.getByLabelText('How to run it');
    fireEvent.change(run, { target: { value: ' python scenes/s1/shot.py --fast ' } });
    expect(saveShot).toHaveBeenCalledTimes(1);
    fireEvent.blur(run);
    expect(saveShot).toHaveBeenLastCalledWith('s1', { code: { run: 'python scenes/s1/shot.py --fast' } });
    fireEvent.focus(run);
    fireEvent.blur(run);
    expect(saveShot).toHaveBeenCalledTimes(2);
  });

  it('takes a folder the project already has, with or without its closing slash', async () => {
    const saveShot = open({ code });
    fireEvent.click(await screen.findByRole('button', { name: 'From the project' }));
    const field = screen.getByLabelText('File or folder of this project');
    fireEvent.change(field, { target: { value: 'nothing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
    expect(toast.error).toHaveBeenCalledWith('The project has no code file or folder called nothing');
    expect(saveShot).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'scenes/s2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
    expect(saveShot).toHaveBeenLastCalledWith('s1', { code: { files: [...code.files, 'scenes/s2/'] } });
  });

  it('asks nothing of the server until a shot without code gets some, then puts the files in a folder of its own', async () => {
    api.files = [file('shots/verse-1/another-shot.py')];
    const saveShot = open({});
    expect(calls.listMusicVideoShotCode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Code/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add code' }));
    await waitFor(() => expect(screen.getByLabelText('Add folder')).toBeEnabled());
    const picked = [['walk/shot.py', 'shot.py'], ['walk/lib/ink.py', 'ink.py'], ['walk/.git/HEAD', 'HEAD']].map(([relative, name]) => {
      const entry = new File(['x'], name);
      Object.defineProperty(entry, 'webkitRelativePath', { value: relative });
      return entry;
    });
    await act(async () => { fireEvent.change(screen.getByLabelText('Add folder'), { target: { files: picked } }); });
    expect(calls.uploadMusicVideoShotCodeFile.mock.calls.map(([id, { path }]) => [id, path])).toEqual([['mv-example', 'shots/verse-1-2/shot.py'], ['mv-example', 'shots/verse-1-2/lib/ink.py']]);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Added 2 files\. 1 left out/));
    expect(saveShot).toHaveBeenLastCalledWith('s1', { code: { files: ['shots/verse-1-2/'] } });
  });

  it('adds to the folder only this shot names, and not to one it shares', async () => {
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file('scenes/s1/wide.py') });
    open({ code: { ...code, files: ['engine/', 'scenes/s1/'] } });
    await screen.findByRole('button', { name: /^scenes\/s1\// });
    fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    fireEvent.change(screen.getByLabelText('Name of the new file'), { target: { value: 'wide.py' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: 'scenes/s1/wide.py', content: '', baseRevision: null }, { silent: true });
    expect(within(screen.getByTestId('shot-group-code')).queryByLabelText('Name of the new file')).toBeNull();
  });
});

describe('the versions of a shot\'s code', () => {
  const first = { files: ['scenes/s1/'], run: 'python scenes/s1/shot.py {out}', note: null };
  const fork = { ...first, files: ['shot-versions/a/'], version: { id: 'a', number: 2, from: 'v1' } };
  const forked = { code: { ...fork, versions: [first] } };
  const copy = 'shot-versions/a/scenes/s1/shot.py';

  it('takes unsaved edits and the open file along into a fork', async () => {
    calls.getMusicVideoShotCodeFile.mockImplementation(async (_id, path) => ({ ...file(path, path === copy ? 'c' : '1'), content: 'seed = 1\n', unreadable: null }));
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file(copy, 'd') });
    open({ code: first }, undefined, (save) => ({ fork: vi.fn(async () => { api.files = [...api.files, file(copy, 'c')]; return save(forked); }) }));
    fireEvent.click(await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ }));
    fireEvent.click(screen.getByRole('button', { name: /^shot\.py/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'scenes/s1/shot.py' }), { target: { value: 'seed = 7\n' } });
    expect(screen.getByRole('button', { name: 'Save and render' })).toBeEnabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fork Version 1' })); });

    expect(await screen.findByRole('textbox', { name: copy })).toHaveValue('seed = 7\n');
    expect(screen.queryByText(/This file changed while you were editing it/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: copy, content: 'seed = 7\n', baseRevision: 'c' }, { silent: true }));
    // Nothing unsaved is left behind in the project's file.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render' })).toBeEnabled());
  });

  it('keeps the page as it was when a fork is refused, and gives the reason once', async () => {
    const fail = vi.fn().mockRejectedValueOnce(new Error('A shot can keep 40 versions of its code')).mockRejectedValueOnce(Object.assign(new Error('Shown already'), { toasted: true }));
    open({ code: first }, undefined, () => ({ fork: fail }));
    const button = await screen.findByRole('button', { name: 'Fork Version 1' });
    await act(async () => { fireEvent.click(button); });
    await act(async () => { fireEvent.click(button); });
    expect(toast.error.mock.calls).toEqual([['A shot can keep 40 versions of its code']]);
    expect(button).toBeEnabled();
  });

  it('adds new files and copies of the project\'s files to a fork, and shows its files under their own names', async () => {
    api.files = [...api.files, file(copy)];
    const copyInto = vi.fn(async () => ({ copied: ['shot-versions/a/engine/draw.py'] }));
    const saveShot = open(forked, undefined, () => ({ copy: copyInto }));
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file('shot-versions/a/scenes/s1/wide.py') });
    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2.*1 file/ }));
    expect(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove shot-versions/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    fireEvent.change(screen.getByLabelText('Name of the new file'), { target: { value: 'wide.py' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: 'shot-versions/a/scenes/s1/wide.py', content: '', baseRevision: null }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'From the project' }));
    fireEvent.change(screen.getByLabelText('File or folder of this project'), { target: { value: 'engine' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy it' })); });
    expect(copyInto).toHaveBeenCalledWith('s1', 'a', 'engine/');
    expect(toast.success).toHaveBeenLastCalledWith('Copied 1 file into Version 2');
    expect(saveShot).not.toHaveBeenCalled();
  });

  it('goes back to the project\'s file by deleting the copy, after a question', async () => {
    api.files = [...api.files, file(copy)];
    calls.getMusicVideoShotCodeFile.mockResolvedValue({ ...file(copy), content: 'x', unreadable: null });
    const saveShot = open(forked);
    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use the project\'s file' }));
    const question = within(screen.getByRole('group', { name: 'Delete Version 2\'s copy of shot.py?' }));
    expect(calls.deleteMusicVideoShotCode).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(question.getByRole('button', { name: 'Delete' })); });
    expect(calls.deleteMusicVideoShotCode).toHaveBeenCalledWith('mv-example', copy, { silent: true });
    // It was the last one, so only the project's file is left to name.
    expect(saveShot).toHaveBeenLastCalledWith('s1', { code: { files: ['scenes/s1/shot.py'] } });
  });

  it('follows a render from the press to its end, even when the list of files is older', async () => {
    const run = vi.fn(async () => ({ job: { id: 'job-1', sceneId: 's1', version: 'v1', status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' } }));
    open({ code: { ...first, files: ['scenes/s1/shot.py'] } }, undefined, () => ({ render: run }));
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Render' })); });
    expect(run).toHaveBeenCalledWith('mv-example', 's1', first.run);
    expect(screen.getByText('Waiting for its turn')).toBeInTheDocument();
    const push = (projectId, change) => act(async () => api.handlers.get('music-video:shot-code-render')({
      projectId, job: { id: 'job-1', sceneId: 's1', version: 'v1', queuedAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:01.000Z', ...change },
    }));
    await push('mv-example', { status: 'running', progress: 0.5, line: '2/4' });
    expect(screen.getByText('Drawing Version 1')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    await push('mv-other', { status: 'error', error: 'of another project' });
    expect(screen.queryByText('of another project')).toBeNull();
    await push('mv-example', { status: 'done', progress: 1, finishedAt: '2026-01-01T00:00:05.000Z' });
    expect(screen.getByText(/^Drawn in/)).toHaveTextContent('Drawn in 4s');
    expect(screen.getByRole('button', { name: 'Render' })).toBeEnabled();
  });

  it('guards version switches with unsaved drafts and disarms beforeunload after saving or discarding', async () => {
    api.files = [...api.files, file(copy)];
    calls.getMusicVideoShotCodeFile.mockImplementation(async (_id, path) => ({ ...file(path), content: 'seed = 1\n', unreadable: null }));
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file(copy, '2') });
    const removeListenerSpy = vi.spyOn(window, 'removeEventListener');
    const switchToMock = vi.fn(async () => ({ scene: { sceneId: 's1', code: first } }));
    open(forked, undefined, (save) => ({ switchTo: vi.fn(async (sceneId, id) => { await switchToMock(sceneId, id); return save({ code: first }); }) }));

    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: copy }), { target: { value: 'seed = 9\n' } });

    // Clicking Use Version 1 shows confirmation instead of switching immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Use Version 1' }));
    expect(switchToMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Version 2 has unsaved changes in shot\.py/)).toBeInTheDocument();

    // Cancel keeps editing on Version 2.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/Version 2 has unsaved changes/)).toBeNull();
    expect(switchToMock).not.toHaveBeenCalled();

    // Discard and switch clears the draft, disarms beforeunload, and switches.
    fireEvent.click(screen.getByRole('button', { name: 'Use Version 1' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' })); });
    expect(switchToMock).toHaveBeenCalledWith('s1', 'v1');
    expect(removeListenerSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    removeListenerSpy.mockRestore();
  });

  it('saves unsaved drafts before switching when Save and switch is chosen', async () => {
    api.files = [...api.files, file(copy)];
    calls.getMusicVideoShotCodeFile.mockImplementation(async (_id, path) => ({ ...file(path), content: 'seed = 1\n', unreadable: null }));
    calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: file(copy, '2') });
    const switchToMock = vi.fn(async () => ({ scene: { sceneId: 's1', code: first } }));
    open(forked, undefined, (save) => ({ switchTo: vi.fn(async (sceneId, id) => { await switchToMock(sceneId, id); return save({ code: first }); }) }));

    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: copy }), { target: { value: 'seed = 11\n' } });

    fireEvent.click(screen.getByRole('button', { name: 'Use Version 1' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save and switch' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith('mv-example', { path: copy, content: 'seed = 11\n', baseRevision: '1' }, { silent: true });
    expect(switchToMock).toHaveBeenCalledWith('s1', 'v1');
  });

  it('locks the editor and preserves/rebases concurrent edits during a delayed Save and render', async () => {
    let serverFile = { ...file('scenes/s1/shot.py', '1'), content: 'seed = 1\n', unreadable: null };
    calls.getMusicVideoShotCodeFile.mockImplementation(async () => serverFile);
    let resolveFirstSave;
    calls.saveMusicVideoShotCodeFile
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstSave = resolve; }))
      .mockResolvedValueOnce({ file: file('scenes/s1/shot.py', '3') });
    const renderMock = vi.fn(async () => ({ job: { id: 'job-1', sceneId: 's1', version: 'v1', status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' } }));
    open({ code: first }, undefined, () => ({ render: renderMock }));

    fireEvent.click(await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ }));
    fireEvent.click(screen.getByRole('button', { name: /^shot\.py/ }));
    const editor = await screen.findByRole('textbox', { name: 'scenes/s1/shot.py' });
    fireEvent.change(editor, { target: { value: 'seed = 2\n' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save and render' }));
    expect(editor).toBeDisabled();

    // Concurrent edit B arrives before the save of A resolves.
    fireEvent.change(editor, { target: { value: 'seed = 3\n' } });
    serverFile = { ...file('scenes/s1/shot.py', '2'), content: 'seed = 2\n', unreadable: null };
    api.files = api.files.map((entry) => (entry.path === 'scenes/s1/shot.py' ? file('scenes/s1/shot.py', '2') : entry));
    await act(async () => {
      resolveFirstSave({ file: file('scenes/s1/shot.py', '2') });
    });

    expect(renderMock).not.toHaveBeenCalled();
    expect(editor).toBeEnabled();
    expect(editor).toHaveValue('seed = 3\n');
    expect(screen.queryByText(/This file changed while you were editing it/)).toBeNull();

    // A second Save and render saves the rebased edit B against revision 2 and launches the render.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save and render' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenLastCalledWith('mv-example', { path: 'scenes/s1/shot.py', content: 'seed = 3\n', baseRevision: '2' }, { silent: true });
    expect(renderMock).toHaveBeenCalledWith('mv-example', 's1', first.run);
  });

  it('locks the editor and aborts version switch when concurrent edits arrive during a delayed Save and switch', async () => {
    let serverFile = { ...file(copy, '1'), content: 'seed = 1\n', unreadable: null };
    api.files = [...api.files, file(copy, '1')];
    calls.getMusicVideoShotCodeFile.mockImplementation(async () => serverFile);
    let resolveFirstSave;
    calls.saveMusicVideoShotCodeFile
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstSave = resolve; }))
      .mockResolvedValueOnce({ file: file(copy, '3') });
    const switchToMock = vi.fn(async () => ({ scene: { sceneId: 's1', code: first } }));
    open(forked, undefined, (save) => ({ switchTo: vi.fn(async (sceneId, id) => { await switchToMock(sceneId, id); return save({ code: first }); }) }));

    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ }));
    const editor = await screen.findByRole('textbox', { name: copy });
    fireEvent.change(editor, { target: { value: 'seed = 11\n' } });

    fireEvent.click(screen.getByRole('button', { name: 'Use Version 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));
    expect(editor).toBeDisabled();

    // Concurrent edit B arrives before the save of A resolves.
    fireEvent.change(editor, { target: { value: 'seed = 12\n' } });
    serverFile = { ...file(copy, '2'), content: 'seed = 11\n', unreadable: null };
    api.files = api.files.map((entry) => (entry.path === copy ? file(copy, '2') : entry));
    await act(async () => {
      resolveFirstSave({ file: file(copy, '2') });
    });

    expect(switchToMock).not.toHaveBeenCalled();
    expect(editor).toBeEnabled();
    expect(editor).toHaveValue('seed = 12\n');
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Newer unsaved edits remain/));
    expect(screen.queryByText(/This file changed while you were editing it/)).toBeNull();

    // Saving again saves the rebased edit B against revision 2 and switches versions cleanly.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save and switch' })); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenLastCalledWith('mv-example', { path: copy, content: 'seed = 12\n', baseRevision: '2' }, { silent: true });
    expect(switchToMock).toHaveBeenCalledWith('s1', 'v1');
  });

  it('creates a runnable starter script and pre-fills the {out} command automatically', async () => {
    api.files = [];
    calls.saveMusicVideoShotCodeFile.mockImplementation(async (_id, { path }) => {
      api.files = [file(path)];
      return { file: file(path) };
    });
    const saveShot = open({});
    fireEvent.click(screen.getByRole('button', { name: /Code/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add code' }));
    const starterButton = await screen.findByRole('button', { name: 'Starter script' });
    await waitFor(() => expect(starterButton).toBeEnabled());
    await act(async () => { fireEvent.click(starterButton); });

    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith(
      'mv-example',
      expect.objectContaining({ path: 'shots/verse-1/shot.py', baseRevision: null, content: expect.stringContaining('ffmpeg') }),
      { silent: true },
    );
    expect(saveShot).toHaveBeenLastCalledWith('s1', {
      code: { files: ['shots/verse-1/'], run: 'python shots/verse-1/shot.py {out} {start} {end}' },
    });
    expect(screen.getByLabelText('How to run it')).toHaveValue('python shots/verse-1/shot.py {out} {start} {end}');
  });

  it('opens a cited file and selects the cited line when navigated from a code review finding', async () => {
    calls.getMusicVideoShotCodeFile.mockImplementation(async (_id, path) => ({
      ...file(path), content: 'line1\nseed = 1\nline3', unreadable: null,
    }));
    open({ code });
    await screen.findByRole('button', { name: /^scenes\/s1\/.*files/ });

    act(() => { requestCodeLocation('mv-example', 'scenes/s1/shot.py', 2); });
    const editor = await screen.findByRole('textbox', { name: 'scenes/s1/shot.py' });
    // The jump runs in an effect after the textbox mounts, so `findByRole` can return before it.
    await waitFor(() => expect(editor.selectionStart).toBe(6));
    expect(editor.selectionEnd).toBe(14);
  });

  it('memoizes shot-code lookups when local UI state toggles and updates when references change', async () => {
    api.files = [...api.files, file(copy)];
    calls.getMusicVideoShotCodeFile.mockResolvedValue({ ...file(copy), content: 'x', unreadable: null });
    open(forked);
    fireEvent.click(await screen.findByRole('button', { name: /^Files of Version 2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^scenes\/s1\/shot\.py/ }));
    await screen.findByRole('button', { name: 'Use the project\'s file' });

    shotCodeSpies.indexShotCodeFiles.mockClear();
    shotCodeSpies.resolveShotCode.mockClear();
    shotCodeSpies.shotCodeUses.mockClear();
    shotCodeSpies.sharedShotCodeFiles.mockClear();
    shotCodeSpies.shotCodeFiles.mockClear();

    // Toggling `picking` and `removing` local UI state must not rescan project files.
    fireEvent.click(screen.getByRole('button', { name: 'From the project' }));
    expect(screen.getByLabelText('File or folder of this project')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'From the project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use the project\'s file' }));
    expect(screen.getByRole('group', { name: 'Delete Version 2\'s copy of shot.py?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(shotCodeSpies.indexShotCodeFiles).not.toHaveBeenCalled();
    expect(shotCodeSpies.resolveShotCode).not.toHaveBeenCalled();
    expect(shotCodeSpies.shotCodeUses).not.toHaveBeenCalled();
    expect(shotCodeSpies.sharedShotCodeFiles).not.toHaveBeenCalled();
    expect(shotCodeSpies.shotCodeFiles).not.toHaveBeenCalled();
  });
});
