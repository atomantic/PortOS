import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from '../../../lib/router/index.js';
import { FilmApiContext } from './FilmApiContext.jsx';
import BlenderFilesTab from './BlenderFilesTab.jsx';

it('indents Python blocks, leaves Tab available and saves dirty text with either shortcut', async () => {
  const content = '    if ready:';
  const api = {
    listMusicVideoBlenderFiles: vi.fn(async () => ({ files: [{ path: 'film.py', text: true, bytes: content.length }] })),
    getMusicVideoBlenderFile: vi.fn(async () => ({ content })),
  };
  const saveFile = vi.fn(async () => ({ ok: true }));
  function Editor() {
    const [fileDrafts, setDrafts] = useState({});
    const blender = {
      projectId: 'p1', pending: {}, fileDrafts,
      editFile: (path, text) => setDrafts({ [path]: text }),
      discardFile: () => setDrafts({}),
      saveFile,
    };
    return <FilmApiContext.Provider value={api}><BlenderFilesTab blender={blender} copy={{ models: false }} /></FilmApiContext.Provider>;
  }
  const router = createMemoryRouter([{ path: '/', element: <Editor /> }], { initialEntries: ['/?bfile=film.py'] });
  render(<RouterProvider router={router} />);
  const editor = await screen.findByRole('textbox', { name: 'src/film.py' });
  await waitFor(() => expect(editor).toHaveValue(content));
  expect(fireEvent.keyDown(editor, { key: 's', ctrlKey: true })).toBe(false);
  expect(saveFile).not.toHaveBeenCalled();
  editor.setSelectionRange(content.length, content.length);
  expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(false);
  expect(editor).toHaveValue(content + '\n        ');
  expect(fireEvent.keyDown(editor, { key: 'Tab' })).toBe(true);
  expect(fireEvent.keyDown(editor, { key: 's', metaKey: true })).toBe(false);
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith('film.py', content + '\n        '));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
  fireEvent.change(editor, { target: { value: 'print(1)' } });
  fireEvent.keyDown(editor, { key: 'S', ctrlKey: true });
  await waitFor(() => expect(saveFile).toHaveBeenLastCalledWith('film.py', 'print(1)'));
});
