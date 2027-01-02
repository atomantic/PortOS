import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../lib/router/index.js';
import { blenderFilmState } from '../../test/blenderFilmFixture.js';

// Ratings stay unloaded (a pending read) unless a test sets them.
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../services/apiCodeAnimation.js', async load => {
  const actual = await load();
  return {
    ...actual,
    getCodeAnimationProject: vi.fn(),
    codeAnimationFilmApi: {
      ...actual.codeAnimationFilmApi,
      getMusicVideoBlender: vi.fn(),
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [] })),
      listMusicVideoBlenderFiles: vi.fn(),
      getMusicVideoBlenderFile: vi.fn(),
      assembleMusicVideoBlenderCut: vi.fn(),
      renderMusicVideoBlender: vi.fn(),
    },
    patchFilm: vi.fn(),
    publishFilmShot: vi.fn(),
    promoteFilm: vi.fn(),
    deleteCodeAnimationProject: vi.fn(),
    listProductionFilmHistory: vi.fn(),
  };
});
vi.mock('../../services/apiCatalog.js', () => ({ listCatalogIngredientsForRef: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({
  listTrackSummaries: vi.fn(),
}));
vi.mock('../../services/apiMedia.js', () => ({
  uploadFile: vi.fn(),
}));
vi.mock('../threads/RecordThreadsStrip.jsx', () => ({
  default: ({ kind, id }) => <div data-testid="threads-strip">{kind}:{id}</div>,
}));
vi.mock('../musicVideo/blender/BlenderReadiness.jsx', () => ({ default: () => <div>Blender setup</div> }));
import ProductionFilm from './ProductionFilm.jsx';
import { getCodeAnimationProject } from '../../services/apiCodeAnimation';
import * as filmApi from '../../services/apiCodeAnimation.js';
import socket from '../../services/socket';
import { listTrackSummaries } from '../../services/apiTracks.js';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog.js';

const id = '00000000-0000-4000-8000-000000000001';
const project = { id, kind: 'film', title: 'Silent example', film: {
  timeline: { durationSec: 12, fps: 24 }, settings: { fps: 24 }, audio: { filename: null },
} };
const Location = () => <output aria-label="Location">{useLocation().pathname}</output>;
beforeEach(() => {
  vi.clearAllMocks();
  getCodeAnimationProject.mockResolvedValue(project);
  listCatalogIngredientsForRef.mockResolvedValue([]);
  filmApi.listProductionFilmHistory.mockResolvedValue([]);
  filmApi.codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue(blenderFilmState({ timeline: project.film.timeline }));
  filmApi.codeAnimationFilmApi.listMusicVideoBlenderFiles.mockResolvedValue({ files: [{ path: 'film.py', text: true }] });
  filmApi.codeAnimationFilmApi.getMusicVideoBlenderFile.mockResolvedValue({ path: 'film.py', content: '# example' });
  filmApi.codeAnimationFilmApi.assembleMusicVideoBlenderCut.mockResolvedValue({ job: { id: 'cut', kind: 'cut', quality: 'final', status: 'queued' } });
});

afterEach(() => vi.restoreAllMocks());

it('opens the URL-selected film shot, uses standalone media/files/cut APIs and preserves tab navigation in the path', async () => {
  const { container } = render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/shots/s020`]}>
    <Location /><Routes><Route path="/code-animation/production/films/:filmId/:tab?/:shotId?" element={<ProductionFilm />} /></Routes>
  </MemoryRouter>);
  expect(await screen.findByRole('heading', { name: 'Silent example' })).toBeTruthy();
  await screen.findByLabelText('Preview render of First verse');
  expect(filmApi.codeAnimationFilmApi.getMusicVideoBlender).toHaveBeenCalledWith(id, { silent: true });
  expect(socket.on).toHaveBeenCalledWith('code-animation:film', expect.any(Function));
  for (const media of container.querySelectorAll('video[src], img[src]')) expect(media.getAttribute('src')).toContain(`/api/code-animation/films/${id}/blender/media`);
  fireEvent.click(screen.getByRole('tab', { name: 'Files', exact: true }));
  await waitFor(() => expect(screen.getByLabelText('Location').textContent).toBe(`/code-animation/production/films/${id}/files/s020`));
  await waitFor(() => expect(filmApi.codeAnimationFilmApi.listMusicVideoBlenderFiles).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('tab', { name: 'Cut', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: 'Assemble final cut' }));
  await waitFor(() => expect(filmApi.codeAnimationFilmApi.assembleMusicVideoBlenderCut).toHaveBeenCalledWith(id, { quality: 'final' }, { silent: true }));
  expect(listCatalogIngredientsForRef).toHaveBeenCalledTimes(1);
  expect(filmApi.listProductionFilmHistory).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Also publish as review draft')).toBeNull();
  expect(screen.queryByText('Open Film look')).toBeNull();
});

describe('Use this shot', () => {
  const open = async (shotId) => {
    render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/shots/${shotId}`]}>
      <Routes><Route path="/code-animation/production/films/:filmId/:tab?/:shotId?" element={<ProductionFilm />} /></Routes>
    </MemoryRouter>);
    return within(await screen.findByRole('region', { name: 'Use this shot' }));
  };

  it('saves a current final to Media History and downloads it', async () => {
    filmApi.publishFilmShot.mockResolvedValue({ id: 'shot-video', filename: 'shot-video.mp4' });
    const use = await open('s010');
    expect(use.queryByRole('button', { name: 'Final' })).toBeNull();
    const download = use.getByRole('link', { name: 'Download' });
    expect(download).toHaveAttribute('download', 's010.mp4');
    expect(new URL(download.href).searchParams.get('path')).toBe('s010/final/shot.mp4');
    fireEvent.click(use.getByRole('button', { name: 'Save to Media History' }));
    expect(await use.findByRole('link', { name: 'Open in Media History' })).toHaveAttribute('href', '/media/history?preview=video%3Ashot-video');
    expect(filmApi.publishFilmShot).toHaveBeenCalledExactlyOnceWith(id, 's010', { silent: true });
  });

  it.each([
    ['only a preview', 's020', {}, 'This shot has only a preview.'],
    ['a final that is out of date', 's010', { stale: true, staleReasons: ['source'] }, 'The final is out of date: '],
  ])('gives the reason and a Final button for %s', async (_name, shotId, change, reason) => {
    const state = blenderFilmState({ timeline: project.film.timeline });
    Object.assign(state.renders.s010.final, change);
    filmApi.codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue(state);
    filmApi.codeAnimationFilmApi.renderMusicVideoBlender.mockResolvedValue({ jobs: [] });
    const use = await open(shotId);
    expect(use.getByText(reason, { exact: false })).toBeInTheDocument();
    expect(use.queryByRole('button', { name: 'Save to Media History' })).toBeNull();
    fireEvent.click(use.getByRole('button', { name: 'Final' }));
    await waitFor(() => expect(filmApi.codeAnimationFilmApi.renderMusicVideoBlender).toHaveBeenCalledWith(id, { shotIds: [shotId], quality: 'final' }, { silent: true }));
  });
});

