import { useState } from 'react';
import { Camera } from '../icons';
import Drawer from '../Drawer.jsx';
import PlanCoveragePanel from './PlanCoveragePanel.jsx';
import { musicVideoCoverageInput } from '../../../../server/lib/video/coveragePlanInputs.js';

/** The Music Video board's Plan coverage drawer (#25122): the shared read-only panel over this project's shots, lyrics and beats. */
export default function PlanCoverageDrawer({ project, activeScene = null, onJump, disabled }) {
  const [open, setOpen] = useState(false);
  const timed = (project.scenes || []).filter((scene) => typeof scene.startSec === 'number' && typeof scene.endSec === 'number');
  const songEnd = project.audioAnalysis?.durationSec ?? Math.max(0, ...timed.map((scene) => scene.endSec));
  const ranges = [
    ...(typeof activeScene?.startSec === 'number' && typeof activeScene?.endSec === 'number' ? [{ label: 'Open shot', startSec: activeScene.startSec, endSec: activeScene.endSec }] : []),
    ...(songEnd > 0 ? [{ label: 'Whole song', startSec: 0, endSec: songEnd }] : []),
  ];
  return <>
    <button type="button" disabled={!timed.length} onClick={() => setOpen(true)}
      className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 py-1.5 text-sm disabled:opacity-40 pointer-fine:sm:min-h-0">
      <Camera size={15} aria-hidden="true" /> Plan coverage
    </button>
    <Drawer open={open} onClose={() => setOpen(false)} title="Plan coverage" size="lg">
      {open && (
        <PlanCoveragePanel ranges={ranges} disabled={disabled} onJump={(startSec) => onJump?.({ startSec })}
          buildInput={({ window, marks, preferences, locks }) => musicVideoCoverageInput(project, window, { marks, preferences, locks })} />
      )}
    </Drawer>
  </>;
}
