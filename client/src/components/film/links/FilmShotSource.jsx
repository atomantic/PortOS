// A clip take that is one finished shot of a Code Animation film (#28675): the way back to that shot, and a note when
// its final was rendered again since. Says nothing while the film cannot be read: it may be deleted or on another machine.

import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import useMusicVideoBlender from '../../../hooks/useMusicVideoBlender.js';
import { useSocketSubscription } from '../../../hooks/useSocketSubscription';
import { codeAnimationFilmApi } from '../../../services/apiCodeAnimation.js';

/** `source` is the clip's `codeAnimation` from Media History; `onUseNewRender(source)` puts the newer final in the cut and settles when it is there (absent: not possible now). */
export default function FilmShotSource({ source, onUseNewRender = null }) {
  const { projectId, shotId, finishedAt } = source;
  const [saving, setSaving] = useState(false);
  useSocketSubscription('code-animation');
  const { state } = useMusicVideoBlender(projectId, { api: codeAnimationFilmApi, socketChannel: 'code-animation:film' });
  if (!state?.manifest?.shots?.some((shot) => shot.id === shotId)) return null;
  const final = state.renders?.[shotId]?.final;
  const renderedAgain = final?.complete && !final.stale && final.finishedAt !== finishedAt;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      {renderedAgain && <span role="status" className="text-port-warning">The 3D shot was rendered again</span>}
      {renderedAgain && (
        <button type="button" className="port-studio-btn" disabled={saving || !onUseNewRender}
          onClick={async () => { setSaving(true); await onUseNewRender(source); setSaving(false); }}>
          {saving ? 'Saving…' : 'Use the new render'}
        </button>
      )}
      <Link className="port-studio-btn" to={`/code-animation/production/films/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}`}>Open the 3D shot</Link>
    </div>
  );
}
