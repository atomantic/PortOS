/** Queued/rendering status strip with elapsed time and cancel for MusicGenPanel. */

import { formatDurationSec } from '../../lib/formatters.js';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';
import ProgressBar from '../ui/ProgressBar.jsx';
import { renderHint, renderStatusLabel } from './musicGenLabels.js';

export default function MusicGenerationStatus({ activeJob, activeJobId, generationEngine, elapsedSec, onCancel }) {
  return (
    <div className="rounded-lg border border-port-accent/30 bg-port-accent/10 px-3 py-2">
      <div className="flex items-center justify-between gap-3 text-xs">
        <span role="status" className="text-gray-300">{renderStatusLabel(activeJob, generationEngine)}</span>
        <span className="font-mono tabular-nums text-port-accent">
          {formatDurationSec(elapsedSec)} elapsed
        </span>
      </div>
      <ProgressBar label="Music generation progress" track="border" className="mt-2" />
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2">
        <p className="text-[11px] text-gray-500">{renderHint(generationEngine)}</p>
        <RenderPracticeOffer />
      </div>
      {activeJobId ? <button type="button" onClick={onCancel} className="mt-2 text-[11px] text-port-warning hover:text-white">Cancel render</button> : null}
    </div>
  );
}
