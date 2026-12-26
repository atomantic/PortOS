import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ files: [] }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listMusicVideoShotCode: vi.fn(async () => ({ files: api.files })),
  getMusicVideoShotCodeFile: vi.fn(),
  saveMusicVideoShotCodeFile: vi.fn(),
  uploadMusicVideoShotCodeFile: vi.fn(async () => ({})),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { default: SceneCode } = await import('./SceneCode.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const file = (path, revision = '1') => ({ path, bytes: 12, mtime: '2026-01-01T00:00:00.000Z', revision });
const other = { sceneId: 's2', code: { files: ['engine/', 'scenes/s2/'], run: null, note: null } };
const code = { files: ['scenes/s1/', 'engine/', 'gone.py'], run: 'python scenes/s1/shot.py', note: null };

// The page keeps the edited shot; a save answers like the server, field by field.
function Shot({ start, saveShot }) {
  const [scene, setScene] = useState(start);
  return (
    <SceneCode project={{ id: 'mv-example', scenes: [scene, other] }} scene={scene} shotName="Verse 1" fieldId={(name) => `field-${name}`}
      onEditLocal={(_id, patch) => setScene((current) => ({ ...current, ...patch }))} saveShot={saveShot} />
  );
}
const open = (scene, saveShot = vi.fn(async () => true)) => {
  window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  render(<MemoryRouter initialEntries={['/music-video/mv-example/board?shots=fix']}><Shot start={{ sceneId: 's1', ...scene }} saveShot={saveShot} /></MemoryRouter>);
  return saveShot;
};

beforeEach(() => {
  vi.clearAllMocks();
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
    const run = screen.getByLabelText('How to run it, from the code folder');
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
