import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CreditsOutroPanel from './CreditsOutroPanel.jsx';
import { renderAndTypeOnMount } from '../../test/typeOnMount.jsx';

vi.mock('../../services/apiMusicVideo.js', () => ({
  getMusicVideoCreditsPrefill: vi.fn(),
}));

import { getMusicVideoCreditsPrefill } from '../../services/apiMusicVideo.js';

vi.mock('../imageGen/GalleryImagePicker.jsx', () => ({
  default: ({ onSelect, onClose, allowUpload }) => allowUpload && (
    <button onClick={() => { onSelect({ filename: 'sky.jpg' }); onClose(); }}>Pick sky</button>
  ),
}));

it('builds a held card without shot stills and preserves the text when restoring the fade', async () => {
  const save = vi.fn();
  function Editor() {
    const [project, setProject] = useState({ id: 'movie', creditsOutro: { enabled: true, title: 'Song' } });
    return <CreditsOutroPanel project={project} onEditLocal={(patch) => setProject({ ...project, ...patch })} onSave={save} />;
  }
  render(<Editor />);
  const fade = screen.getByLabelText('Fade out to black');
  expect(fade.checked).toBe(true);
  fireEvent.click(screen.getByText('Choose or upload background'));
  fireEvent.click(await screen.findByText('Pick sky'));
  fireEvent.click(screen.getByText('Apply 16mm end card'));
  expect(save.mock.lastCall[0].creditsOutro).toMatchObject({
    backgroundImageId: 'sky.jpg', title: 'Song', style: 'analog-16mm', layout: 'grid', fadeOut: false,
  });
  expect(fade.checked).toBe(false);
  fireEvent.click(fade);
  expect(save.mock.lastCall[0].creditsOutro.fadeOut).toBeUndefined();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('can hide the performer, customize the card and save an arbitrary multiline grid block', () => {
  const save = vi.fn();
  function Editor() {
    const [project, setProject] = useState({ id: 'movie', creditsOutro: {
      enabled: true, layout: 'grid', title: 'Example song', artist: 'Example artist', lines: [{ role: 'Starring', name: 'Name' }],
    } });
    return <CreditsOutroPanel project={project} onEditLocal={(patch) => setProject((previous) => ({ ...previous, ...patch }))} onSave={save} />;
  }
  render(<Editor />);
  fireEvent.click(screen.getByLabelText('Show “Performed by”'));
  expect(screen.queryByLabelText('Performed by')).toBeNull();
  fireEvent.click(screen.getByLabelText('Quote song title'));
  fireEvent.change(screen.getByLabelText('Title font'), { target: { value: 'condensed' } });
  fireEvent.change(screen.getByLabelText('Credits font'), { target: { value: 'mono' } });
  const savesBeforeColor = save.mock.calls.length;
  const textColor = screen.getByLabelText('Main text color');
  fireEvent.change(textColor, { target: { value: '#112233' } });
  fireEvent.change(textColor, { target: { value: '#ffaacc' } });
  expect(save).toHaveBeenCalledTimes(savesBeforeColor);
  fireEvent.blur(textColor);
  expect(save).toHaveBeenCalledTimes(savesBeforeColor + 1);
  fireEvent.click(screen.getByRole('button', { name: 'Add credit block' }));
  const heading = screen.getByLabelText('Block 2 heading');
  fireEvent.change(heading, { target: { value: 'A note' } });
  fireEvent.blur(heading);
  const body = screen.getByLabelText('Block 2 text');
  fireEvent.change(body, { target: { value: 'First line\nSecond line' } });
  fireEvent.blur(body);
  expect(save).toHaveBeenLastCalledWith({ creditsOutro: expect.objectContaining({
    artist: 'Example artist', showPerformer: false, quoteTitle: false, titleFont: 'condensed', bodyFont: 'mono', textColor: '#ffaacc',
    lines: [{ role: 'Starring', name: 'Name' }, { role: 'A note', name: 'First line\nSecond line' }],
  }) });
  fireEvent.click(screen.getByRole('button', { name: 'Remove credit block 1' }));
  expect(screen.getByLabelText('Block 1 text').value).toBe('First line\nSecond line');
  fireEvent.click(screen.getByLabelText('Show “Performed by”'));
  expect(screen.getByLabelText('Performed by').value).toBe('Example artist');
  fireEvent.change(screen.getByLabelText('Card style'), { target: { value: 'analog-16mm' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add social handle' }));
  const handle = screen.getByLabelText('Handle');
  fireEvent.change(handle, { target: { value: '@example_yt' } });
  fireEvent.blur(handle);
  expect(save).toHaveBeenLastCalledWith({ creditsOutro: expect.objectContaining({
    style: 'analog-16mm',
    socials: [{ platform: 'youtube', handle: '@example_yt' }],
  }) });
});

it('keeps a stale backgroundImageId visible and clearable when no shot stills match', () => {
  const save = vi.fn();
  const editLocal = vi.fn();
  render(
    <CreditsOutroPanel
      project={{ id: 'mv-bg', scenes: [], creditsOutro: { enabled: true, title: 'Song', backgroundImageId: 'removed-still.png' } }}
      onEditLocal={editLocal}
      onSave={save}
    />,
  );
  const bgSelect = screen.getByLabelText('Background still');
  expect(bgSelect.value).toBe('removed-still.png');
  fireEvent.change(bgSelect, { target: { value: '' } });
  expect(save).toHaveBeenLastCalledWith({ creditsOutro: expect.not.objectContaining({ backgroundImageId: expect.anything() }) });
});

it('drops a stale credits prefill response even if the user switches away and returns to the original project', async () => {
  let resolvePrefill;
  getMusicVideoCreditsPrefill.mockImplementation(() => new Promise((resolve) => { resolvePrefill = resolve; }));
  const save = vi.fn();
  const editLocal = vi.fn();
  const { rerender } = render(
    <CreditsOutroPanel project={{ id: 'mv-a', creditsOutro: null }} onEditLocal={editLocal} onSave={save} />,
  );
  fireEvent.click(screen.getByLabelText(/Off/i));
  expect(getMusicVideoCreditsPrefill).toHaveBeenCalledWith('mv-a', { silent: true });

  rerender(
    <CreditsOutroPanel project={{ id: 'mv-b', creditsOutro: null }} onEditLocal={editLocal} onSave={save} />,
  );
  rerender(
    <CreditsOutroPanel project={{ id: 'mv-a', creditsOutro: null }} onEditLocal={editLocal} onSave={save} />,
  );
  resolvePrefill({ credits: { title: 'Project A Song', artist: 'Project A Artist' } });
  await waitFor(() => expect(screen.getByLabelText(/Off/i).disabled).toBe(false));
  expect(save).not.toHaveBeenCalled();
  expect(editLocal).not.toHaveBeenCalled();
});

it('flushes a pending color edit to the original project save handler on project switch or unmount', () => {
  const saveA = vi.fn();
  const saveB = vi.fn();
  const editLocal = vi.fn();
  const { rerender, unmount } = render(
    <CreditsOutroPanel
      project={{ id: 'mv-a', creditsOutro: { enabled: true, title: 'Song A' } }}
      onEditLocal={editLocal}
      onSave={saveA}
    />,
  );
  fireEvent.change(screen.getByLabelText('Main text color'), { target: { value: '#123456' } });
  expect(saveA).not.toHaveBeenCalled();

  rerender(
    <CreditsOutroPanel
      project={{ id: 'mv-b', creditsOutro: { enabled: true, title: 'Song B' } }}
      onEditLocal={editLocal}
      onSave={saveB}
    />,
  );
  expect(saveA).toHaveBeenCalledTimes(1);
  expect(saveA).toHaveBeenCalledWith({ creditsOutro: expect.objectContaining({ textColor: '#123456' }) });
  expect(saveB).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Main text color'), { target: { value: '#abcdef' } });
  unmount();
  expect(saveB).toHaveBeenCalledTimes(1);
  expect(saveB).toHaveBeenCalledWith({ creditsOutro: expect.objectContaining({ textColor: '#abcdef' }) });
});

it('keeps a title typed as the field appears and saves it on blur', () => {
  const save = vi.fn();
  const title = renderAndTypeOnMount(
    <CreditsOutroPanel project={{ id: 'movie', creditsOutro: { enabled: true, title: 'Song' } }} onEditLocal={vi.fn()} onSave={save} />,
    'Song title', 'New song ',
  );
  expect(title.value).toBe('New song ');
  fireEvent.blur(title);
  expect(save).toHaveBeenLastCalledWith({ creditsOutro: expect.objectContaining({ title: 'New song' }) });
});

it('keeps the title being typed when the saved one changes, and otherwise shows the saved one', () => {
  const panel = (title) => <CreditsOutroPanel project={{ id: 'movie', creditsOutro: { enabled: true, title } }} onEditLocal={vi.fn()} onSave={vi.fn()} />;
  const { rerender } = render(panel('Song'));
  const title = screen.getByLabelText('Song title');
  rerender(panel('Renamed'));
  expect(title.value).toBe('Renamed');
  fireEvent.change(title, { target: { value: 'Mine' } });
  rerender(panel('Renamed again'));
  expect(title.value).toBe('Mine');
});
