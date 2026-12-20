// @vitest-environment happy-dom
import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import ShotTimingTools from './ShotTimingTools.jsx';

const timeline = vi.fn(() => null);
vi.mock('../BeatTimeline.jsx', () => ({ default: (props) => timeline(props) }));
vi.mock('../TreatmentPanel.jsx', () => ({ default: () => null, treatmentSummary: () => '' }));
vi.mock('../ProjectActionGroups.jsx', () => ({ PlanActions: () => null }));
vi.mock('../PlanShotList.jsx', () => ({ default: () => null }));
vi.mock('../LyricWordCutPanel.jsx', () => ({ default: () => null }));
vi.mock('../StageSection.jsx', () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock('./ShotPacingFields.jsx', () => ({ default: () => null }));

const boardFor = (storyboardSync) => ({
  project: { id: 'mv-1', storyboardSync, audioAnalysis: { durationSec: 20 }, scenes: [{ sceneId: 's1', startSec: 0, endSec: 5 }] },
  locked: false, busy: {}, treatment: {}, commitSceneTiming: vi.fn(),
});

// Catches a dragged cut on a storyboard-following video being sent as a bare time patch the server now refuses.
it('lets the beat timeline commit cuts on a plain video and not on one following its storyboard', () => {
  const plain = boardFor(false);
  const { unmount } = render(<ShotTimingTools board={plain} />);
  expect(timeline.mock.lastCall[0].onCommit).toBe(plain.commitSceneTiming);
  expect(screen.getByText('Drag a cut to move it.')).toBeTruthy();
  unmount();
  render(<ShotTimingTools board={boardFor(true)} />);
  expect(timeline.mock.lastCall[0].onCommit).toBeUndefined();
  expect(screen.getByText(/Shots follow the storyboard/)).toBeTruthy();
});
