import { useMemo, useState } from 'react';
import { Aperture } from '../icons';
import FilmLookStudio from '../media/FilmLookStudio.jsx';
import FilmSaveError from './FilmSaveError.jsx';
import ShotFilmLook from '../musicVideo/shot/ShotFilmLook.jsx';
import { WorldStyleRow } from '../writers-room/StoryboardConfigTab.jsx';
import ListLoadError from '../ui/ListLoadError';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
import useListResource from '../../hooks/useListResource';
import { listImageStylePresets } from '../../services/apiImageVideo';
import { EMPTY_IMAGE_STYLE } from '../../lib/wrImageDefaults';
import FilmFrameControls from './shell/FilmFrameControls.jsx';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { filmCompareMedia } from '../../lib/lookCompareMedia.js';

const fetchStylePresets = () => listImageStylePresets({ silent: true });

/**
 * Film Editor's docked Film Look studio panel: shares presets, photochemical controls,
 * visual thumbnail previews over the live playhead frame or take still, before/after
 * split compare, and per-shot look overrides with the Music Video editor. **Whole film**
 * holds the film-wide settings (picture style prompt, saved apart from the grade; project
 * frame; grade) and **This shot** the shot's override. It opens on the shot when the shot
 * has its own look, and then stays on the chosen view as the playhead moves.
 * `undoButtons` are the page's Undo and Redo (undo/FilmUndoButtons.jsx).
 */
export default function FilmLookStudioPanel({ project, shot, posters, playheadFrameSrc = null, finishing, imageStyle, onStyleChange, undoButtons = null }) {
  const saved = useFilmLookPresets();
  const stylePresets = useListResource(fetchStylePresets);

  const samples = useMemo(
    () => (project.scenes || [])
      .map((scene, index) => ({
        id: scene.sceneId,
        label: `Shot ${index + 1} · ${scene.sceneId}`,
        src: posters?.get(scene.sceneId) || null,
      }))
      .filter(({ src }) => Boolean(src)),
    [project.scenes, posters],
  );
  const compareMedia = useMemo(() => filmCompareMedia(project.scenes || []), [project.scenes]);
  const activeShotPoster = shot ? posters?.get(shot.sceneId) || null : null;
  const on = !isFilmLookNeutral(finishing.filmLook);
  const shotReady = Boolean(shot && finishing.available);
  const [scope, setScope] = useState(null);
  // Decided once, as soon as the saved looks can be read.
  if (scope === null && shotReady) setScope(finishing.shots[shot.sceneId]?.filmLook ? 'shot' : 'film');
  const view = scope === 'shot' && shotReady ? 'shot' : 'film';

  return (
    <section aria-label="Film look" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-port-text">
          <Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-port-text-muted">
            {on ? 'Active on film' : 'Clean'}
          </span>
          {undoButtons}
        </div>
      </div>
      <div role="group" aria-label="Look scope" className="flex gap-1">
        {[['film', 'Whole film'], ['shot', 'This shot']].map(([id, label]) => (
          <button key={id} type="button" aria-pressed={view === id} disabled={id === 'shot' && !shotReady} onClick={() => setScope(id)}
            className={`port-studio-btn flex-1 justify-center ${view === id ? 'port-studio-btn-primary' : ''}`}>
            {label}
          </button>
        ))}
      </div>

      <FilmSaveError label="Finishing" error={finishing.error} onRetry={finishing.retry} />

      {!finishing.available && (
        <p className="rounded border border-port-border bg-port-bg/60 px-2 py-1.5 text-[11px] text-port-text-muted">
          Save this draft in Writers Room to persist film look and per-shot finishing.
        </p>
      )}

      {view === 'shot' ? (
        <div className="rounded border border-port-border bg-port-bg/40 p-2">
          <p className="mb-1.5 text-[11px] font-medium text-port-text">
            Override for shot {shot.sceneId}
          </p>
          <ShotFilmLook
            project={project}
            scene={shot}
            scopeLabel="Film"
            sampleSrc={playheadFrameSrc || activeShotPoster}
            fieldId={(field) => `film-shot-${shot.sceneId}-${field}`}
            onChange={(patch) => finishing.patchShot(shot.sceneId, patch)}
          />
        </div>
      ) : (
        <>
          <section aria-label="Picture style" className="space-y-1.5 rounded border border-port-border bg-port-bg/40 p-2">
            <h3 className="text-sm font-medium text-port-text">Picture style (prompt)</h3>
            <p className="text-[11px] text-port-text-muted">Written into every shot prompt. Separate from the Film Look grade below.</p>
            {stylePresets.state === 'error' && (
              <ListLoadError what="style presets" error={stylePresets.error} onRetry={stylePresets.retry} />
            )}
            <WorldStyleRow value={imageStyle || EMPTY_IMAGE_STYLE} presets={stylePresets.items} onChange={onStyleChange} />
          </section>
          <FilmFrameControls finishing={finishing} />
          <FilmLookStudio
            samples={samples}
            playheadSrc={playheadFrameSrc || activeShotPoster}
            playheadLabel={shot ? `Shot ${shot.sceneId}` : null}
            look={finishing.filmLook}
            presets={saved}
            compareMedia={compareMedia}
            onChange={finishing.setFilmLookLocal}
            onCommit={finishing.available ? finishing.saveFilmLook : finishing.setFilmLookLocal}
            develop={finishing.available ? {
              shot: shot ? { sceneId: shot.sceneId, label: shot.sceneId } : null,
              shotLook: shot ? finishing.shots[shot.sceneId]?.filmLook ?? null : null,
              overriddenShots: Object.keys(finishing.shots).filter((id) => finishing.shots[id]?.filmLook),
              revision: finishing.revision,
              disabled: finishing.busy,
              onApply: ({ scope: target, sceneId, look }) => (target === 'shot' ? finishing.patchShot(sceneId, { filmLook: look }) : finishing.saveFilmLook(look)),
            } : null}
          />
        </>
      )}
    </section>
  );
}
