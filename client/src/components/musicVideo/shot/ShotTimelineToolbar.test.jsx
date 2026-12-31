// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('../../videoEditor/VideoEditorWorkspace.jsx', () => ({ RecordButton: () => null }));
vi.mock('../../media/waveform/WaveformToggle.jsx', () => ({ default: () => null }));

describe('ShotTimelineToolbar undo tooltip', () => {
  afterEach(() => {
    cleanup();
    vi.doUnmock('../../../lib/platform.js');
    vi.resetModules();
  });

  it.each([
    ['non-Mac', { isMac: false, modKey: 'Ctrl' }, 'Undo split shot (Ctrl+Z)'],
    ['Mac', { isMac: true, modKey: '⌘' }, 'Undo split shot (⌘+Z)'],
  ])('uses %s modifier key in the Undo tooltip', async (_label, platformMock, expectedTitle) => {
    vi.resetModules();
    vi.doMock('../../../lib/platform.js', () => platformMock);
    const { default: ShotTimelineToolbar } = await import('./ShotTimelineToolbar.jsx');
    render(
      <ShotTimelineToolbar
        playhead={{ readoutRef: { current: null }, playing: false, beforeSong: false, canSplit: false, timeRef: { current: 0 } }}
        effects={{ playheadShot: null, playheadGlitches: [], addEffect: vi.fn(), loopOn: false, loopRange: null, setLoopOn: vi.fn() }}
        recording={false}
        musicStartSec={0}
        durationSec={60}
        savedShots={[]}
        boardUndo={{ count: 1, label: 'split shot' }}
        onUndoBoardEdit={vi.fn()}
        zoomBy={vi.fn()}
        zoomTo={vi.fn()}
        atFit={true}
        atMax={false}
      />
    );
    expect(screen.getByRole('button', { name: 'Undo split shot' })).toHaveAttribute('title', expectedTitle);
  });
});
