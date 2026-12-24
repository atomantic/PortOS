import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import EditorShotInspectorPanel from './EditorShotInspectorPanel.jsx';

vi.mock('../../../hooks/useVideoFileSrc.js', () => ({
  useVideoFileSrc: () => ({ src: '/data/videos/clip-1.mp4' }),
}));

const PROJECT = {
  id: 'mv-1',
  aspectRatio: '16:9',
  scenes: [],
};

const SCENE = {
  sceneId: 's1',
  startSec: 2,
  endSec: 6,
  prompt: 'Close on the lantern in the rain',
  referenceImageId: 'still-1.png',
  videoHistoryId: 'clip-1',
  offsetFrames: 12,
  speedFps: 0,
  takes: [
    { takeId: 't-clip-1', kind: 'video', assetId: 'clip-1', source: 'generated', status: 'candidate', note: 'Main clip' },
    { takeId: 't-clip-2', kind: 'video', assetId: 'clip-2', source: 'generated', status: 'candidate', note: 'Alternate clip' },
    { takeId: 't-img-1', kind: 'image', assetId: 'still-1.png', source: 'generated', status: 'candidate', note: 'Start frame' },
  ],
};

describe('EditorShotInspectorPanel', () => {
  it('auditions an alternate take on single-click, commits via Use in cut, edits timing, and opens Shot Studio', () => {
    const onOpenShot = vi.fn();
    const onEditShot = vi.fn();
    const onSelectTake = vi.fn();
    render(
      <EditorShotInspectorPanel
        project={{ ...PROJECT, scenes: [SCENE] }}
        scene={SCENE}
        shotName={() => 'Shot 1'}
        onOpenShot={onOpenShot}
        onEditShot={onEditShot}
        onSelectTake={onSelectTake}
      />,
    );

    expect(screen.getByText('Shot 1')).toBeInTheDocument();
    expect(screen.getByText('Close on the lantern in the rain')).toBeInTheDocument();

    // Single-click previews alternate take without immediately committing.
    fireEvent.click(screen.getByRole('button', { name: /Alternate clip/ }));
    expect(onSelectTake).not.toHaveBeenCalled();
    expect(screen.getByText(/Previewing Alternate clip/)).toBeInTheDocument();

    // Clicking "Use in cut" commits the auditioned take.
    fireEvent.click(screen.getByRole('button', { name: 'Use in cut' }));
    expect(onSelectTake).toHaveBeenCalledWith(SCENE, SCENE.takes[1]);

    // Stepper +1f updates offsetFrames.
    fireEvent.click(screen.getByRole('button', { name: 'Step clip start forward 1 frame' }));
    expect(onEditShot).toHaveBeenCalledWith('s1', { offsetFrames: 13 });

    // Open Shot Studio opens the full drawer.
    fireEvent.click(screen.getByRole('button', { name: 'Open Shot Studio' }));
    expect(onOpenShot).toHaveBeenCalledWith(SCENE);
  });

  it('shows a lead hold and steps it without discarding it', () => {
    const onEditShot = vi.fn();
    const held = { ...SCENE, offsetFrames: -12 };
    render(<EditorShotInspectorPanel project={{ ...PROJECT, scenes: [held] }} scene={held} onEditShot={onEditShot} />);
    expect(screen.getByRole('spinbutton', { name: 'Start clip at' })).toHaveValue(-0.5);
    fireEvent.click(screen.getByRole('button', { name: 'Step clip start forward 1 frame' }));
    expect(onEditShot).toHaveBeenCalledWith('s1', { offsetFrames: -11 });
  });

  it('shows an empty prompt when no shot is under the playhead', () => {
    render(<EditorShotInspectorPanel project={PROJECT} scene={null} shotName={() => ''} onOpenShot={vi.fn()} />);
    expect(screen.getByText(/Seek to a shot on the timeline/)).toBeInTheDocument();
  });
});
