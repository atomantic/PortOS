// #25030: a clip take travelling against its shot's Screen travel wears an amber badge with its fix.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const getClipTravel = vi.fn();
vi.mock('../../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  getClipTravel: (...args) => getClipTravel(...args),
}));

const { default: SceneTakeStrip } = await import('./SceneTakeStrip.jsx');

const clip = (takeId, assetId, extra = {}) => ({ takeId, kind: 'video', assetId, status: 'candidate', source: 'generated', ...extra });
const goesLeft = { direction: 'left', confidence: 0.95, flipAtSec: null };
const turnsLeft = { direction: 'mixed', confidence: 0.9, flipAtSec: 2.4, from: 'right', to: 'left' };
const shot = (extra = {}) => ({
  sceneId: 's1', order: 0, screenTravel: 'right', videoHistoryId: 'clip-a',
  takes: [clip('t1', 'clip-a', { clipTravel: goesLeft }), clip('t2', 'clip-b')], ...extra,
});
const cardOf = (assetIndex) => within(screen.getAllByRole('listitem')[assetIndex]);

beforeEach(() => {
  getClipTravel.mockReset();
  getClipTravel.mockResolvedValue({ travel: { 'clip-b': turnsLeft } });
});

describe('screen travel badges', () => {
  it('flags the take in use with Mirror, measures an older take and offers its trim', async () => {
    const onMirror = vi.fn();
    const onTrim = vi.fn();
    const scene = shot();
    render(<SceneTakeStrip scene={scene} kind="video" travel={{ onMirror, onTrim }} />);

    expect(cardOf(0).getByText('Moves right to left')).toBeInTheDocument();
    fireEvent.click(cardOf(0).getByRole('button', { name: 'Mirror for clip take 1' }));
    expect(onMirror).toHaveBeenCalledTimes(1);

    // Only the take filed without a measure is asked for.
    expect(getClipTravel).toHaveBeenCalledWith(['clip-b'], { silent: true });
    await waitFor(() => expect(cardOf(1).getByText('Moves right to left from 2.4 s')).toBeInTheDocument());
    // Mirror flips the whole shot, so a take not in use offers only its trim.
    expect(cardOf(1).queryByRole('button', { name: /^Mirror/ })).toBeNull();
    fireEvent.click(cardOf(1).getByRole('button', { name: 'Trim at 2.4 s for clip take 2' }));
    expect(onTrim).toHaveBeenCalledWith(scene.takes[1], { endSec: 2.4 });
  });

  it('clears the badge once the shot is mirrored', () => {
    render(<SceneTakeStrip scene={shot({ mirror: true, takes: [clip('t1', 'clip-a', { clipTravel: goesLeft })] })} kind="video"
      travel={{ onMirror: vi.fn(), onTrim: vi.fn() }} />);
    expect(screen.queryByTestId('clip-travel-badge')).toBeNull();
  });

  it('shows nothing new and asks nothing for a shot without a Screen travel setting', () => {
    render(<SceneTakeStrip scene={shot({ screenTravel: undefined })} kind="video" travel={{ onMirror: vi.fn(), onTrim: vi.fn() }} />);
    expect(screen.queryByTestId('clip-travel-badge')).toBeNull();
    expect(getClipTravel).not.toHaveBeenCalled();
  });
});
