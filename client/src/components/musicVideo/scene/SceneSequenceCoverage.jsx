import { useCallback, useState } from 'react';
import { sceneButtonClass as BUTTON } from '../controlClasses.js';
import { Film } from '../../icons';
import { planProjectSequenceCoverage, sequenceGroupInput } from '../../../../../server/lib/musicVideo/musicVideoSequenceCoverage.js';
import { renderMusicVideoSequence } from '../../../services/apiMusicVideo.js';
import useAsyncAction from '../../../hooks/useAsyncAction.js';
import { useModelInputPreview } from '../../../hooks/useModelInputPreview.js';
import toast from '../../ui/Toast';
import ModelInputPreview from '../../media/ModelInputPreview.jsx';

/**
 * A `coverage: 'sequence'` shot's card (#14241): which run of shots it is
 * generated with in one timed request. The run's first shot shows the exact
 * prompt, as the server will send it, and the Render sequence action. Or why
 * this shot stays per-shot.
 * The plan is the server's own (lib/musicVideo/musicVideoSequenceCoverage.js).
 */
export default function SceneSequenceCoverage({ project, scene }) {
  const { groups, perShot } = planProjectSequenceCoverage(project);
  const group = groups.find((g) => g.sceneIds.includes(scene.sceneId));
  if (!group) {
    const reason = perShot.find((p) => p.sceneId === scene.sceneId)?.reason;
    return (
      <p className="text-[11px] text-port-text-muted" data-testid="sequence-coverage">
        Sequence coverage: this shot renders on its own{reason ? ` (${reason})` : ''}.
      </p>
    );
  }
  const requestSec = group.requestSec ?? group.durationSec;
  const { prompt, members } = sequenceGroupInput(project, group);
  const index = group.sceneIds.indexOf(scene.sceneId);
  const labels = members.map((m, i) => m.label || `shot ${i + 1}`);
  return (
    <div className="min-w-0 space-y-1 rounded border border-port-border p-2 text-xs" data-testid="sequence-coverage">
      <div className="text-port-text-muted">
        Sequence: shot {index + 1} of {members.length} in one {requestSec}s request ({labels.join(', ')})
      </div>
      {index === 0
        ? <SequenceRender projectId={project.id} sceneIds={group.sceneIds} prompt={prompt} requestSec={requestSec} missingFrame={members.find((m) => !m.referenceImageId)} />
        : <p className="text-port-text-muted">Its prompt and Render sequence are on the card of {labels[0]}.</p>}
    </div>
  );
}

function SequenceRender({ projectId, sceneIds, prompt, requestSec, missingFrame }) {
  const [rulesOn, setRulesOn] = useState(true);
  const body = { sceneIds, ...(rulesOn ? {} : { houseRules: false }) };
  const fetchPreview = useCallback((request, options) => renderMusicVideoSequence(projectId, { ...request, dryRun: true }, options), [projectId]);
  const preview = useModelInputPreview(fetchPreview, body, { revision: prompt });
  const [render, rendering] = useAsyncAction(async () => {
    await renderMusicVideoSequence(projectId, body, { silent: true });
    setRulesOn(true);
    toast.success(`Queued one ${requestSec}s request for ${sceneIds.length} shots`);
  }, { errorMessage: 'Could not queue the sequence' });
  return (
    <>
      <ModelInputPreview prompt={prompt} preview={preview} houseRules={{ on: rulesOn, onChange: setRulesOn, disabled: rendering }} initiallyExpanded />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => render()} disabled={rendering || !!missingFrame} className={BUTTON}>
          <Film size={14} /> {rendering ? 'Queueing…' : 'Render sequence'}
        </button>
        {missingFrame && <span className="text-[11px] text-port-warning">{missingFrame.label || 'A shot'} has no still yet.</span>}
      </div>
    </>
  );
}
