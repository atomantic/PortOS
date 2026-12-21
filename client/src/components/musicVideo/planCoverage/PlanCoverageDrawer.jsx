import { useRef, useState } from 'react';
import { Camera } from '../../icons';
import Drawer from '../../Drawer.jsx';
import PlanCoveragePanel from './PlanCoveragePanel.jsx';
import { musicVideoCoverageInput } from '../../../../../server/lib/video/coveragePlanInputs.js';
import { musicVideoCoverageSteps } from '../../../../../server/lib/video/coveragePlanApply.js';

/**
 * The Music Video board's Plan coverage drawer (#25122): the shared panel over this project's shots, lyrics and beats.
 * `applySteps(steps)` runs the board's own start and split edits for a checked plan; omitted, the plan only previews.
 */
export default function PlanCoverageDrawer({ project, activeScene = null, onJump, disabled, applySteps = null }) {
  const [open, setOpen] = useState(false);
  const latest = useRef(project);
  latest.current = project;
  const timed = (project.scenes || []).filter((scene) => typeof scene.startSec === 'number' && typeof scene.endSec === 'number');
  const songEnd = project.audioAnalysis?.durationSec ?? Math.max(0, ...timed.map((scene) => scene.endSec));
  const ranges = [
    ...(typeof activeScene?.startSec === 'number' && typeof activeScene?.endSec === 'number' ? [{ label: 'Open shot', startSec: activeScene.startSec, endSec: activeScene.endSec }] : []),
    ...(songEnd > 0 ? [{ label: 'Whole song', startSec: 0, endSec: songEnd }] : []),
  ];
  // Each selected clip at its fixed song sync, for a contact sheet on request.
  const media = () => musicVideoCoverageInput(project, { startSec: 0, endSec: Math.max(songEnd, 1e-3) }).takes.map((take) => {
    const scene = timed.find((item) => `scene:${item.sceneId}` === take.id);
    return { id: take.id, label: take.label, filename: `${scene.videoHistoryId}.mp4`, syncSec: take.syncSec, startSec: scene.startSec, endSec: scene.endSec };
  });
  const prepareApply = (plan) => {
    const { steps, edits, skipped } = musicVideoCoverageSteps(project, plan, musicVideoCoverageInput(project, plan.window));
    return {
      edits,
      skipped,
      run: () => {
        if (musicVideoCoverageInput(latest.current, plan.window).revision !== plan.revision) throw new Error('The board changed. Plan coverage again before applying.');
        return applySteps(steps);
      },
    };
  };
  return <>
    <button type="button" disabled={!timed.length} onClick={() => setOpen(true)}
      className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 py-1.5 text-sm disabled:opacity-40 pointer-fine:sm:min-h-0">
      <Camera size={15} aria-hidden="true" /> Plan coverage
    </button>
    <Drawer open={open} onClose={() => setOpen(false)} title="Plan coverage" size="lg">
      {open && (
        <PlanCoveragePanel ranges={ranges} disabled={disabled} onJump={(startSec) => onJump?.({ startSec })} media={media()}
          prepareApply={applySteps ? prepareApply : null}
          buildInput={({ window, marks, preferences, locks }) => musicVideoCoverageInput(project, window, { marks, preferences, locks })} />
      )}
    </Drawer>
  </>;
}
