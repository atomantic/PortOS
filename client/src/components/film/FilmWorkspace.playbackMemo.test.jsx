import { memo, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';
import { useEditorAudio } from '../../hooks/useEditorMonitor.js';

const captured = vi.hoisted(() => ({
  playbackTick: null,
  shotsProps: [],
  coverageProps: [],
  timelineProps: [],
  audioContexts: [],
  audioConsumerRenders: 0,
  playback: {
    read: vi.fn(() => ({ t: 0, playing: true })),
    preview: vi.fn(),
    trackErrors: {},
    trackMedia: { current: new Map() },
    voice: { current: null },
    video: { current: null },
    still: { current: null },
    sync: vi.fn(),
    setError: vi.fn(),
  },
}));

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }));
vi.mock('./FilmShotsPanel.jsx', () => ({
  FilmShotsPanel: memo(function MockFilmShotsPanel(props) {
    captured.shotsProps.push(props);
    return null;
  }),
}));
vi.mock('../musicVideo/planCoverage/PlanCoveragePanel.jsx', () => ({
  default: (props) => {
    captured.coverageProps.push(props);
    return null;
  },
}));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({
  default: (props) => {
    captured.timelineProps.push(props);
    return null;
  },
}));
vi.mock('./FilmStagePanel.jsx', () => ({
  FilmStagePanel: () => null,
  FilmGuidePanel: () => null,
}));
vi.mock('./FilmLookStudioPanel.jsx', () => ({ default: () => null }));
vi.mock('./FilmPrevizPanel.jsx', () => ({ default: () => null }));
const EMPTY_MAP = new Map();
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => EMPTY_MAP, useFilmTakeFacts: () => ({ shortfalls: EMPTY_MAP, models: EMPTY_MAP }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const AudioConsumerSpy = memo(function AudioConsumerSpy() {
  const ctx = useEditorAudio();
  captured.audioContexts.push(ctx);
  captured.audioConsumerRenders += 1;
  return null;
});

vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => (
    <div>
      {panels.find((panel) => panel.id === 'shots')?.content}
      {panels.find((panel) => panel.id === 'timeline')?.content}
      {panels.find((panel) => panel.id === 'inspector')?.content}
      <AudioConsumerSpy />
    </div>
  ),
}));

vi.mock('./useFilmPlayback', () => ({
  default: (plan) => {
    const [position, setPosition] = useState({ t: 0, playing: true });
    captured.playbackTick = (t) => setPosition({ t, playing: true });
    const shot = plan.scenes.find((scene) => position.t >= scene.startSec && position.t < scene.endSec) ?? plan.scenes[0] ?? null;
    return { shot, position, ...captured.playback, error: '' };
  },
}));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

