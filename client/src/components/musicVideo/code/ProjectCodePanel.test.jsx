import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ files: [], truncated: false }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listMusicVideoShotCode: vi.fn(async () => ({ files: api.files, truncated: api.truncated })),
  getMusicVideoShotCodeFile: vi.fn(async (_id, path) => ({ path, bytes: 4, revision: '1', content: 'text', unreadable: null })),
  uploadMusicVideoShotCodeFile: vi.fn(async () => ({})),
  deleteMusicVideoShotCode: vi.fn(async () => ({})),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const shotCodeSpies = vi.hoisted(() => ({}));
vi.mock('../../../../../server/lib/musicVideo/musicVideoShotCode.js', async (importOriginal) => {
  const actual = await importOriginal();
  shotCodeSpies.shotCodeUses = vi.fn((scenes, files) => actual.shotCodeUses(scenes, files));
  return { ...actual, shotCodeUses: shotCodeSpies.shotCodeUses };
});

const { default: ProjectCodePanel } = await import('./ProjectCodePanel.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const shot = (sceneId, startSec, files) => ({ sceneId, order: startSec, startSec, endSec: startSec + 1, label: `Shot ${startSec + 1}`, code: files && { files, run: null, note: null } });
const project = { id: 'mv-example', scenes: [shot('b', 1, ['scenes/fall/', 'engine/ink.py']), shot('a', 0, ['scenes/fall/shot.py']), shot('c', 2, null)] };

beforeEach(() => {
  vi.clearAllMocks();
  api.truncated = false;
  api.files = ['engine/ink.py', 'engine/water.py', 'scenes/fall/shot.py'].map((path) => ({ path, bytes: 4, revision: '1' }));
});

const pickedFolder = (folder, names) => names.map((name) => Object.defineProperty(new File(['x'], name), 'webkitRelativePath', { value: `${folder}/${name}` }));
const addFolder = async (files) => {
  await waitFor(() => expect(screen.getByLabelText('Add folder')).toBeEnabled());
  await act(async () => { fireEvent.change(screen.getByLabelText('Add folder'), { target: { files } }); });
};
const uploads = () => calls.uploadMusicVideoShotCodeFile.mock.calls.map(([, { path, baseRevision }]) => [path, baseRevision]);
const open = (shown = project) => render(<MemoryRouter initialEntries={['/music-video/mv-example/board?mvPanel=code']}><ProjectCodePanel project={shown} /></MemoryRouter>);

describe('the code of a project', () => {
  it('groups the files by folder and says which shots use them, in play order, or that all do', async () => {
    open();
    expect(await screen.findByRole('button', { name: /^ink\.py.*Shot 2/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^water\.py.*all shots/ })).toBeInTheDocument();
    expect(screen.getByText(/3 files · 12 B/)).toBeInTheDocument();
    expect(screen.getByText(/Stored in this project's local code folder/)).toBeInTheDocument();
    expect(screen.queryByText(/data\/music-video\/mv-example\/code/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy folder path' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review all code' })).toHaveAttribute('href', '/music-video/mv-example/board?mvPanel=code&review=code');
    const fall = screen.getByRole('button', { name: 'scenes/fall/' });
    fireEvent.click(fall);
    expect(fall).toHaveTextContent('1 file · 4 B · Shot 1, Shot 2');
  });

  it('wraps the long lines of notes and keeps each line of code on one line', async () => {
    api.files = [...api.files, { path: 'NOTES.md', bytes: 4, revision: '1' }];
    open();
    fireEvent.click(await screen.findByRole('button', { name: /^NOTES\.md/ }));
    expect(await screen.findByRole('textbox', { name: 'NOTES.md' })).toHaveAttribute('wrap', 'soft');
    fireEvent.click(screen.getByRole('button', { name: /^ink\.py/ }));
    expect(await screen.findByRole('textbox', { name: 'engine/ink.py' })).toHaveAttribute('wrap', 'off');
  });

  it('deletes a file or a folder only after a question that names the shots using it', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: /^ink\.py/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.getByText('Delete engine/ink.py? Used by Shot 2.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls.deleteMusicVideoShotCode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete the folder scenes/fall/' }));
    expect(screen.getByText('Delete scenes/fall/ with 1 file? Used by Shot 1, Shot 2.')).toBeInTheDocument();
    api.files = api.files.slice(0, 2);
    calls.deleteMusicVideoShotCode.mockResolvedValueOnce({ keptUnlisted: true });
    await act(async () => { fireEvent.click(within(screen.getByLabelText('Confirm deleting scenes/fall/')).getByRole('button', { name: 'Delete' })); });
    expect(calls.deleteMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 'scenes/fall/', { silent: true });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'scenes/fall/' })).toBeNull());
    expect(toast.info).toHaveBeenCalledWith('Hidden files or caches remain in the project\'s local code folder (scenes/fall/).');
  });

  it('lists what a version keeps as one entry under its name, which only its shot deletes, and what no shot has left', async () => {
    const copies = ['shot-versions/fall-v2-1a2b/scenes/fall/shot.py', 'shot-versions/fall-v2-1a2b/engine/ink.py'];
    api.files = [...api.files, ...[...copies, 'shot-versions/gone-v3-9f9f/scenes/fall/shot.py'].map((path) => ({ path, bytes: 4, revision: '1' }))];
    const forked = { ...project, scenes: project.scenes.map((scene) => (scene.sceneId !== 'a' ? scene
      : { ...scene, code: { ...scene.code, versions: [{ files: ['shot-versions/fall-v2-1a2b/'], run: null, note: null, version: { id: 'fall-v2-1a2b', number: 2, from: 'v1' } }] } })) };
    open(forked);
    const version = (await screen.findByRole('button', { name: /^Version 2 of Shot 1/ })).closest('div').parentElement;
    // Under the paths of the project files they stand in for.
    expect(within(version).getByRole('button', { name: /^scenes\/fall\/shot\.py/ })).toBeInTheDocument();
    expect(within(version).getByRole('button', { name: /^engine\/ink\.py/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete the folder shot-versions/fall-v2-1a2b/' })).toBeNull();
    // A copy is not shared by all shots, also when the shot it was made for is gone.
    const left = screen.getByRole('button', { name: 'shot-versions/gone-v3-9f9f/' });
    expect(within(left.closest('div').parentElement).getByRole('button', { name: /^scenes\/fall\/shot\.py.*no shot/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete the folder shot-versions/gone-v3-9f9f/' })).toBeInTheDocument();
  });

  it('asks before it replaces files the project has, and otherwise adds only the new ones', async () => {
    open();
    const picked = pickedFolder('engine', ['Ink.py', 'light.py', 'water.py']);
    await addFolder(picked);
    const question = screen.getByRole('group', { name: 'Files the project already has' });
    expect(question).toHaveTextContent('The project already has 2 of these files, such as engine/ink.py. Replace them?');
    expect(screen.getByLabelText('Add folder')).toBeDisabled();
    expect(uploads()).toEqual([]);
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: 'Keep' })); });
    expect(uploads()).toEqual([['engine/light.py', null]]);

    calls.uploadMusicVideoShotCodeFile.mockClear();
    await addFolder(picked);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace' })); });
    // Under the name the file has, for the version the question was about.
    expect(uploads()).toEqual([['engine/ink.py', '1'], ['engine/light.py', null], ['engine/water.py', '1']]);
    expect(screen.queryByRole('group', { name: 'Files the project already has' })).toBeNull();
  });

  it('adds nothing when a folder would not fit, and says when not every file is listed', async () => {
    api.truncated = true;
    open();
    expect(await screen.findByText(/more than 4,000 code files/)).toBeInTheDocument();
    await addFolder(pickedFolder('frames', Array.from({ length: 3998 }, (_, n) => `${n}.png`)));
    expect(uploads()).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith('Nothing was added: a project can keep 4,000 code files. It has 3, and you picked 3,998 new ones.');
  });

  it('keeps the name of an added folder, stops at the first upload that fails, and says how far it got', async () => {
    open();
    calls.uploadMusicVideoShotCodeFile.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('disk full'));
    await addFolder(pickedFolder('tools', ['a.py', 'b.py', 'c.py']));
    expect(uploads()).toEqual([['tools/a.py', null], ['tools/b.py', null]]);
    expect(toast.error).toHaveBeenCalledWith('Could not add tools/b.py: disk full. 1 of 3 are in.');
  });

  it('finds files by name or by the shot that uses them once there are many', async () => {
    api.files = [...api.files, ...Array.from({ length: 30 }, (_, i) => ({ path: `data/part-${i}.json`, bytes: 1, revision: '1' }))];
    open();
    const search = await screen.findByLabelText('Find a file or a shot');
    expect(screen.queryByRole('button', { name: /^ink\.py/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'shot 2' } });
    expect(screen.getByRole('button', { name: /^ink\.py/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^shot\.py/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^water\.py/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'nowhere' } });
    expect(screen.getByRole('status')).toHaveTextContent('No file or shot matches.');
  });

  it('says that the list could not be read instead of showing an empty project', async () => {
    calls.listMusicVideoShotCode.mockRejectedValueOnce(new Error('offline'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the code files');
    expect(screen.queryByText('No code yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^ink\.py/ })).toBeInTheDocument();
  });

  it('memoizes shotCodeUses across search keystrokes and recomputes when project.scenes changes', async () => {
    api.files = [...api.files, ...Array.from({ length: 30 }, (_, i) => ({ path: `data/part-${i}.json`, bytes: 1, revision: '1' }))];
    const view = open();
    const search = await screen.findByLabelText('Find a file or a shot');
    shotCodeSpies.shotCodeUses.mockClear();

    fireEvent.change(search, { target: { value: 's' } });
    fireEvent.change(search, { target: { value: 'sh' } });
    fireEvent.change(search, { target: { value: 'shot 2' } });
    expect(screen.getByRole('button', { name: /^ink\.py/ })).toBeInTheDocument();
    expect(shotCodeSpies.shotCodeUses).not.toHaveBeenCalled();

    const updated = { ...project, scenes: [...project.scenes, shot('d', 3, ['engine/water.py'])] };
    view.rerender(<MemoryRouter initialEntries={['/music-video/mv-example/board?mvPanel=code']}><ProjectCodePanel project={updated} /></MemoryRouter>);
    expect(shotCodeSpies.shotCodeUses).toHaveBeenCalledTimes(1);
    fireEvent.change(search, { target: { value: 'shot 4' } });
    expect(screen.getByRole('button', { name: /^water\.py/ })).toBeInTheDocument();
    expect(shotCodeSpies.shotCodeUses).toHaveBeenCalledTimes(1);
  });
});