it('links the final and each saved video to Media History, and words the cut step for a film with no sound', async () => {
  filmApi.codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue({
    ...blenderFilmState({ timeline: project.film.timeline }), cuts: [],
    acceptedOutput: { videoId: 'final-video', path: '/data/videos/final-video.mp4' },
  });
  filmApi.listProductionFilmHistory.mockResolvedValue([{ id: 'old-video', prompt: 'Earlier final', path: '/data/videos/old-video.mp4' }]);
  render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/cut`]}>
    <Routes><Route path="/code-animation/production/films/:filmId/:tab?/:shotId?" element={<ProductionFilm />} /></Routes>
  </MemoryRouter>);
  expect(await screen.findByRole('link', { name: 'Open the final in Media History' })).toHaveAttribute('href', '/media/history?preview=video%3Afinal-video');
  expect(screen.getByRole('link', { name: 'Earlier final', hidden: true })).toHaveAttribute('href', '/media/history?preview=video%3Aold-video');
  expect(screen.getByText('No cut yet. The live preview already plays the shots; assemble a cut for a file to review.')).toBeInTheDocument();
  expect(screen.getByText(/A shot with no render plays as black for its length\./)).toBeInTheDocument();
  expect(screen.queryByText(/master song/)).toBeNull();
});

it('shows the film\'s Brain threads strip', async () => {
  render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}`]}>
    <Routes><Route path="/code-animation/production/films/:filmId/:tab?/:shotId?" element={<ProductionFilm />} /></Routes>
  </MemoryRouter>);
  expect((await screen.findByTestId('threads-strip')).textContent).toBe(`code-animation-film:${id}`);
});