describe('FilmWorkspace playback tick memoization regression', () => {
  beforeEach(() => {
    captured.playbackTick = null;
    captured.shotsProps = [];
    captured.coverageProps = [];
    captured.timelineProps = [];
    captured.audioContexts = [];
    captured.audioConsumerRenders = 0;
  });

  it('keeps FilmShotsPanel props, PlanCoverage ranges, cue rows, and EditorAudioContext stable across 1Hz playback ticks', () => {
    const body = '[[SHOT a 10s]]\nOne.\n\n[[SHOT b 10s]]\nTwo.';
    const plan = filmScript(body);
    const layout = createDockSplit('root', 'row', [
      createDockPane('main', ['shots', 'timeline'], 'shots'),
      createDockPane('side', ['inspector'], 'inspector'),
    ]);
    const soundtrack = { available: true, tracks: [], voices: {}, clearOverrun: vi.fn(), addLayer: vi.fn() };
    const finishing = {
      available: true,
      busy: false,
      filmLook: null,
      frame: { aspect: '16:9', height: 1080 },
      cameras: { setups: [{ id: 'cam-1', name: 'Wide' }] },
      shots: {
        a: { cameraId: 'cam-1', textEffect: { text: 'Hello', startSec: 0, endSec: 3 } },
      },
      patchShot: vi.fn(),
      previewShot: vi.fn(),
      settleShot: vi.fn(),
    };
    const drafts = [{ id: 'd1', contentHash: 'hash-1' }];
    const stillJobs = { rendering: new Set(), waiting: new Set(), failed: new Map(), loadError: null, add: vi.fn() };
    const clipJobs = { rendering: new Set(), waiting: new Set(), failed: new Map(), loadError: null, add: vi.fn() };
    const cuts = [];
    const takes = {};

    render(
      <FilmWorkspace
        workId="w1"
        activeDraftId="d1"
        drafts={drafts}
        title="Test Film"
        body={body}
        plan={plan}
        shotId="a"
        reading={false}
        onReplaceBody={vi.fn()}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onView={vi.fn()}
        onDraftSaved={vi.fn()}
        onSaveCredits={vi.fn()}
        dockLayout={layout}
        onDockLayoutChange={vi.fn()}
        initialInspectorSection="coverage"
        soundtrack={soundtrack}
        finishing={finishing}
        stillJobs={stillJobs}
        clipJobs={clipJobs}
        cuts={cuts}
        takes={takes}
        setTakes={vi.fn()}
      />,
    );

    // Initial render at t=0: atStart=true, canRestart=false.
    expect(captured.shotsProps).toHaveLength(1);
    expect(captured.audioConsumerRenders).toBe(1);

    // Tick 1 (t=1.05): crosses 0.05s start and 1s restart thresholds -> FilmShotsPanel updates once.
    act(() => { captured.playbackTick(1.05); });
    expect(captured.shotsProps).toHaveLength(2);
    expect(captured.shotsProps[1].atStart).toBe(false);
    expect(captured.shotsProps[1].canRestart).toBe(true);

    // Verify prop object and callback identities are preserved even across the threshold render.
    const first = captured.shotsProps[0];
    const second = captured.shotsProps[1];
    expect(second.checklist).toBe(first.checklist);
    expect(second.startCheck).toBe(first.startCheck);
    expect(second.stills).toBe(first.stills);
    expect(second.clips).toBe(first.clips);
    expect(second.select).toBe(first.select);
    expect(second.onEdit).toBe(first.onEdit);
    expect(second.onAdd).toBe(first.onAdd);
    expect(second.onAddCredits).toBe(first.onAddCredits);
    expect(second.onMerge).toBe(first.onMerge);
    expect(second.onRemove).toBe(first.onRemove);
    expect(second.onOpenEditor).toBe(first.onOpenEditor);
    expect(second.onOpenEffects).toBe(first.onOpenEffects);

    // Ticks 2..6 (t=2.05..6.05) within the same shot: FilmShotsPanel skips re-rendering completely.
    for (const t of [2.05, 3.05, 4.05, 5.05, 6.05]) {
      act(() => { captured.playbackTick(t); });
    }
    expect(captured.shotsProps).toHaveLength(2);

    // PlanCoveragePanel receives a referentially identical ranges array on every tick within the shot.
    expect(captured.coverageProps.length).toBeGreaterThanOrEqual(7);
    const firstRanges = captured.coverageProps[0].ranges;
    for (const entry of captured.coverageProps) {
      expect(entry.ranges).toBe(firstRanges);
    }

    // ShotTimeline receives referentially identical Camera and Text cue rows across ticks.
    const firstCameraRow = captured.timelineProps[0].cueTracks.find((row) => row.label === 'Camera');
    const firstTextRow = captured.timelineProps[0].cueTracks.find((row) => row.label === 'Text');
    expect(firstCameraRow).toBeTruthy();
    expect(firstTextRow).toBeTruthy();
    for (const entry of captured.timelineProps) {
      expect(entry.cueTracks.find((row) => row.label === 'Camera')).toBe(firstCameraRow);
      expect(entry.cueTracks.find((row) => row.label === 'Text')).toBe(firstTextRow);
    }

    // EditorAudioContext consumer performs zero re-renders across all 6 whole-second playback ticks.
    expect(captured.audioConsumerRenders).toBe(1);
    expect(captured.audioContexts).toHaveLength(1);
  });
});
