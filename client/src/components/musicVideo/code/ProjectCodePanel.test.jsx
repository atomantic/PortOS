import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ files: [] }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listMusicVideoShotCode: vi.fn(async () => ({ files: api.files })),
  getMusicVideoShotCodeFile: vi.fn(async (_id, path) => ({ path, bytes: 4, revision: '1', content: 'text', unreadable: null })),
  uploadMusicVideoShotCodeFile: vi.fn(async () => ({})),
  deleteMusicVideoShotCode: vi.fn(async () => ({})),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { default: ProjectCodePanel } = await import('./ProjectCodePanel.jsx');
const { default: toast } = await import('../../ui/Toast');
const calls = await import('../../../services/apiMusicVideo.js');

const shot = (sceneId, startSec, files) => ({ sceneId, order: startSec, startSec, endSec: startSec + 1, label: `Shot ${startSec + 1}`, code: files && { files, run: null, note: null } });
const project = { id: 'mv-example', scenes: [shot('b', 1, ['scenes/fall/', 'engine/ink.py']), shot('a', 0, ['scenes/fall/shot.py']), shot('c', 2, null)] };

beforeEach(() => {
  vi.clearAllMocks();
  api.files = ['engine/ink.py', 'engine/water.py', 'scenes/fall/shot.py'].map((path) => ({ path, bytes: 4, revision: '1' }));
});

const open = () => render(<MemoryRouter initialEntries={['/music-video/mv-example/board?mvPanel=code']}><ProjectCodePanel project={project} /></MemoryRouter>);

describe('the code of a project', () => {
  it('groups the files by folder and says which shots use them, in play order, or that all do', async () => {
    open();
    expect(await screen.findByRole('button', { name: /^ink\.py.*Shot 2/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^water\.py.*all shots/ })).toBeInTheDocument();
    expect(screen.getByText(/3 files · 12 B/)).toBeInTheDocument();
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
    await act(async () => { fireEvent.click(within(screen.getByLabelText('Confirm deleting scenes/fall/')).getByRole('button', { name: 'Delete' })); });
    expect(calls.deleteMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 'scenes/fall/', { silent: true });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'scenes/fall/' })).toBeNull());
  });

  it('keeps the name of an added folder, stops at the first upload that fails, and says how far it got', async () => {
    open();
    await waitFor(() => expect(screen.getByLabelText('Add folder')).toBeEnabled());
    calls.uploadMusicVideoShotCodeFile.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('disk full'));
    const picked = ['a.py', 'b.py', 'c.py'].map((name) => Object.defineProperty(new File(['x'], name), 'webkitRelativePath', { value: `tools/${name}` }));
    await act(async () => { fireEvent.change(screen.getByLabelText('Add folder'), { target: { files: picked } }); });
    expect(calls.uploadMusicVideoShotCodeFile.mock.calls.map(([, path]) => path)).toEqual(['tools/a.py', 'tools/b.py']);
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
});
