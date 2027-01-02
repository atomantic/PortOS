import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn(), uploadVideo: vi.fn() }));

vi.mock('../ui/Toast', () => ({ default: { error: mocks.toastError, success: mocks.toastSuccess } }));
vi.mock('../../services/apiImageVideo', async (original) => ({ ...(await original()), uploadGalleryVideo: mocks.uploadVideo }));
vi.mock('../videoGen/GalleryVideoPicker.jsx', () => ({
  default: ({ onSelect }) => <button type="button" onClick={() => onSelect({ id: 'harbor', filename: 'harbor.mp4' })}>Pick harbor</button>,
}));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'inspector').content}</div>,
}));
vi.mock('./FilmStoryboardPicks.jsx', () => ({ default: () => null }));
vi.mock('./useFilmPlayback', () => ({
  default: (plan, shotId) => ({
    shot: plan.scenes.find((item) => item.sceneId === shotId) ?? plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

async function addClip(text) {
  const onChange = vi.fn();
  render(
    <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} shotId="a" reading={false}
      onReplaceBody={vi.fn()} onChange={onChange} onSave={vi.fn()} onView={vi.fn()}
      dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
      soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />,
  );
  await act(async () => {});
  expect(screen.getByText('Upload frames or clips')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Clip from gallery' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Pick harbor' }));
  return onChange;
}

describe('Film Clip from gallery (#28340)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('files the Media History clip as a take under the same file name, uploading nothing', async () => {
    const onChange = await addClip('INT. LAB\n\n[[SHOT a 4s]]\nOne.');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE harbor.mp4 | Gallery]]\nOne.', 'Add take', { announce: true });
    expect(mocks.uploadVideo).not.toHaveBeenCalled();
  });

  it('shows one message and leaves the script alone when the shot already lists the clip', async () => {
    const onChange = await addClip('INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE harbor.mp4 | Clip]]\nOne.');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