it('deletes the film from its actions menu after asking, then returns to Productions', async () => {
  filmApi.deleteCodeAnimationProject.mockResolvedValue({ id, deleted: true });
  render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/shots`]}><Location /><Routes>
    <Route path="/code-animation/production" element={<p>Productions list</p>} />
    <Route path="/code-animation/production/films/:filmId/:tab?" element={<ProductionFilm />} />
  </Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Film actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete production' }));
  expect(filmApi.deleteCodeAnimationProject).not.toHaveBeenCalled();
  const confirm = within(screen.getByRole('group', { name: 'Confirm deleting Silent example' }));
  await act(async () => { fireEvent.click(confirm.getByRole('button', { name: 'Delete' })); });
  expect(filmApi.deleteCodeAnimationProject).toHaveBeenCalledWith(id, { silent: true });
  expect(await screen.findByText('Productions list')).toBeInTheDocument();
});

it('keeps film detail drafts after a rejected save', async () => {
  filmApi.patchFilm.mockRejectedValue(new Error('Save failed'));
  render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/shots`]}><Routes>
    <Route path="/code-animation/production/films/:filmId/:tab?" element={<ProductionFilm />} />
  </Routes></MemoryRouter>);
  const title = await screen.findByLabelText('Title');
  fireEvent.change(title, { target: { value: 'Unsaved direction' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save film details' }));
  await waitFor(() => expect(filmApi.patchFilm).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save film details' }).disabled).toBe(false));
  expect(title.value).toBe('Unsaved direction');
});

it('sends the selected track without analysis and links to the new Music Video with coverage guidance', async () => {
  const duplicateKeyWarnings = vi.spyOn(console, 'error');
  listTrackSummaries.mockResolvedValue([{ id: 'track', title: 'Example song', audioFilename: 'example.wav' }]);
  filmApi.promoteFilm.mockResolvedValue({ project: { id: 'mv-copy', name: 'Song version' }, coverageProblems: ['No shot covers the song after 12 s.'] });
  render(<MemoryRouter initialEntries={[`/code-animation/production/films/${id}/shots`]}><Routes>
    <Route path="/code-animation/production/films/:filmId/:tab?" element={<ProductionFilm />} />
  </Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Film actions' }));
  const send = await screen.findByRole('menuitem', { name: 'Send to Music Video' });
  await act(async () => { fireEvent.click(send); });
  const picker = within(screen.getByRole('dialog', { name: 'Send to Music Video' }));
  const track = picker.getByRole('radio', { name: 'Select Example song' });
  fireEvent.click(track);
  expect(track.checked).toBe(true);
  const select = picker.getByRole('button', { name: 'Select track' });
  // Flush the mocked async promotion before querying the full film UI.
  await act(async () => { fireEvent.click(select); });
  expect(filmApi.promoteFilm).toHaveBeenCalledWith(id, { trackId: 'track' }, { silent: true });
  const link = screen.getByRole('link', { name: 'Open Song version in Music Video' });
  expect(link.getAttribute('href')).toBe('/music-video/mv-copy');
  expect(screen.getByText('No shot covers the song after 12 s.')).toBeTruthy();
  expect(screen.getByText('The copy needs song analysis and a shot sync. Sending starts no jobs.')).toBeTruthy();
  expect(screen.getAllByRole('heading', { name: 'Silent example' })).toHaveLength(1);
  expect(duplicateKeyWarnings.mock.calls.filter(([message]) => String(message).includes('same key'))).toHaveLength(0);
});
