import { answerCreativeDirectorScene } from '../../services/apiCreativeDirector.js';
import { getMediaJob } from '../../services/apiMediaJobs.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { formatUsd } from '../../lib/formatters.js';

const QUEUE_EVENTS = ['media-jobs:changed'];

/** Why a scene waits for the user, and the answers the server accepts for it (#25880). */
export default function HeldSceneDecision({ project, scene, onProject }) {
  const hold = scene.renderHold;
  // The queue still holds the paid render when its clip can be fetched. A job it no longer knows answers 404.
  const { data: job } = useSocketResource(() => getMediaJob(hold.jobId).catch(() => null),
    { events: QUEUE_EVENTS, resourceKey: hold.jobId, enabled: hold.kind === 'uncertain' && Boolean(hold.jobId) });
  const [answer, running] = useAsyncAction(async (action) => {
    onProject(await answerCreativeDirectorScene(project.id, scene.sceneId, action, { silent: true }));
  }, { errorMessage: 'The scene was not updated' });
  const name = `scene ${scene.order + 1}`;
  const price = Number.isFinite(hold.priceUsd) ? ` (about ${formatUsd(hold.priceUsd)})` : '';

  return (
    <div role="group" aria-label={`Decision for ${name}`} className="mt-2 space-y-2 rounded border border-port-warning/40 bg-port-warning/10 p-2">
      <p className="text-xs text-port-text break-words">{hold.reason}</p>
      {hold.nextPrompt && (
        <details className="text-xs text-port-text-muted">
          <summary className="cursor-pointer">Prompt for the next render, revised by the picture check</summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{hold.nextPrompt}</p>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {job?.canCheckAgain && (
          <button type="button" className="port-btn port-btn-secondary" disabled={running} aria-label={`Check again (no new charge) for ${name}`} onClick={() => answer('check-again')}>
            Check again (no new charge)
          </button>
        )}
        {hold.kind === 'review' && (
          <button type="button" className="port-btn port-btn-secondary" disabled={running} aria-label={`Use this clip for ${name}`} onClick={() => answer('use-clip')}>
            Use this clip
          </button>
        )}
        <button type="button" className="port-btn port-btn-secondary" disabled={running} aria-label={`Render ${name} again${price}`} onClick={() => answer('render-again')}>
          Render again{price}
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={running} aria-label={`Skip ${name}`} onClick={() => answer('skip')}>
          Skip this scene
        </button>
      </div>
    </div>
  );
}
