import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Download, Film, Save } from '../../icons';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { blenderStaleReason } from '../../../lib/musicVideoBlender.js';
import { useFilmApi } from './FilmApiContext.jsx';
import { buttonCls } from './blenderStyles.js';

// Why the shot's final cannot be used yet, from its `blenderShotRenderStatus`.
const missingFinal = ({ status, render }, hasPreview) => {
  if (status === 'stale') return `The final is out of date: ${blenderStaleReason(render)}.`;
  if (['queued', 'rendering', 'encoding'].includes(status)) return 'The final is not finished yet.';
  if (['partial', 'failed', 'canceled'].includes(status)) return 'The last final did not finish.';
  return hasPreview ? 'This shot has only a preview.' : 'This shot has no final yet.';
};

/** The shot's current final as a file, or in Media History where Film's Clip from gallery finds it; without one, the reason and a Final button. */
export default function BlenderShotUse({ projectId, shotId, final, hasPreview, finalDisabled, onRenderFinal }) {
  const { publishFilmShot, musicVideoBlenderMediaUrl } = useFilmApi();
  const [saved, setSaved] = useState(null);
  const [save, saving] = useAsyncAction(async () => setSaved(await publishFilmShot(projectId, shotId, { silent: true })),
    { errorMessage: 'Could not save this shot' });
  return (
    <section aria-label="Use this shot" className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-port-text-muted">
      <h5 className="w-full">Use this shot</h5>
      {final.status !== 'done' ? (
        <>
          <span className="min-w-0">{missingFinal(final, hasPreview)} Only a finished, current final can be used.</span>
          <button type="button" className={buttonCls} disabled={finalDisabled} onClick={onRenderFinal}><Film size={14} aria-hidden="true" /> Final</button>
        </>
      ) : (
        <>
          <button type="button" className={buttonCls} disabled={saving} onClick={save}><Save size={14} aria-hidden="true" /> {saving ? 'Saving…' : 'Save to Media History'}</button>
          <a className={buttonCls} href={musicVideoBlenderMediaUrl(projectId, final.render.file)} download={`${shotId}.mp4`}><Download size={14} aria-hidden="true" /> Download</a>
          {saved && (
            <span role="status" className="min-w-0">
              Saved. In Film, add it to a shot with Clip from gallery.{' '}
              <Link to={`/media/history?preview=${encodeURIComponent(`video:${saved.id}`)}`} className="text-port-accent hover:underline">Open in Media History</Link>
            </span>
          )}
        </>
      )}
    </section>
  );
}
