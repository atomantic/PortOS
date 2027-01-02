import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const mocks = vi.hoisted(() => ({ handoff: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn() }));

vi.mock('../ui/Toast', () => ({ default: { error: mocks.toastError, success: mocks.toastSuccess } }));
vi.mock('../../services/apiFilm.js', () => ({ createFilmHandoffFrame: mocks.handoff }));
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
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map(), useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const withClip = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.mp4 | Clip]]\n\n[[SHOT b 6s]]\nTwo.';
const stillOnly = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.png | Still]]\n\n[[SHOT b 6s]]\nTwo.';

const creditsNote = `[[CREDITS ${encodeURIComponent(JSON.stringify({ credits: { enabled: true, artist: 'Ada' } }))}]]`;

async function mount(text, { shotId = 'b', ...extra } = {}) {
  const onChange = vi.fn();
  render(
    <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} shotId={shotId} reading={false}
      onReplaceBody={vi.fn()} onChange={onChange} onSave={vi.fn()} onView={vi.fn()}
      dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
      soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} {...extra} />,
  );
  // The workspace settles some mount-time state asynchronously.
  await act(async () => {});
  return { onChange };
}

describe('Film Start from previous shot (#24998)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('files the extracted frame as the open shot\'s default still, an unsaved script edit', async () => {
    mocks.handoff.mockResolvedValue({ filename: 'handoff-a-3958.png', atSec: 3.958, fromShotId: 'a' });
    const { onChange } = await mount(withClip);
    fireEvent.click(screen.getByRole('button', { name: 'Start from previous shot' }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(mocks.handoff).toHaveBeenCalledWith('w1', 'b', { silent: true });
    expect(onChange).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.mp4 | Clip]]\n\n[[SHOT b 6s]]\n[[TAKE handoff-a-3958.png | From previous shot]]\nTwo.',
      'Start from previous shot', { announce: true });
  });

  it('is disabled with the reason on the first shot', async () => {
    await mount(withClip, { shotId: 'a' });
    expect(screen.getByRole('button', { name: 'Start from previous shot' })).toBeDisabled();
    expect(screen.getByText(/first shot/)).toBeInTheDocument();
  });

  it('takes the picture of a previous shot that only has a still', async () => {
    mocks.handoff.mockResolvedValue({ filename: 'a.png', fromShotId: 'a' });
    const { onChange } = await mount(stillOnly);
    fireEvent.click(screen.getByRole('button', { name: 'Start from previous shot' }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0]).toContain('[[SHOT b 6s]]\n[[TAKE a.png | From previous shot]]');
  });

  it.each([
    ['has only a rejected take', 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.png | Still | rejected]]\n\n[[SHOT b 6s]]\nTwo.',
      'Shot a has no usable take yet. Render or attach one first.'],
    ['is a credits card', `INT. LAB\n\n[[SHOT a 4s]]\n${creditsNote}\n[[TAKE a.png | Still]]\n\n[[SHOT b 6s]]\nTwo.`,
      'Shot a is a credits card, so it has no frame to start from.'],
  ])('is disabled with the reason when the previous shot %s', async (_name, text, reason) => {
    await mount(text);
    expect(screen.getByRole('button', { name: 'Start from previous shot' })).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('asks to save the script first when it has unsaved edits', async () => {
    await mount(withClip, { dirty: true });
    expect(screen.getByRole('button', { name: 'Start from previous shot' })).toBeDisabled();
    expect(screen.getByText(/Save the script first/)).toBeInTheDocument();
    expect(mocks.handoff).not.toHaveBeenCalled();
  });

  it('shows the server\'s reason when the frame cannot be taken', async () => {
    mocks.handoff.mockRejectedValue(new Error('Shot a has no video take yet.'));
    const { onChange } = await mount(withClip);
    fireEvent.click(screen.getByRole('button', { name: 'Start from previous shot' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('Shot a has no video take yet.')));
    expect(onChange).not.toHaveBeenCalled();
  });
});
